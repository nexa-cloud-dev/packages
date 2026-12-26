import { evaluateFirebase } from './firebase.ts';
import { matchesWhole, PatternError } from './regex.ts';
import { joined, unitOf, make, MAX_NESTED, RulesTooCostly, MOST_WORK, spend, withBudget, type Budget } from './work.ts';
import { isKnown, Known, KnownMap, knownCompare, knownSame, RuleFailure, type Compare } from './queryProof.ts';
import { METHODS, parseRules, type AllowRule, type Expr, type FnDef, type Operation, type ParsedRules, type PatternPart, type RulesKind, type Scope } from './parser.ts';

export interface RulesRequest {
  rulesText: string;
  kind?: RulesKind;
  operation: Operation;
  /** Without a leading "/", for example posts/p1 or posts/p1/comments/c1. */
  path: string;
  authenticated: boolean;
  uid?: string;
  email?: string;
  emailVerified?: boolean;
  isAdmin?: boolean;
  claims?: Record<string, unknown>;
  /** What is stored now. */
  resourceData?: Record<string, unknown>;
  /** What will be stored after the write. */
  requestData?: Record<string, unknown>;
  /** request.time in milliseconds. */
  now?: number;
  /** "May this caller read all of it?" A rule that looks at a single document cannot say yes. */
  wholeCollection?: boolean;
  /** With wholeCollection: what is known about every document a query finds. See queryProof.ts. */
  found?: KnownMap;
  /** Realtime database: a collection rule covers everything below that key. */
  tree?: boolean;
  /** Documents for get() and exists(), by path; null means there is none. */
  documents?: { get(path: string): Record<string, unknown> | null | undefined };
  // Only rules files made for Firebase see the following.
  /** More of request.auth.token: name, phone_number, firebase.sign_in_provider and so on. */
  token?: Record<string, unknown>;
  /** request.query of a list. */
  query?: { limit?: number | null; offset?: number; orderBy?: Record<string, 'ASC' | 'DESC'> };
  /** For getAfter() and existsAfter(): the documents this request writes, as they will be; null when it deletes them. */
  after?: { get(path: string): Record<string, unknown> | null | undefined };
  /** What this question may cost, when several questions share it. */
  budget?: Budget;
}
export interface RulesDecision {
  allowed: boolean;
  matchedRule: string;
  matchedLine: number;
  reason: string;
  evaluationSteps: string[];
  /** get() or exists() asked for these, and they are not in `documents`. The decision is not final. */
  needs: string[];
}

/** Stops the evaluation until the document was read. */
class NeedsDocument extends Error {
  readonly path: string;
  constructor(path: string) { super(path); this.path = path; }
}
class Time { readonly ms: number; constructor(ms: number) { this.ms = ms; } }
class Span { readonly ms: number; constructor(ms: number) { this.ms = ms; } }
class RSet { readonly items: unknown[]; constructor(items: unknown[]) { this.items = []; for (const i of items) if (!has(this.items, i)) this.items.push(i); } }
class Path { readonly parts: string[]; constructor(parts: string[]) { this.parts = parts; } }
class Diff { readonly now: Dict; readonly old: Dict; constructor(now: Dict, old: Dict) { this.now = now; this.old = old; } }
class Doc { readonly id: string; readonly path: string; readonly data: Dict; constructor(path: string, data: Dict) { this.path = path; this.data = data; this.id = path.split('/').pop() || ''; } }
/** A value the caller of the engine did not know, or that depends on a single document. */
class Unknown { readonly why: string; constructor(why: string) { this.why = why; } }
type Dict = Record<string, unknown>;

const MAX_STEPS = 10_000;
const MAX_LOOKUPS = 10;
const fail = (msg: string): never => { throw new RuleFailure(msg); };
const own = (o: Dict, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const isMap = (v: unknown): v is Dict => typeof v === 'object' && v !== null && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

function typeName(v: unknown): string {
  if (v instanceof Known) return fail(`The query does not say what ${v.name} is`);
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'list';
  if (v instanceof Time) return 'timestamp';
  if (v instanceof Span) return 'duration';
  if (v instanceof RSet) return 'set';
  if (v instanceof Path) return 'path';
  if (typeof v === 'boolean') return 'bool';
  if (typeof v === 'number' || typeof v === 'string') return typeof v;
  return 'map';
}
function same(a: unknown, b: unknown): boolean {
  spend(typeof a === 'string' ? 1 + (a.length >> 6) : typeof a === 'object' && a !== null ? 10 : 1);
  const known = knownSame(a, b, COMPARE);
  if (known !== null) return known;
  if (a === b) return true;
  if (a instanceof Time || b instanceof Time) { const [x, y] = [asTime(a), asTime(b)]; return x !== null && x === y; }
  if (a instanceof Span && b instanceof Span) return a.ms === b.ms;
  if (a instanceof Path && b instanceof Path) return a.parts.join('/') === b.parts.join('/');
  if (a instanceof RSet && b instanceof RSet) return a.items.length === b.items.length && a.items.every((i) => has(b.items, i));
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => same(v, b[i]));
  if (isMap(a) && isMap(b)) { const k = Object.keys(a); return k.length === Object.keys(b).length && k.every((x) => own(b, x) && same(a[x], b[x])); }
  return false;
}
function has(list: unknown[], v: unknown): boolean { return list.some((i) => same(i, v)); }
function ordered(op: string, a: unknown, b: unknown): boolean {
  let x: number | string;
  let y: number | string;
  if (a instanceof Time || b instanceof Time) [x, y] = [asTime(a) ?? fail('This is not a time'), asTime(b) ?? fail('This is not a time')];
  else if (a instanceof Span && b instanceof Span) [x, y] = [a.ms, b.ms];
  else if ((typeof a === 'number' && typeof b === 'number') || (typeof a === 'string' && typeof b === 'string')) [x, y] = [a, b] as [string, string];
  else return fail(`A ${typeName(a)} and a ${typeName(b)} cannot be compared with ${op}`);
  return op === '<' ? x < y : op === '<=' ? x <= y : op === '>' ? x > y : x >= y;
}
const COMPARE: Compare = { same, less: (a, b) => ordered('<', a, b) };
/** Times are stored as ISO text, so a field can be compared with request.time. */
function asTime(v: unknown): number | null {
  if (v instanceof Time) return v.ms;
  if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : ms;
}

export function matchPattern(pattern: PatternPart[], target: string[]): Record<string, string> | null {
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i++) {
    const p = pattern[i];
    if (p.t === 'rest') { if (p.name) params[p.name] = target.slice(i).join('/'); return params; }
    if (i >= target.length || (p.t === 'text' && p.value !== target[i])) return null;
    if (p.t === 'one' && p.name) params[p.name] = target[i];
  }
  return pattern.length === target.length ? params : null;
}

interface Env { vars: Map<string, unknown>; scope: Scope }

class Evaluation {
  private steps = 0;
  private nested = 0;
  private readonly looked = new Set<string>();
  private readonly root: Dict;
  private readonly req: RulesRequest;
  constructor(req: RulesRequest) {
    this.req = req;
    const token = {
      // Claims first, so that nobody can replace the fields below with a custom claim.
      ...(req.claims || {}),
      ...(req.email !== undefined ? { email: req.email } : {}),
      ...(req.emailVerified !== undefined ? { email_verified: req.emailVerified } : {}),
      admin: Boolean(req.isAdmin || req.claims?.admin === true || req.claims?.role === 'admin'),
      sub: req.uid,
    };
    if (req.email === undefined) delete (token as Dict).email;
    if (req.emailVerified === undefined) delete (token as Dict).email_verified;
    const auth = req.authenticated ? { uid: req.uid ?? new Unknown('the user ID'), token, claims: req.claims || {}, ...(req.email !== undefined ? { email: req.email } : {}), admin: token.admin } : null;
    const write = req.operation === 'create' || req.operation === 'update';
    const next = req.requestData ? new Doc(req.path, req.requestData) : write ? new Unknown('request.resource') : null;
    const stored = req.found ?? (req.wholeCollection ? new Unknown('resource, because it differs per document')
      : req.resourceData ? new Doc(req.path, req.resourceData) : req.operation === 'create' ? null : new Unknown('resource'));
    this.root = {
      request: {
        auth, resource: next, data: next instanceof Doc ? next.data : next, time: new Time(req.now ?? Date.now()), method: req.operation,
        path: req.wholeCollection ? new Unknown('request.path') : new Path(['databases', '(default)', 'documents', ...req.path.split('/')]),
      },
      resource: stored, document: stored, doc: stored, auth,
    };
  }

  allows(rule: AllowRule, vars: Map<string, unknown>): boolean {
    return !rule.when || this.run(rule.when, { vars, scope: rule.scope }) === true;
  }

  private known(v: unknown): unknown { return v instanceof Unknown ? fail(`${v.why} is not known here`) : v; }

  private run(e: Expr, env: Env): unknown {
    if (++this.steps > MAX_STEPS) fail('The rules need too many steps');
    if (this.nested >= MAX_NESTED) throw new RulesTooCostly('The rules are nested too deeply');
    this.nested++;
    try { return this.value(e, env); } finally { this.nested--; }
  }
  private value(e: Expr, env: Env): unknown {
    switch (e.t) {
      case 'lit': return e.value;
      case 'var': {
        if (env.vars.has(e.name)) return this.known(env.vars.get(e.name));
        if (own(this.root, e.name)) return this.known(this.root[e.name]);
        // The name in match /databases/{database}/documents.
        return e.name === 'database' ? '(default)' : fail(`"${e.name}" does not exist`);
      }
      case 'member': return this.member(e, env);
      case 'index': {
        const of = this.run(e.of, env);
        const at = this.run(e.at, env);
        if (Array.isArray(of)) return typeof at === 'number' && at in of ? of[at] : fail('This list has no such entry');
        if (of instanceof Path) return typeof at === 'number' && at in of.parts ? of.parts[at] : fail('This path has no such part');
        if (typeof of === 'string') return typeof at === 'number' && at in Object(of) ? of[at] : fail('This text has no such character');
        return this.field(of, String(at));
      }
      case 'un': {
        const a = this.run(e.a, env);
        if (e.op === '-') return typeof a === 'number' ? -a : a instanceof Span ? new Span(-a.ms) : fail(`- needs a number, not a ${typeName(a)}`);
        return typeof a === 'boolean' ? !a : fail(`! needs true or false, not a ${typeName(a)}`);
      }
      case 'bin': return this.binary(e, env);
      case 'is': return this.is(this.run(e.a, env), e.type);
      case 'if': {
        const test = this.run(e.test, env);
        if (typeof test !== 'boolean') fail('"? :" needs true or false in front');
        return this.run(test ? e.yes : e.no, env);
      }
      case 'list': return e.items.map((i) => this.run(i, env));
      case 'map': { const out: Dict = Object.create(null); for (const [k, v] of e.items) out[String(this.run(k, env))] = this.run(v, env); return out; }
      case 'path': return new Path(e.parts.flatMap((p) => {
        if (typeof p === 'string') return [p];
        const v = this.run(p, env);
        if (v instanceof Path) return v.parts;
        if (typeof v !== 'string' || !v) return fail('A part of a path must be a text that is not empty');
        make(v.length);
        return v.split('/');
      }));
      case 'method': return this.method(e.name, this.run(e.of, env), e.args.map((a) => this.run(a, env)));
      case 'call': return this.call(e, env);
      default: return fail('This is only possible in rules made for Firebase');
    }
  }

  private field(of: unknown, name: string): unknown {
    if (of === null) return fail(`null has no field "${name}"`);
    if (of instanceof Doc) {
      if (name === 'data') return of.data;
      if (name === 'id') return of.id;
      if (name === '__name__') return new Path(['databases', '(default)', 'documents', ...of.path.split('/')]);
      // The NexaID short form: resource.ownerId means resource.data.ownerId.
      return own(of.data, name) ? of.data[name] : fail(`The field "${name}" does not exist`);
    }
    // As with a document: resource.data.ownerId and the short form resource.ownerId.
    if (of instanceof KnownMap) return of === this.req.found && name === 'data' ? of : of === this.req.found && ['id', '__name__'].includes(name) ? fail('The ID is not known for a whole query') : of.field(name);
    if (isMap(of)) return own(of, name) ? this.known(of[name]) : fail(`The field "${name}" does not exist`);
    return fail(`A ${typeName(of)} has no field "${name}"`);
  }
  private member(e: Expr & { t: 'member' }, env: Env): unknown {
    // `doc.id` is known even when the stored data is not.
    if (e.name === 'id' && e.of.t === 'var' && ['resource', 'document', 'doc'].includes(e.of.name) && !env.vars.has(e.of.name) && !this.req.wholeCollection) {
      return this.req.path.split('/').pop();
    }
    return this.field(this.run(e.of, env), e.name);
  }

  private binary(e: Expr & { t: 'bin' }, env: Env): unknown {
    if (e.op === '&&' || e.op === '||') {
      // As in Firestore: when one side fails, the other can still decide.
      const decides = e.op === '||';
      const side = (x: Expr): boolean | RuleFailure => {
        try {
          const v = this.run(x, env);
          return typeof v === 'boolean' ? v : new RuleFailure(`${e.op} needs true or false, not a ${typeName(v)}`);
        } catch (err) {
          if (err instanceof RuleFailure) return err;
          throw err;
        }
      };
      const a = side(e.a);
      if (a === decides) return decides;
      const b = side(e.b);
      if (b === decides) return decides;
      if (a instanceof RuleFailure) throw a;
      if (b instanceof RuleFailure) throw b;
      return !decides;
    }
    const a = this.run(e.a, env);
    const b = this.run(e.b, env);
    if (e.op === '==') return same(a, b);
    if (e.op === '!=') return !same(a, b);
    if (e.op === 'in') {
      if (a instanceof Known && !Array.isArray(b) && !(b instanceof RSet)) return fail(`The query does not say what ${a.name} is`);
      if (b instanceof Known) return b.contains(a, COMPARE);
      if (b instanceof KnownMap) return typeof a === 'string' && (b.field(a), true);
      if (Array.isArray(b)) return has(b, a);
      if (b instanceof RSet) return has(b.items, a);
      if (b instanceof Doc) return typeof a === 'string' && own(b.data, a);
      if (isMap(b)) return typeof a === 'string' && own(b, a);
      return fail(`"in" needs a list or a map, not a ${typeName(b)}`);
    }
    if (['<', '<=', '>', '>='].includes(e.op)) {
      return knownCompare(e.op, a, b, COMPARE) ?? ordered(e.op, a, b);
    }
    if (typeof a === 'number' && typeof b === 'number') {
      if ((e.op === '/' || e.op === '%') && b === 0) fail('Division by zero');
      return e.op === '+' ? a + b : e.op === '-' ? a - b : e.op === '*' ? a * b : e.op === '/' ? a / b : a % b;
    }
    if (e.op === '+') {
      if (typeof a === 'string' && typeof b === 'string') { make(a.length + b.length, 1 / 16); return a + b; }
      if (Array.isArray(a) && Array.isArray(b)) { make(a.length + b.length, 4); return [...a, ...b]; }
      if (b instanceof Span && (a instanceof Span)) return new Span(a.ms + b.ms);
      if (b instanceof Span && asTime(a) !== null) return new Time(asTime(a)! + b.ms);
      if (a instanceof Span && asTime(b) !== null) return new Time(asTime(b)! + a.ms);
    }
    if (e.op === '-') {
      if (a instanceof Span && b instanceof Span) return new Span(a.ms - b.ms);
      if (b instanceof Span && asTime(a) !== null) return new Time(asTime(a)! - b.ms);
      if (asTime(a) !== null && asTime(b) !== null) return new Span(asTime(a)! - asTime(b)!);
    }
    return fail(`${e.op} does not work with a ${typeName(a)} and a ${typeName(b)}`);
  }

  private is(v: unknown, type: string): boolean {
    typeName(v);
    if (type === 'int') return typeof v === 'number' && Number.isInteger(v);
    if (type === 'float') return typeof v === 'number';
    if (type === 'timestamp') return asTime(v) !== null;
    return typeName(v) === type;
  }

  private lookup(v: unknown): Doc | null {
    if (!(v instanceof Path)) return fail('get() and exists() need a path, for example /databases/$(database)/documents/users/$(request.auth.uid)');
    const p = v.parts;
    const path = p[0] === 'databases' && p[2] === 'documents' ? p.slice(3).join('/') : p.join('/');
    if (path.split('/').length % 2 !== 0) fail(`"${path}" is not the path of a document`);
    this.looked.add(path);
    if (this.looked.size > MAX_LOOKUPS) fail(`Rules can read at most ${MAX_LOOKUPS} documents per request`);
    const data = this.req.documents?.get(path);
    if (data === undefined) throw new NeedsDocument(path);
    return data === null ? null : new Doc(path, data);
  }

  private call(e: Expr & { t: 'call' }, env: Env): unknown {
    const args = e.args.map((a) => this.run(a, env));
    let fn: FnDef | undefined;
    for (let s: Scope | null = env.scope; s && !fn; s = s.parent) fn = s.fns.get(e.name);
    if (fn) {
      if (args.length !== fn.params.length) return fail(`${e.name}() got the wrong number of values`);
      // The parts of the path stay visible, the values of the calling function do not.
      const inner: Env = { vars: new Map(this.pathVars), scope: fn.scope };
      fn.params.forEach((p, i) => inner.vars.set(p, args[i]));
      for (const l of fn.lets) inner.vars.set(l.name, this.run(l.value, inner));
      return this.run(fn.body, inner);
    }
    const num = (v: unknown): number => (typeof v === 'number' ? v : fail(`${e.name}() needs numbers`));
    const [a, b] = args;
    switch (e.name) {
      case 'get': case 'firestore.get': return this.lookup(a) ?? fail('get(): this document does not exist');
      case 'exists': case 'firestore.exists': return this.lookup(a) !== null;
      case 'debug': return a;
      case 'string': return ['number', 'string', 'bool', 'null'].includes(typeName(a)) ? String(a) : a instanceof Path ? `/${joined(a.parts, '/')}` : fail('string() does not work with this value');
      case 'int': case 'float': {
        const n = typeof a === 'number' ? a : typeof a === 'string' && a.trim() ? Number(a) : NaN;
        return Number.isFinite(n) ? (e.name === 'int' ? Math.trunc(n) : n) : fail(`${e.name}(): this is not a number`);
      }
      case 'bool': return typeof a === 'boolean' ? a : a === 'true' ? true : a === 'false' ? false : fail('bool(): this is not true or false');
      case 'math.abs': return Math.abs(num(a));
      case 'math.ceil': return Math.ceil(num(a));
      case 'math.floor': return Math.floor(num(a));
      case 'math.round': return Math.round(num(a));
      case 'math.sqrt': return Math.sqrt(num(a));
      case 'math.pow': return Math.pow(num(a), num(b));
      case 'timestamp.value': return new Time(num(a));
      case 'timestamp.date': return new Time(Date.UTC(num(a), num(b) - 1, num(args[2])));
      case 'duration.time': return new Span(((num(a) * 60 + num(b)) * 60 + num(args[2])) * 1000 + num(args[3]) / 1e6);
      case 'duration.value': {
        const unit = unitOf(b);
        return new Span(num(a) * (unit ?? fail('duration.value(): the unit must be w, d, h, m, s, ms or ns')));
      }
      default: return fail(`The function ${e.name}() does not exist`);
    }
  }
  /** Set for each rule: what {name} in the matching path stands for. */
  pathVars = new Map<string, unknown>();

  private method(name: string, of: unknown, args: unknown[]): unknown {
    if (!own(METHODS, name) || args.length < METHODS[name][0] || args.length > METHODS[name][1]) fail(`.${name}() does not exist`);
    if (isKnown(of)) return of.method(name, args, COMPARE);
    const [a, b] = args;
    if (of instanceof Doc) of = of.data;
    if (a instanceof Doc) return this.method(name, of, [a.data, ...args.slice(1)]);
    const text = (v: unknown): string => (typeof v === 'string' ? v : fail(`.${name}() needs a text`));
    if (typeof of === 'string') {
      if (name !== 'size') spend(of.length / 8);
      switch (name) {
        case 'size': return of.length;
        case 'matches':
          try {
            return matchesWhole(text(a), of);
          } catch (err) {
            if (err instanceof PatternError) return fail(err.message);
            throw err;
          }
        case 'startsWith': return of.startsWith(text(a));
        case 'endsWith': return of.endsWith(text(a));
        case 'contains': return of.includes(text(a));
        case 'lower': return of.toLowerCase();
        case 'upper': return of.toUpperCase();
        case 'trim': return of.trim();
        case 'split': make(of.length); return of.split(this.plain(text(a), name));
        case 'replace': make(of.length); return joined(of.split(this.plain(text(a), name)), text(b));
      }
    }
    if (Array.isArray(of) || of instanceof RSet) {
      const items = Array.isArray(of) ? of : of.items;
      const other = (): unknown[] => (Array.isArray(a) ? a : a instanceof RSet ? a.items : fail(`.${name}() needs a list or a set`));
      switch (name) {
        case 'size': return items.length;
        case 'hasAny': { const o = other(); return items.some((i) => has(o, i)); }
        case 'hasAll': return other().every((i) => has(items, i));
        case 'hasOnly': { const o = other(); return items.every((i) => has(o, i)); }
        case 'contains': return has(items, a);
        case 'toSet': return new RSet(items);
        case 'join': return joined(items.map((i) => (typeof i === 'object' ? fail('.join() needs texts or numbers') : String(i))), text(a));
        case 'concat': { const o = other(); make(items.length + o.length, 4); return [...items, ...o]; }
        case 'removeAll': { const o = other(); return items.filter((i) => !has(o, i)); }
        case 'union': return new RSet([...items, ...other()]);
        case 'intersection': { const o = other(); return new RSet(items.filter((i) => has(o, i))); }
        case 'difference': { const o = other(); return new RSet(items.filter((i) => !has(o, i))); }
      }
    }
    if (of instanceof Diff) {
      const { now, old } = of;
      spend((Object.keys(now).length + Object.keys(old).length) * 4);
      const keys = { added: Object.keys(now).filter((k) => !own(old, k)), removed: Object.keys(old).filter((k) => !own(now, k)), both: Object.keys(now).filter((k) => own(old, k)) };
      const changed = keys.both.filter((k) => !same(now[k], old[k]));
      switch (name) {
        case 'addedKeys': return new RSet(keys.added);
        case 'removedKeys': return new RSet(keys.removed);
        case 'changedKeys': return new RSet(changed);
        case 'unchangedKeys': return new RSet(keys.both.filter((k) => !changed.includes(k)));
        case 'affectedKeys': return new RSet([...keys.added, ...keys.removed, ...changed]);
      }
    } else if (isMap(of)) {
      if (name !== 'get') spend(Object.keys(of).length);
      switch (name) {
        case 'size': return Object.keys(of).length;
        case 'keys': return new RSet(Object.keys(of));
        case 'values': return Object.values(of);
        case 'diff': return isMap(a) ? new Diff(of, a) : fail('.diff() needs a map');
        case 'get': {
          let at: unknown = of;
          for (const k of Array.isArray(a) ? a : [a]) { if (!isMap(at) || typeof k !== 'string' || !own(at, k)) return b; at = at[k]; }
          return at;
        }
      }
    }
    if (of instanceof Span) {
      if (name === 'seconds') return Math.trunc(of.ms / 1000);
      if (name === 'nanos') return Math.round((of.ms % 1000) * 1e6);
    }
    const ms = asTime(of);
    if (ms !== null) {
      const d = new Date(ms);
      switch (name) {
        case 'toMillis': return ms;
        case 'seconds': return d.getUTCSeconds();
        case 'nanos': return d.getUTCMilliseconds() * 1e6;
        case 'year': return d.getUTCFullYear();
        case 'month': return d.getUTCMonth() + 1;
        case 'day': return d.getUTCDate();
        case 'hours': return d.getUTCHours();
        case 'minutes': return d.getUTCMinutes();
        case 'dayOfWeek': return d.getUTCDay() || 7;
        case 'dayOfYear': return Math.floor((ms - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86_400_000) + 1;
        case 'date': return new Time(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
        case 'time': return new Span(ms - Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
      }
    }
    return fail(`A ${typeName(of)} has no method .${name}()`);
  }
  /** split() and replace() take plain text here; a pattern would silently do something else than in Firestore. */
  private plain(v: string, name: string): string {
    if (/^\[.\]$/.test(v)) return v[1];
    if (/^\\[^A-Za-z0-9]$/.test(v)) return v[1];
    return v && !/[\\^$.|?*+()[\]{}]/.test(v) ? v : fail(`.${name}() takes a plain text; patterns are not available yet`);
  }
}

const cache = new Map<string, ParsedRules>();
const MAX_CACHED_TEXT = 8_000_000;
let cached = 0;
function parsed(text: string, kind: RulesKind): ParsedRules {
  const key = `${kind}:${text}`;
  let p = cache.get(key);
  if (!p) {
    p = parseRules(text, kind);
    cache.set(key, p);
    cached += key.length;
    for (const old of cache.keys()) {
      if (cache.size <= 500 && cached <= MAX_CACHED_TEXT) break;
      cache.delete(old);
      cached -= old.length;
    }
  }
  return p;
}

/** Decides one request. Pure: the documents for get() and exists() must be passed in. */
export function evaluateRules(req: RulesRequest): RulesDecision {
  return withBudget(req.budget || { left: MOST_WORK }, () => evaluate(req));
}
function evaluate(req: RulesRequest): RulesDecision {
  const path = req.path.replace(/^\/+|\/+$/g, '');
  const target = path ? path.split('/') : [];
  const rules = parsed(req.rulesText, req.kind || 'database');
  if (rules.firebase) return evaluateFirebase(rules, { ...req, path });
  const steps: string[] = [];
  const deny = (matchedRule: string, reason: string, needs: string[] = []): RulesDecision => ({ allowed: false, matchedRule, matchedLine: 0, reason, evaluationSteps: steps, needs });
  const run = new Evaluation({ ...req, path });
  for (const rule of rules.rules) {
    if (!rule.ops.includes(req.operation)) continue;
    let params = matchPattern(rule.pattern, target);
    if (!params && rules.style === 'collection' && rule.pattern.length === 2 && (req.tree || target.length === 1) && target.length) {
      params = matchPattern([rule.pattern[0]], [target[0]]) && { id: target[1] || '' };
    }
    if (!params) continue;
    const at = `Line ${rule.line}: ${rule.text}`;
    try {
      const vars = new Map<string, unknown>();
      const last = target[target.length - 1];
      for (const [k, v] of Object.entries(params)) vars.set(k, req.wholeCollection && v.split('/').pop() === last ? new Unknown(`"${k}"`) : v);
      run.pathVars = vars;
      const ok = run.allows(rule, vars);
      steps.push(`${at} => ${ok ? 'ALLOW' : 'FALSE'}`);
      if (ok) return { allowed: true, matchedRule: rule.text, matchedLine: rule.line, reason: `Allowed by the rule on line ${rule.line}`, evaluationSteps: steps, needs: [] };
    } catch (err) {
      if (err instanceof NeedsDocument) return deny('', `The rules need the document "${err.path}"`, [err.path]);
      if (err instanceof RulesTooCostly) return deny('', err.message);
      if (!(err instanceof RuleFailure)) throw err;
      steps.push(`${at} => ERROR: ${err.message}`);
    }
  }
  return deny(
    'Implicit deny (no matching allow rule evaluated to true)',
    steps.length ? 'No matching rule allows this request.' : `No rule matches "/${path}" for "${req.operation}".`
  );
}

/** The same, and reads what get() and exists() ask for. */
export async function decideRules(req: RulesRequest, read: (path: string) => Promise<Record<string, unknown> | null>, documents = new Map<string, Record<string, unknown> | null>()): Promise<RulesDecision> {
  const budget = req.budget || { left: MOST_WORK };
  // `documents` may hold more, from other requests of the same call; one request can ask for MAX_LOOKUPS.
  for (let i = 0; i <= MAX_LOOKUPS; i++) {
    const decision = evaluateRules({ ...req, documents, budget });
    if (!decision.needs.length) return decision;
    for (const path of decision.needs) documents.set(path, await read(path));
  }
  throw new Error('RULES_LOOKUP_LIMIT');
}

/** A rules file made for Firebase, which is decided exactly as Firebase does. */
export const isFirebaseRules = (text: string, kind: RulesKind = 'database'): boolean => parsed(text || '', kind).firebase;
