/**
 * Decides rules files written for Firebase (`service cloud.firestore`, `service firebase.storage`) the way Firebase
 * does. Rules for `service nexaid.db` and `service nexaid.storage` are decided by evaluate.ts and mean what they
 * always meant. Every detail here was compared with Firebase's own emulator.
 *
 * Two things are different, because documents are kept as JSON: a time is a text such as 2026-01-31T10:00:00Z, so it is a
 * `timestamp` and a `string` at once, and 2.0 in a document is an `int`.
 */
import crypto from 'node:crypto';
import type { RulesDecision, RulesRequest } from './evaluate.ts';
import { firebaseMatches, firebaseReplace, firebaseSplit } from './firebaseRegex.ts';
import type { Expr, FnDef, ParsedRules, PatternPart, Scope } from './parser.ts';
import { isKnown, KnownMap, Known, knownCompare, knownSame, RuleFailure as Failure, type Compare } from './queryProof.ts';
import { PatternError } from './regex.ts';
import { joined, unitOf, make, MAX_NESTED, RulesTooCostly, spend } from './work.ts';

class NeedsDocument extends Error {
  readonly path: string;
  constructor(path: string) { super(path); this.path = path; }
}
class Float { readonly v: number; constructor(v: number) { this.v = v; } }
class Time { readonly ms: number; constructor(ms: number) { this.ms = ms; } }
class Span { readonly ms: number; constructor(ms: number) { this.ms = ms; } }
class Bytes { readonly list: number[]; constructor(list: Iterable<number>) { this.list = [...list]; } }
class Geo { readonly lat: number; readonly lng: number; constructor(lat: number, lng: number) { this.lat = lat; this.lng = lng; } }
class Path { readonly parts: string[]; constructor(parts: string[]) { this.parts = parts; } }
class RSet { readonly items: unknown[]; constructor(items: unknown[]) { this.items = []; for (const i of items) if (!has(this.items, i, 'loose')) this.items.push(i); } }
class Diff { readonly now: Dict; readonly old: Dict; constructor(now: Dict, old: Dict) { this.now = now; this.old = old; } }
/** Not known for this question, for example one document's data when somebody asks for a whole collection. */
class Missing { readonly why: string; constructor(why: string) { this.why = why; } }
type Dict = Record<string, unknown>;
type Lazy = () => unknown;
interface Env { vars: Map<string, Lazy>; scope: Scope }

const MAX_STEPS = 10_000;
const MAX_LOOKUPS = 10;
const EARTH = 6_371_010;
const fail = (msg: string): never => { throw new Failure(msg); };
const own = (o: Dict, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const isMap = (v: unknown): v is Dict => typeof v === 'object' && v !== null && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const isNumber = (v: unknown): v is number | Float => typeof v === 'number' || v instanceof Float;
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const num = (v: number | Float): number => (v instanceof Float ? v.v : v);
const int = (v: number): number => (Math.abs(v) < 2 ** 63 ? v : fail('This number is too big'));
function asTime(v: unknown): number | null {
  if (v instanceof Time) return v.ms;
  if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : ms;
}
/** Imported geo points are maps with exactly these two fields. */
function asGeo(v: unknown): Geo | null {
  if (v instanceof Geo) return v;
  return isMap(v) && Object.keys(v).length === 2 && typeof v.latitude === 'number' && typeof v.longitude === 'number' ? new Geo(v.latitude, v.longitude) : null;
}

function typeName(v: unknown): string {
  if (v instanceof Known) return fail(`The query does not say what ${v.name} is`);
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'list';
  if (v instanceof Float) return 'float';
  if (typeof v === 'number') return Number.isInteger(v) ? 'int' : 'float';
  if (typeof v === 'boolean') return 'bool';
  if (typeof v === 'string') return 'string';
  if (v instanceof Time) return 'timestamp';
  if (v instanceof Span) return 'duration';
  if (v instanceof RSet) return 'set';
  if (v instanceof Path) return 'path';
  if (v instanceof Bytes) return 'bytes';
  if (v instanceof Geo) return 'latlng';
  if (v instanceof Diff) return 'map difference';
  return 'map';
}
/** 1 == 1.0, but [1] is not [1.0]: inside lists and maps the type counts too. Not so in sets and in diff(), which are `loose`. */
type Strictness = 'inside' | 'top' | 'loose';
function same(a: unknown, b: unknown, how: Strictness = 'inside'): boolean {
  spend(typeof a === 'string' ? 1 + (a.length >> 6) : typeof a === 'object' && a !== null ? 10 : 1);
  const known = knownSame(a, b, COMPARE);
  if (known !== null) return known;
  if (isNumber(a) && isNumber(b)) return num(a) === num(b) && (how !== 'inside' || typeName(a) === typeName(b));
  if (a === b) return true;
  const deep = how === 'loose' ? how : 'inside';
  if (a instanceof Time || b instanceof Time) { const x = asTime(a); return x !== null && x === asTime(b); }
  if (a instanceof Span && b instanceof Span) return a.ms === b.ms;
  if (a instanceof Path && b instanceof Path) return same(a.parts, b.parts);
  if (a instanceof Bytes && b instanceof Bytes) return same(a.list, b.list);
  if (a instanceof Geo || b instanceof Geo) { const [x, y] = [asGeo(a), asGeo(b)]; return x !== null && y !== null && x.lat === y.lat && x.lng === y.lng; }
  if (a instanceof RSet && b instanceof RSet) return a.items.length === b.items.length && a.items.every((i) => has(b.items, i, 'loose'));
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => same(v, b[i], deep));
  if (isMap(a) && isMap(b)) { const k = Object.keys(a); return k.length === Object.keys(b).length && k.every((x) => own(b, x) && same(a[x], b[x], deep)); }
  return false;
}
function has(list: unknown[], v: unknown, how: Strictness = 'inside'): boolean { return list.some((i) => same(i, v, how)); }
/** `<` and the like, or null when the two cannot be compared. */
function ordered(op: string, a: unknown, b: unknown): boolean | null {
  const compare = (p: number | string, q: number | string): boolean => (op === '<' ? p < q : op === '<=' ? p <= q : op === '>' ? p > q : p >= q);
  const [x, y] = [asTime(a), asTime(b)];
  if (isNumber(a) && isNumber(b)) return compare(num(a), num(b));
  if (x !== null && y !== null) return compare(x, y);
  if (a instanceof Span && b instanceof Span) return compare(a.ms, b.ms);
  return typeof a === 'string' && typeof b === 'string' ? compare(a, b) : null;
}
const COMPARE: Compare = { same: (a, b) => same(a, b, 'top'), less: (a, b) => ordered('<', a, b) ?? fail('These two cannot be compared') };
/** 1.5, 1.0, 1.0E7 */
function floatText(v: number): string {
  if (!Number.isFinite(v)) return Number.isNaN(v) ? 'NaN' : v > 0 ? 'Infinity' : '-Infinity';
  const abs = Math.abs(v);
  if (abs === 0 || (abs >= 1e-3 && abs < 1e7)) return Number.isInteger(v) ? `${v}.0` : String(v);
  const [digits, power] = v.toExponential().split('e');
  return `${digits.includes('.') ? digits : `${digits}.0`}E${Number(power)}`;
}
function toText(v: unknown): string {
  if (v instanceof Float || (typeof v === 'number' && !Number.isInteger(v))) return floatText(num(v));
  if (v instanceof Path) return `/${joined(v.parts, '/')}`;
  return v === null || ['string', 'number', 'boolean'].includes(typeof v) ? String(v) : fail(`A ${typeName(v)} cannot be made a text`);
}
/** The checksum with its lowest byte first, as Firebase gives it. */
function crc(list: number[], polynomial: number): Bytes {
  spend(list.length * 2);
  let c = 0xffffffff;
  for (const b of list) { c ^= b; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ polynomial : c >>> 1; }
  c = ~c >>> 0;
  return new Bytes([c & 255, (c >>> 8) & 255, (c >>> 16) & 255, c >>> 24]);
}

/** What the names in a path stand for, or null when the path does not fit. `hidden`: the last part is not a real name. */
export function matchFirebasePath(pattern: PatternPart[], target: string[], version: 1 | 2, hidden = false): Map<string, Lazy> | null {
  const last = target.length - 1;
  const value = (v: unknown, to: number): Lazy => (hidden && to >= last ? () => fail('This part of the path is not known for a whole list') : () => v);
  const go = (p: number, t: number): Array<[string, Lazy]> | null => {
    if (p === pattern.length) return t === target.length ? [] : null;
    const part = pattern[p];
    if (part.t === 'rest') {
      const rest = pattern.length - p - 1;
      const least = version === 2 ? 0 : 1;
      if (rest === 0) return target.length - t >= least ? [[part.name, value(new Path(target.slice(t)), last)]] : null;
      for (let end = t + least; end <= target.length; end++) {
        const more = go(p + 1, end);
        if (more) return [[part.name, value(new Path(target.slice(t, end)), end - 1)], ...more];
      }
      return null;
    }
    if (t >= target.length || (part.t === 'text' && part.value !== target[t])) return null;
    const more = go(p + 1, t + 1);
    return more && (part.t === 'one' ? [[part.name, value(target[t], t)], ...more] : more);
  };
  const found = go(0, 0);
  return found && new Map(found);
}

class Evaluation {
  private steps = 0;
  private nested = 0;
  private readonly looked = new Set<string>();
  private readonly root: Dict;
  private pathVars = new Map<string, Lazy>();
  private readonly storage: boolean;
  private readonly req: RulesRequest;

  constructor(req: RulesRequest, target: string[]) {
    this.req = req;
    this.storage = req.kind === 'storage';
    const claims = req.claims || {};
    const token: Dict = {
      ...(req.isAdmin ? { admin: true } : {}),
      // Claims first, so that nobody can replace the fields below with a claim of their own.
      ...claims,
      ...(req.token || {}),
      ...(req.uid !== undefined ? { sub: req.uid, user_id: req.uid } : {}),
    };
    for (const [k, v] of [['email', req.email], ['email_verified', req.emailVerified]] as const) { if (v === undefined) delete token[k]; else token[k] = v; }
    const auth = req.authenticated ? { uid: req.uid ?? new Missing('the user ID'), token } : null;
    const listing = req.operation === 'list';
    const writes = !listing && req.operation !== 'get';
    const doc = (data: unknown): Dict => (this.storage ? (data as Dict) : { data, id: target[target.length - 1], __name__: new Path(target) });
    const stored = req.resourceData ? doc(req.resourceData) : req.tree ? new Missing('resource') : null;
    const sent = req.operation === 'delete' ? null : req.requestData ? doc(req.requestData) : new Missing('request.resource');
    const place = new Path(listing ? target.slice(0, -1) : target);
    this.root = {
      request: {
        auth, path: place, time: new Time(req.now ?? Date.now()),
        ...(this.storage ? {} : { method: req.operation }),
        ...(writes ? { resource: sent } : {}),
        ...(listing && !this.storage ? { query: { limit: req.query?.limit ?? null, offset: req.query?.offset ?? 0, orderBy: req.query?.orderBy ?? {} } } : {}),
      },
      // A list is allowed or refused as a whole: only what the query itself asks for is known about its documents.
      resource: listing && this.storage ? null : req.wholeCollection ? { data: req.found ?? new Missing('resource.data, because it differs per document') } : stored,
    };
  }

  allows(when: Expr | null, scope: Scope, vars: Map<string, Lazy>): boolean {
    this.pathVars = vars;
    if (!when) return true;
    const v = this.run(when, { vars, scope });
    return typeof v === 'boolean' ? v : fail(`A condition must be true or false, not a ${typeName(v)}`);
  }

  private known(v: unknown): unknown { return v instanceof Missing ? fail(`${v.why} is not known here`) : v; }

  private run(e: Expr, env: Env): unknown {
    if (++this.steps > MAX_STEPS) fail('The rules need too many steps');
    if (this.nested >= MAX_NESTED) throw new RulesTooCostly('The rules are nested too deeply');
    this.nested++;
    try { return this.value(e, env); } finally { this.nested--; }
  }
  private value(e: Expr, env: Env): unknown {
    switch (e.t) {
      case 'lit': return e.float ? new Float(e.value as number) : e.value;
      case 'bytes': return new Bytes(e.value);
      case 'var': {
        const lazy = env.vars.get(e.name);
        if (lazy) return this.known(lazy());
        return e.name === 'request' || e.name === 'resource' ? this.known(this.root[e.name]) : fail(`"${e.name}" does not exist here`);
      }
      case 'member': return this.field(this.run(e.of, env), e.name);
      case 'index': {
        const of = this.run(e.of, env);
        const at = this.run(e.at, env);
        if (isMap(of) || of instanceof KnownMap) return typeof at === 'string' ? this.field(of, at) : fail(`A map has no entry of the type ${typeName(at)}`);
        const list = this.sliceable(of);
        return isInt(at) && at >= 0 && at < list.length ? list[at] : fail(`There is no entry ${isInt(at) ? at : ''} here`);
      }
      case 'slice': {
        const of = this.run(e.of, env);
        const [from, to] = [this.run(e.from, env), this.run(e.to, env)];
        const list = this.sliceable(of);
        if (!isInt(from) || !isInt(to) || from < 0 || to < 1 || from > to || to > list.length) return fail('This range does not exist here');
        spend((to - from) / 8);
        return of instanceof Path ? new Path(of.parts.slice(from, to)) : (list as string).slice(from, to);
      }
      case 'un': {
        const a = this.run(e.a, env);
        if (e.op === '!') return typeof a === 'boolean' ? !a : fail(`! needs true or false, not a ${typeName(a)}`);
        if (a instanceof Span) return new Span(-a.ms);
        return a instanceof Float ? new Float(-a.v) : typeof a === 'number' ? -a : fail(`- needs a number, not a ${typeName(a)}`);
      }
      case 'bin': return this.binary(e, env);
      case 'is': return this.is(this.run(e.a, env), e.type);
      case 'if': {
        const test = this.run(e.test, env);
        if (typeof test !== 'boolean') fail('"? :" needs true or false in front');
        return this.run(test ? e.yes : e.no, env);
      }
      case 'list': return e.items.map((i) => this.run(i, env));
      case 'map': {
        const out: Dict = Object.create(null);
        for (const [k, v] of e.items) { const key = this.run(k, env); out[typeof key === 'string' ? key : fail('The names in a map must be texts')] = this.run(v, env); }
        return out;
      }
      case 'path': return new Path(e.parts.flatMap((p) => {
        if (typeof p === 'string') return [p];
        const v = this.run(p, env);
        if (v instanceof Path) return v.parts;
        return v !== null && v !== '' && ['string', 'number'].includes(typeof v) ? [toText(v)] : fail('A part of a path must be a text that is not empty');
      }));
      case 'method': return this.method(e.name, this.run(e.of, env), e.args.map((a) => this.run(a, env)));
      case 'call': return this.call(e, env);
    }
  }

  private sliceable(v: unknown): string | unknown[] {
    return typeof v === 'string' || Array.isArray(v) ? v : v instanceof Path ? v.parts : fail(`A ${typeName(v)} has no numbered entries`);
  }
  private field(of: unknown, name: string): unknown {
    if (of === null) return fail(`null has no field "${name}"`);
    if (of instanceof KnownMap) return of.field(name);
    if (isMap(of)) return own(of, name) ? this.known(of[name]) : fail(`The field "${name}" does not exist`);
    return fail(`A ${typeName(of)} has no field "${name}"`);
  }

  private binary(e: Expr & { t: 'bin' }, env: Env): unknown {
    if (e.op === '&&' || e.op === '||') {
      // When one side fails, the other can still decide.
      const decides = e.op === '||';
      const side = (x: Expr): boolean | Failure => {
        try {
          const v = this.run(x, env);
          return typeof v === 'boolean' ? v : new Failure(`${e.op} needs true or false, not a ${typeName(v)}`);
        } catch (err) {
          if (err instanceof Failure) return err;
          throw err;
        }
      };
      const a = side(e.a);
      if (a === decides) return decides;
      const b = side(e.b);
      if (b === decides) return decides;
      if (a instanceof Failure) throw a;
      if (b instanceof Failure) throw b;
      return !decides;
    }
    const a = this.run(e.a, env);
    const b = this.run(e.b, env);
    const wrong = (): never => fail(`${e.op} does not work with a ${typeName(a)} and a ${typeName(b)}`);
    if (e.op === '==') return same(a, b, 'top');
    if (e.op === '!=') return !same(a, b, 'top');
    if (e.op === 'in') {
      if (a instanceof Known && !Array.isArray(b) && !(b instanceof RSet)) return wrong();
      if (b instanceof Known) return b.contains(a, COMPARE);
      if (b instanceof KnownMap) return typeof a === 'string' ? (b.field(a), true) : wrong();
      if (Array.isArray(b)) return has(b, a);
      if (b instanceof RSet) return has(b.items, a, 'loose');
      return isMap(b) ? typeof a === 'string' && own(b, a) : wrong();
    }
    const [x, y] = [asTime(a), asTime(b)];
    if (['<', '<=', '>', '>='].includes(e.op)) {
      return knownCompare(e.op, a, b, COMPARE) ?? ordered(e.op, a, b) ?? wrong();
    }
    if (isNumber(a) && isNumber(b)) {
      const [p, q] = [num(a), num(b)];
      if (isInt(a) && isInt(b)) {
        if ((e.op === '/' || e.op === '%') && q === 0) fail('Division by zero');
        // Whole numbers stay whole: 7 / 2 is 3.
        return int(e.op === '+' ? p + q : e.op === '-' ? p - q : e.op === '*' ? p * q : e.op === '/' ? Math.trunc(p / q) : p % q);
      }
      return new Float(e.op === '+' ? p + q : e.op === '-' ? p - q : e.op === '*' ? p * q : e.op === '/' ? p / q : p % q);
    }
    if (e.op === '+') {
      if (typeof a === 'string' && typeof b === 'string') { make(a.length + b.length, 1 / 16); return a + b; }
      if (a instanceof Span && b instanceof Span) return new Span(a.ms + b.ms);
      if (b instanceof Span && x !== null) return new Time(x + b.ms);
      if (a instanceof Span && y !== null) return new Time(y + a.ms);
    }
    if (e.op === '-') {
      if (a instanceof Span && b instanceof Span) return new Span(a.ms - b.ms);
      if (b instanceof Span && x !== null) return new Time(x - b.ms);
      if (x !== null && y !== null) return new Span(x - y);
    }
    return wrong();
  }

  private is(v: unknown, type: string): boolean {
    const t = typeName(v);
    if (type === 'number') return t === 'int' || t === 'float';
    if (type === 'timestamp') return asTime(v) !== null;
    if (type === 'latlng') return v instanceof KnownMap ? fail(`The query does not say what ${v.name} is`) : asGeo(v) !== null;
    return type !== 'set' && t === type;
  }

  private lookup(v: unknown, after: boolean): Dict | null {
    if (!(v instanceof Path)) return fail('A path is needed, for example /databases/$(database)/documents/users/$(request.auth.uid)');
    const [a, db, c, ...rest] = v.parts;
    if (a !== 'databases' || db !== '(default)' || c !== 'documents' || !rest.length || rest.length % 2) fail(`"/${v.parts.join('/')}" is not the path of a document. It must begin with /databases/$(database)/documents/`);
    const path = rest.join('/');
    this.looked.add(path);
    if (this.looked.size > MAX_LOOKUPS) fail(`Rules can read at most ${MAX_LOOKUPS} documents per request`);
    let data = after ? this.req.after?.get(path) : undefined;
    if (data === undefined) data = this.req.documents?.get(path);
    if (data === undefined) throw new NeedsDocument(path);
    return data === null ? null : { data, id: rest[rest.length - 1], __name__: v };
  }

  private call(e: Expr & { t: 'call' }, env: Env): unknown {
    let fn: FnDef | undefined;
    for (let s: Scope | null = env.scope; s && !fn; s = s.parent) fn = s.fns.get(e.name);
    if (fn) {
      if (e.args.length !== fn.params.length) return fail(`${e.name}() takes ${fn.params.length} values, not ${e.args.length}`);
      // Of the path, a function sees the names around it. The values of the calling function it does not see.
      const inner: Env = { vars: new Map(), scope: fn.scope };
      for (let s: Scope | null = fn.scope; s; s = s.parent) for (const p of s.pattern) if (p.t !== 'text' && this.pathVars.has(p.name)) inner.vars.set(p.name, this.pathVars.get(p.name)!);
      // Worked out when they are used, and only once.
      const lazy = (x: Expr, at: Env): Lazy => { let v: { v: unknown } | null = null; return () => (v ??= { v: this.run(x, at) }).v; };
      fn.params.forEach((p, i) => inner.vars.set(p, lazy(e.args[i], env)));
      for (const l of fn.lets) { spend(inner.vars.size); const before = { ...inner, vars: new Map(inner.vars) }; inner.vars.set(l.name, lazy(l.value, before)); }
      return this.run(fn.body, inner);
    }
    const args = e.args.map((a) => this.run(a, env));
    const [a, b] = args;
    const wrong = (): never => fail(`${e.name}() does not work with ${args.length ? args.map(typeName).join(', ') : 'nothing'}`);
    const count = (n: number): void => { if (args.length !== n) fail(`${e.name}() takes ${n} value${n === 1 ? '' : 's'}, not ${args.length}`); };
    const ints = (n: number): number[] => { count(n); return args.map((v) => (isInt(v) ? v : wrong())); };
    const n = (v: unknown): number => (isNumber(v) ? num(v) : wrong());
    if (!this.storage && ['get', 'exists', 'getAfter', 'existsAfter'].includes(e.name)) {
      count(1);
      const doc = this.lookup(a, e.name.endsWith('After'));
      return e.name.startsWith('get') ? doc : doc !== null;
    }
    if (this.storage && (e.name === 'firestore.get' || e.name === 'firestore.exists')) {
      count(1);
      const doc = this.lookup(a, false);
      return e.name === 'firestore.get' ? doc : doc !== null;
    }
    switch (e.name) {
      case 'debug': return args.length ? a : wrong();
      case 'string': count(1); return toText(a);
      case 'int': {
        count(1);
        if (isNumber(a)) return int(Math.trunc(num(a)));
        return typeof a === 'string' && /^[+-]?\d{1,19}$/.test(a) ? int(Number(a)) : fail('int(): this is not a whole number');
      }
      case 'float': {
        count(1);
        if (isNumber(a)) return new Float(num(a));
        return typeof a === 'string' && /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/.test(a) ? new Float(Number(a)) : fail('float(): this is not a number');
      }
      case 'path': {
        count(1);
        if (typeof a !== 'string') return wrong();
        make(a.length);
        const parts = a.replace(/^\//, '').split('/');
        return parts.every(Boolean) ? new Path(parts) : fail(`"${a.slice(0, 80)}" is not a path`);
      }
      case 'math.abs': { count(1); const v = Math.abs(n(a)); return isInt(a) ? v : new Float(v); }
      case 'math.ceil': count(1); return new Float(Math.ceil(n(a)));
      case 'math.floor': count(1); return new Float(Math.floor(n(a)));
      case 'math.round': { count(1); const v = n(a); return Number.isFinite(v) ? int(Math.round(v)) : wrong(); }
      case 'math.sqrt': count(1); return new Float(Math.sqrt(n(a)));
      case 'math.pow': count(2); return new Float(Math.pow(n(a), n(b)));
      case 'math.isNaN': count(1); return Number.isNaN(n(a));
      case 'timestamp.value': return new Time(ints(1)[0]);
      case 'timestamp.date': {
        const [year, month, day] = ints(3);
        const t = new Date(0);
        t.setUTCFullYear(year, month - 1, day);
        return t.getUTCMonth() === month - 1 && t.getUTCDate() === day ? new Time(t.getTime()) : fail('This date does not exist');
      }
      case 'duration.time': { const [h, m, s, ns] = ints(4); return new Span(((h * 60 + m) * 60 + s) * 1000 + ns / 1e6); }
      case 'duration.abs': count(1); return a instanceof Span ? new Span(Math.abs(a.ms)) : wrong();
      case 'duration.value': {
        count(2);
        const unit = unitOf(b);
        return isInt(a) ? new Span(a * (unit ?? fail('duration.value(): the unit must be w, d, h, m, s, ms or ns'))) : wrong();
      }
      case 'latlng.value': {
        count(2);
        const [lat, lng] = [n(a), n(b)];
        return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? new Geo(lat, lng) : fail('latlng.value(): the latitude is from -90 to 90, the longitude from -180 to 180');
      }
      case 'hashing.md5': case 'hashing.sha256': case 'hashing.crc32': case 'hashing.crc32c': {
        count(1);
        make(a instanceof Bytes ? a.list.length : typeof a === 'string' ? a.length : 0, 4);
        const list = a instanceof Bytes ? a.list : typeof a === 'string' ? [...Buffer.from(a)] : wrong();
        if (e.name === 'hashing.crc32') return crc(list, 0xedb88320);
        if (e.name === 'hashing.crc32c') return crc(list, 0x82f63b78);
        return new Bytes(crypto.createHash(e.name.slice(8)).update(Buffer.from(list)).digest());
      }
      default: return fail(`The function ${e.name}() does not exist`);
    }
  }

  private method(name: string, of: unknown, args: unknown[]): unknown {
    if (isKnown(of)) return of.method(name, args, COMPARE);
    const [a, b] = args;
    const none = (): never => fail(`A ${typeName(of)} has no method .${name}()`);
    const count = (n: number): void => { if (args.length !== n) fail(`.${name}() takes ${n} value${n === 1 ? '' : 's'}, not ${args.length}`); };
    const wrong = (): never => fail(`.${name}() of a ${typeName(of)} does not work with a ${args.map(typeName).join(' and a ')}`);
    const text = (v: unknown): string => (typeof v === 'string' ? v : wrong());
    const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : wrong());
    const set = (v: unknown): unknown[] => (v instanceof RSet ? v.items : wrong());
    if (typeof of === 'string') {
      if (name !== 'size') spend(of.length / 8);
      const pattern = <T>(run: () => T): T => {
        try { return run(); } catch (err) { if (err instanceof PatternError) return fail(err.message); throw err; }
      };
      switch (name) {
        case 'size': count(0); return of.length;
        case 'matches': count(1); return pattern(() => firebaseMatches(text(a), of));
        case 'split': count(1); return pattern(() => firebaseSplit(text(a), of));
        case 'replace': count(2); return pattern(() => firebaseReplace(text(a), of, text(b)));
        // As in Firebase only for A to Z.
        case 'lower': count(0); return of.replace(/[A-Z]+/g, (x) => x.toLowerCase());
        case 'upper': count(0); return of.replace(/[a-z]+/g, (x) => x.toUpperCase());
        case 'trim': count(0); return of.trim();
        case 'toUtf8': count(0); make(of.length, 8); return new Bytes(Buffer.from(of));
      }
    }
    if (of instanceof Bytes) {
      count(0);
      if (name === 'size') return of.list.length;
      make(of.list.length);
      if (name === 'toHexString') return Buffer.from(of.list).toString('hex').toUpperCase();
      if (name === 'toBase64') return Buffer.from(of.list).toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
      return none();
    }
    if (Array.isArray(of)) {
      switch (name) {
        case 'size': count(0); return of.length;
        case 'hasAny': { count(1); const o = list(a); return of.some((i) => has(o, i)); }
        case 'hasAll': count(1); return list(a).every((i) => has(of, i));
        case 'hasOnly': { count(1); const o = list(a); return of.every((i) => has(o, i)); }
        case 'concat': { count(1); const o = list(a); make(of.length + o.length, 4); return [...of, ...o]; }
        case 'removeAll': { count(1); const o = list(a); return of.filter((i) => !has(o, i)); }
        case 'toSet': count(0); return new RSet(of);
        case 'join': count(1); make(of.length); return joined(of.map(toText), text(a));
      }
      return none();
    }
    if (of instanceof RSet) {
      const either = (v: unknown): unknown[] => (v instanceof RSet ? v.items : list(v));
      switch (name) {
        case 'size': count(0); return of.items.length;
        case 'hasAny': { count(1); const o = either(a); return of.items.some((i) => has(o, i, 'loose')); }
        case 'hasAll': count(1); return either(a).every((i) => has(of.items, i, 'loose'));
        case 'hasOnly': { count(1); const o = either(a); return of.items.every((i) => has(o, i, 'loose')); }
        case 'union': count(1); return new RSet([...of.items, ...set(a)]);
        case 'intersection': { count(1); const o = set(a); return new RSet(of.items.filter((i) => has(o, i, 'loose'))); }
        case 'difference': { count(1); const o = set(a); return new RSet(of.items.filter((i) => !has(o, i, 'loose'))); }
      }
      return none();
    }
    if (of instanceof Diff) {
      const { now, old } = of;
      count(0);
      spend((Object.keys(now).length + Object.keys(old).length) * 4);
      const both = Object.keys(now).filter((k) => own(old, k));
      const changed = both.filter((k) => !same(now[k], old[k], 'loose'));
      const added = Object.keys(now).filter((k) => !own(old, k));
      const removed = Object.keys(old).filter((k) => !own(now, k));
      switch (name) {
        case 'addedKeys': return new RSet(added);
        case 'removedKeys': return new RSet(removed);
        case 'changedKeys': return new RSet(changed);
        case 'unchangedKeys': return new RSet(both.filter((k) => !changed.includes(k)));
        case 'affectedKeys': return new RSet([...added, ...removed, ...changed]);
      }
      return none();
    }
    if (of instanceof Path) {
      if (name !== 'bind') return none();
      count(1);
      if (!isMap(a)) return wrong();
      return new Path(of.parts.map((p) => {
        const id = /^\{(\w+)\}$/.exec(p);
        return id && own(a, id[1]) ? text(a[id[1]]) : p;
      }));
    }
    if (of instanceof Span) {
      count(0);
      if (name === 'seconds') return Math.trunc(of.ms / 1000);
      return name === 'nanos' ? Math.round((of.ms % 1000) * 1e6) : none();
    }
    const geo = asGeo(of);
    if (geo) {
      if (name === 'latitude') { count(0); return new Float(geo.lat); }
      if (name === 'longitude') { count(0); return new Float(geo.lng); }
      if (name === 'distance') {
        count(1);
        const to = asGeo(a) || wrong();
        const r = Math.PI / 180;
        const h = Math.sin(((to.lat - geo.lat) * r) / 2) ** 2 + Math.cos(geo.lat * r) * Math.cos(to.lat * r) * Math.sin(((to.lng - geo.lng) * r) / 2) ** 2;
        return new Float(2 * EARTH * Math.asin(Math.min(1, Math.sqrt(h))));
      }
    }
    if (isMap(of)) {
      spend(Object.keys(of).length * (name === 'keys' ? 8 : 1));
      if (Object.values(of).some((v) => v instanceof Missing)) fail('This is not known for a whole list');
      switch (name) {
        case 'size': count(0); return Object.keys(of).length;
        case 'keys': count(0); return Object.keys(of).sort();
        case 'values': count(0); return Object.values(of);
        case 'diff': count(1); return isMap(a) ? new Diff(of, a) : wrong();
        case 'get': {
          count(2);
          const way = typeof a === 'string' ? [a] : list(a);
          let at: unknown = of;
          for (const k of way) { if (!isMap(at) || typeof k !== 'string' || !own(at, k)) return b; at = at[k]; }
          return at;
        }
      }
      return none();
    }
    const ms = asTime(of);
    if (ms !== null) {
      const t = new Date(ms);
      const midnight = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
      const parts: Record<string, () => unknown> = {
        toMillis: () => Math.floor(ms), seconds: () => t.getUTCSeconds(), nanos: () => t.getUTCMilliseconds() * 1e6, year: () => t.getUTCFullYear(), month: () => t.getUTCMonth() + 1, day: () => t.getUTCDate(),
        hours: () => t.getUTCHours(), minutes: () => t.getUTCMinutes(), dayOfWeek: () => t.getUTCDay() || 7, dayOfYear: () => Math.floor((ms - Date.UTC(t.getUTCFullYear(), 0, 1)) / 86_400_000) + 1,
        date: () => new Time(midnight), time: () => new Span(ms - midnight),
      };
      if (Object.hasOwn(parts, name)) { count(0); return parts[name](); }
    }
    return none();
  }
}

/** Rules with a mistake allow nothing at all, as Firebase would not have published them. */
export function evaluateFirebase(rules: ParsedRules, req: RulesRequest): RulesDecision {
  const steps: string[] = [];
  const deny = (matchedRule: string, reason: string, needs: string[] = []): RulesDecision => ({ allowed: false, matchedRule, matchedLine: 0, reason, evaluationSteps: steps, needs });
  if (rules.problems.length) return deny('', `The rules have a mistake in line ${rules.problems[0].line}: ${rules.problems[0].message}`);
  const target = [...(req.kind === 'storage' ? [] : ['databases', '(default)', 'documents']), ...req.path.split('/').filter(Boolean)];
  const run = new Evaluation(req, target);
  for (const rule of rules.rules) {
    if (!rule.ops.includes(req.operation)) continue;
    const vars = matchFirebasePath(rule.pattern, target, rules.version, req.wholeCollection);
    if (!vars) continue;
    const at = `Line ${rule.line}: ${rule.text}`;
    try {
      const ok = run.allows(rule.when, rule.scope, vars);
      steps.push(`${at} => ${ok ? 'ALLOW' : 'FALSE'}`);
      if (ok) return { allowed: true, matchedRule: rule.text, matchedLine: rule.line, reason: `Allowed by the rule on line ${rule.line}`, evaluationSteps: steps, needs: [] };
    } catch (err) {
      if (err instanceof NeedsDocument) return deny('', `The rules need the document "${err.path}"`, [err.path]);
      if (err instanceof RulesTooCostly) return deny('', err.message);
      if (!(err instanceof Failure)) throw err;
      steps.push(`${at} => ERROR: ${err.message}`);
    }
  }
  return deny('Implicit deny (no matching allow rule evaluated to true)', steps.length ? 'No matching rule allows this request.' : `No rule matches "/${req.path}" for "${req.operation}".`);
}
