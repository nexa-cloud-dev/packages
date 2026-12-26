/**
 * "Rules are not filters": a query is allowed only when every document it could find is allowed. So the rules are asked
 * about a document of which only the query's own conditions are known. What the query does not say is not known, and a
 * rule that needs it cannot say yes. Both rules engines use this file. The answers were compared with Firebase's emulator.
 */
import { RuleFailure } from './work.ts';

export { RuleFailure } from './work.ts';
/** One condition of a query, such as { field: 'ownerId', op: '==', value: 'u1' }. */
export interface QueryCondition { field: string; op: string; value: unknown }
const unknown = (what: string): never => { throw new RuleFailure(`The query does not say enough about ${what}`); };

type Dict = Record<string, unknown>;
/** How the engine that asks compares two values. It throws a RuleFailure when they cannot be compared. */
export interface Compare { same(a: unknown, b: unknown): boolean; less(a: unknown, b: unknown): boolean }

/** A field of which the value is not known, only what the query asks of it. */
export class Known {
  readonly name: string;
  readonly from: Array<{ v: unknown; open: boolean }> = [];
  readonly to: Array<{ v: unknown; open: boolean }> = [];
  readonly not: unknown[] = [];
  readonly holds: unknown[] = [];
  constructor(name: string) { this.name = name; }

  equals(other: unknown, c: Compare): boolean {
    if (other === this) return true;
    if (other instanceof Known || other instanceof KnownMap) return unknown(this.name);
    const less = (a: unknown, b: unknown): boolean => { try { return c.less(a, b); } catch (err) { if (err instanceof RuleFailure) return false; throw err; } };
    // No condition finds documents without the field or, "== null" aside, with null in it.
    if (other === null || this.not.some((v) => c.same(v, other))) return false;
    if (this.from.some((f) => less(other, f.v) || (f.open && c.same(other, f.v)))) return false;
    if (this.to.some((t) => less(t.v, other) || (t.open && c.same(other, t.v)))) return false;
    return unknown(this.name);
  }
  /** `this op other`, true or not known: as in Firebase a query does not prove that a comparison is false. */
  compare(op: string, other: unknown, c: Compare): true {
    if (other instanceof Known || other instanceof KnownMap) return unknown(this.name);
    const up = op === '>' || op === '>=';
    for (const b of up ? this.from : this.to) {
      if (up ? c.less(other, b.v) : c.less(b.v, other)) return true;
      if (c.same(b.v, other) && (b.open || op.length === 2)) return true;
    }
    return unknown(this.name);
  }
  /** `value in list` */
  contains(value: unknown, c: Compare): true { return this.holds.some((h) => c.same(h, value)) ? true : unknown(this.name); }
  method(name: string, args: unknown[], c: Compare): unknown {
    const list = args.length === 1 && Array.isArray(args[0]) ? args[0] : null;
    if (list && name === 'hasAny' && list.some((v) => this.holds.some((h) => c.same(h, v)))) return true;
    if (list && name === 'hasAll' && list.every((v) => this.holds.some((h) => c.same(h, v)))) return true;
    return unknown(this.name);
  }
}

/** A map, or the document itself, of which only some fields are known. */
export class KnownMap {
  readonly name: string;
  readonly fields: Dict = Object.create(null);
  constructor(name: string) { this.name = name; }
  has(k: string): boolean { return Object.hasOwn(this.fields, k); }
  field(k: string): unknown { return this.has(k) ? this.fields[k] : unknown(`${this.name}.${k}`); }
  equals(other: unknown): boolean {
    if (other === this) return true;
    return other instanceof Known || other instanceof KnownMap || (typeof other === 'object' && other !== null && !Array.isArray(other)) ? unknown(this.name) : false;
  }
  method(name: string, args: unknown[]): unknown {
    if (name === 'keys' && !args.length) { const k = new Known(`${this.name}.keys()`); k.holds.push(...Object.keys(this.fields)); return k; }
    if (name === 'get' && args.length === 2) {
      let at: unknown = this;
      for (const k of Array.isArray(args[0]) ? args[0] : [args[0]]) {
        if (typeof k !== 'string') return unknown(this.name);
        if (at instanceof KnownMap) at = at.field(k);
        else if (at instanceof Known) return unknown(at.name);
        else if (typeof at === 'object' && at !== null && !Array.isArray(at) && Object.hasOwn(at, k)) at = (at as Dict)[k];
        else return args[1];
      }
      return at;
    }
    return unknown(this.name);
  }
}

/** `==` when one side is only partly known; null when both are ordinary values. */
export function knownSame(a: unknown, b: unknown, c: Compare): boolean | null {
  if (a instanceof Known) return a.equals(b, c);
  if (b instanceof Known) return b.equals(a, c);
  return a instanceof KnownMap ? a.equals(b) : b instanceof KnownMap ? b.equals(a) : null;
}
const TURNED: Record<string, string> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' };
/** `<`, `<=`, `>` and `>=` when one side is only partly known. */
export function knownCompare(op: string, a: unknown, b: unknown, c: Compare): true | null {
  if (a instanceof Known) return a.compare(op, b, c);
  return b instanceof Known ? b.compare(TURNED[op], a, c) : null;
}
export const isKnown = (v: unknown): v is Known | KnownMap => v instanceof Known || v instanceof KnownMap;

const conditions = (where: unknown): QueryCondition[] => (Array.isArray(where) ? where.filter((w) => typeof w === 'object' && w !== null) : []);
const MOST_CASES = 500;
const LISTS: Record<string, string> = { in: '==', 'array-contains-any': 'array-contains' };

/**
 * What a query says about the documents it finds. "in" and "array-contains-any" give one case for each value, and the
 * rules must allow every case. null: more cases than are looked at.
 */
export function queryCases(where: QueryCondition[] | undefined): KnownMap[] | null {
  let cases: QueryCondition[][] = [[]];
  // What is no condition says nothing about the documents.
  for (const w of conditions(where)) {
    const one = LISTS[w.op];
    // An empty list finds nothing; it proves nothing either.
    const ways = !one ? [w] : Array.isArray(w.value) ? w.value.map((value) => ({ field: w.field, op: one, value })) : [];
    if (!ways.length) continue;
    if (cases.length * ways.length > MOST_CASES) return null;
    cases = cases.flatMap((c) => ways.map((x) => [...c, x]));
  }
  return cases.map((clauses) => {
    const root = new KnownMap('resource.data');
    // Exact values first: nothing that follows can make them less known.
    for (const w of [...clauses.filter((c) => c.op === '=='), ...clauses.filter((c) => c.op !== '==')]) {
      const way = String(w.field).split('.');
      let at: KnownMap | null = root;
      for (const k of way.slice(0, -1)) {
        if (!at.has(k)) at.fields[k] = new KnownMap(`${at.name}.${k}`);
        const next: unknown = at.fields[k];
        if (!(next instanceof KnownMap)) { at = null; break; }
        at = next;
      }
      if (!at) continue;
      const last = way[way.length - 1];
      if (w.op === '==') { if (!at.has(last)) at.fields[last] = w.value; continue; }
      if (!at.has(last)) at.fields[last] = new Known(`${at.name}.${last}`);
      const k = at.fields[last];
      if (!(k instanceof Known)) continue;
      if (w.op === '!=') k.not.push(w.value);
      else if (w.op === 'not-in') k.not.push(...(Array.isArray(w.value) ? w.value : []));
      else if (w.op === '>' || w.op === '>=') k.from.push({ v: w.value, open: w.op === '>' });
      else if (w.op === '<' || w.op === '<=') k.to.push({ v: w.value, open: w.op === '<' });
      else if (w.op === 'array-contains') k.holds.push(w.value);
      else if (w.op === 'startsWith') k.from.push({ v: w.value, open: false });
    }
    return root;
  });
}

/**
 * "!=" and "not-in" also find documents here in which the field is missing or null. In Firebase they do not, so a
 * document like that is left out when the rules deny it, and does not make the whole query fail.
 */
export function notInFirebaseResult(data: Dict, where: QueryCondition[] | undefined): boolean {
  return conditions(where).some((w) => {
    if (w.op !== '!=' && w.op !== 'not-in') return false;
    let at: unknown = data;
    for (const k of String(w.field).split('.')) at = typeof at === 'object' && at !== null && Object.hasOwn(at, k) ? (at as Dict)[k] : undefined;
    return at === undefined || at === null;
  });
}

/** The answer to a query the rules do not allow: Firebase's own words. */
export const QUERY_REFUSED = { code: 403, message: 'Missing or insufficient permissions.', status: 'PERMISSION_DENIED' } as const;
