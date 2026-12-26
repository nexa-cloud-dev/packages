/** Reads security rules: the Firestore style (`match /a/{b} { allow read: if …; }`) and the NexaID style (`collection "a" { read: …; }`). */
import { firebasePattern } from './firebaseRegex.ts';
import { compilePattern } from './regex.ts';
import { MAX_NESTED } from './work.ts';

export type Operation = 'get' | 'list' | 'create' | 'update' | 'delete';
export type Expr = { line: number } & (
  | { t: 'lit'; value: string | number | boolean | null; float?: boolean }
  | { t: 'bytes'; value: number[] }
  | { t: 'slice'; of: Expr; from: Expr; to: Expr }
  | { t: 'var'; name: string }
  | { t: 'member'; of: Expr; name: string }
  | { t: 'index'; of: Expr; at: Expr }
  | { t: 'call'; name: string; args: Expr[] }
  | { t: 'method'; of: Expr; name: string; args: Expr[] }
  | { t: 'un'; op: '!' | '-'; a: Expr }
  | { t: 'bin'; op: string; a: Expr; b: Expr }
  | { t: 'is'; a: Expr; type: string }
  | { t: 'if'; test: Expr; yes: Expr; no: Expr }
  | { t: 'list'; items: Expr[] }
  | { t: 'map'; items: Array<[Expr, Expr]> }
  | { t: 'path'; parts: Array<string | Expr> }
);
export interface FnDef { name: string; params: string[]; lets: Array<{ name: string; value: Expr }>; body: Expr; line: number; scope: Scope }
/** One `match` block; functions are visible inside the block they are written in. */
export interface Scope { parent: Scope | null; pattern: PatternPart[]; fns: Map<string, FnDef>; service?: string }
export type PatternPart = { t: 'text'; value: string } | { t: 'one'; name: string } | { t: 'rest'; name: string };
export interface AllowRule { ops: Operation[]; when: Expr | null; scope: Scope; pattern: PatternPart[]; line: number; text: string }
export interface Problem { line: number; message: string }
export interface ParsedRules {
  rules: AllowRule[];
  problems: Problem[];
  style: 'match' | 'collection';
  /** Written for Firebase: decided by firebase.ts, exactly as Firebase does. */
  firebase: boolean;
  version: 1 | 2;
  /** Firebase publishes these rules too, but what is named here never allows anything. */
  warnings: Problem[];
}
export type RulesKind = 'database' | 'storage';

class SyntaxProblem extends Error {
  readonly line: number;
  constructor(line: number, message: string) { super(message); this.line = line; }
}
type Token = { t: 'id' | 'num' | 'str' | 'bytes' | 'op' | 'end'; v: string; at: number; end: number; newLine: boolean };

const OPS: Record<string, Operation[]> = {
  read: ['get', 'list'], write: ['create', 'update', 'delete'], get: ['get'], list: ['list'], create: ['create'], update: ['update'], delete: ['delete'],
};
export const TYPES = ['bool', 'int', 'float', 'number', 'string', 'list', 'map', 'set', 'timestamp', 'duration', 'path', 'null'];
/** Functions without an object in front, with the smallest and largest number of values. */
export const GLOBALS: Record<string, [number, number]> = {
  get: [1, 1], exists: [1, 1], 'firestore.get': [1, 1], 'firestore.exists': [1, 1], string: [1, 1], int: [1, 1], float: [1, 1], bool: [1, 1], debug: [1, 1],
  'math.abs': [1, 1], 'math.ceil': [1, 1], 'math.floor': [1, 1], 'math.round': [1, 1], 'math.sqrt': [1, 1], 'math.pow': [2, 2],
  'timestamp.date': [3, 3], 'timestamp.value': [1, 1], 'duration.value': [2, 2], 'duration.time': [4, 4],
};
export const METHODS: Record<string, [number, number]> = {
  size: [0, 0], matches: [1, 1], startsWith: [1, 1], endsWith: [1, 1], contains: [1, 1], split: [1, 1], lower: [0, 0], upper: [0, 0], trim: [0, 0], replace: [2, 2],
  hasAny: [1, 1], hasAll: [1, 1], hasOnly: [1, 1], concat: [1, 1], removeAll: [1, 1], toSet: [0, 0], join: [1, 1],
  union: [1, 1], intersection: [1, 1], difference: [1, 1],
  keys: [0, 0], values: [0, 0], get: [2, 2], diff: [1, 1], affectedKeys: [0, 0], changedKeys: [0, 0], addedKeys: [0, 0], removedKeys: [0, 0], unchangedKeys: [0, 0],
  toMillis: [0, 0], seconds: [0, 0], nanos: [0, 0], year: [0, 0], month: [0, 0], day: [0, 0], hours: [0, 0], minutes: [0, 0], dayOfWeek: [0, 0], dayOfYear: [0, 0], date: [0, 0], time: [0, 0],
};
/** What Firebase knows. */
const FIREBASE_GLOBALS: Record<RulesKind, string[]> = {
  database: ['get', 'exists', 'getAfter', 'existsAfter'],
  storage: ['firestore.get', 'firestore.exists'],
};
const FIREBASE_BOTH = [
  'string', 'int', 'float', 'path', 'debug', 'math.abs', 'math.ceil', 'math.floor', 'math.round', 'math.sqrt', 'math.pow', 'math.isNaN', 'timestamp.date', 'timestamp.value',
  'duration.value', 'duration.time', 'duration.abs', 'latlng.value', 'hashing.md5', 'hashing.sha256', 'hashing.crc32', 'hashing.crc32c',
];
const FIREBASE_METHODS = new Set([
  'size', 'matches', 'split', 'lower', 'upper', 'trim', 'replace', 'toUtf8', 'hasAny', 'hasAll', 'hasOnly', 'concat', 'removeAll', 'toSet', 'join', 'union', 'intersection', 'difference',
  'keys', 'values', 'get', 'diff', 'affectedKeys', 'changedKeys', 'addedKeys', 'removedKeys', 'unchangedKeys', 'toMillis', 'seconds', 'nanos', 'year', 'month', 'day', 'hours', 'minutes', 'dayOfWeek',
  'dayOfYear', 'date', 'time', 'latitude', 'longitude', 'distance', 'toHexString', 'toBase64', 'bind',
]);
const FIREBASE_TYPES = ['bool', 'bytes', 'duration', 'float', 'int', 'latlng', 'list', 'map', 'number', 'path', 'set', 'string', 'timestamp'];
const FIREBASE_SERVICE: Record<RulesKind, string> = { database: 'cloud.firestore', storage: 'firebase.storage' };
/** Rules files made for Firebase name one of its services. All others keep the NexaID meaning. */
export const isFirebaseText = (source: string): boolean =>
  /(^|[\s;{}])service\s+(cloud\.firestore|firebase\.storage)\s*\{/.test(source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/.*$/gm, ''));
const NAMESPACES = ['math', 'timestamp', 'duration', 'firestore'];
const NOT_YET: Record<string, string> = {
  getAfter: 'getAfter() is not available yet', existsAfter: 'existsAfter() is not available yet', latlng: 'latlng is not available yet', hashing: 'hashing is not available yet',
};
const ROOTS = ['request', 'resource', 'auth', 'document', 'doc'];
const REQUEST_PARTS = ['auth', 'resource', 'data', 'time', 'method', 'path'];
const MAX_TEXT = 64 * 1024;
/** As in Firebase. */
const MAX_FIREBASE_TEXT = 256 * 1024;
const MAX_DEPTH = 60;
/** Blocks inside each other, and functions that call each other. */
const MAX_BLOCKS = 101;

export function parseRules(source: string, kind: RulesKind = 'database'): ParsedRules {
  const problems: Problem[] = [];
  const rules: AllowRule[] = [];
  // Before anything looks at the text.
  if (source.length > MAX_FIREBASE_TEXT) return { rules, problems: [{ line: 1, message: 'The rules are longer than 256 KB' }], style: 'match', firebase: false, version: 1, warnings: [] };
  const style = /(^|[\s;{}])collection\s+["'][^"']*["']\s*\{/.test(source.replace(/\/\/.*$/gm, '')) ? 'collection' : 'match';
  const firebase = style === 'match' && isFirebaseText(source);
  const warnings: Problem[] = [];
  const result: ParsedRules = { rules, problems, style, firebase, version: 1, warnings };
  if (source.length > (firebase ? MAX_FIREBASE_TEXT : MAX_TEXT)) {
    problems.push({ line: 1, message: `The rules are longer than ${firebase ? 256 : 64} KB` });
    return result;
  }

  // --- Reading words ---------------------------------------------------------------------------------
  let pos = 0;
  let ahead: Token | null = null;
  let depth = 0;
  const lineEnds: number[] = [];
  for (let i = source.indexOf('\n'); i >= 0; i = source.indexOf('\n', i + 1)) lineEnds.push(i);
  const lineAt = (at: number): number => {
    let [lo, hi] = [0, lineEnds.length];
    while (lo < hi) { const mid = (lo + hi) >> 1; if (lineEnds[mid] < at) lo = mid + 1; else hi = mid; }
    return lo + 1;
  };
  const fail = (at: number, message: string): never => { throw new SyntaxProblem(lineAt(at), message); };

  function peek(): Token {
    if (ahead) return ahead;
    let i = pos;
    let newLine = false;
    for (;;) {
      const c = source[i];
      if (c === '\n') { newLine = true; i++; } else if (c === ' ' || c === '\t' || c === '\r' || c === '\uFEFF' || c === '\u00a0') i++;
      else if (source.startsWith('//', i)) { while (i < source.length && source[i] !== '\n') i++; } else if (source.startsWith('/*', i)) {
        const end = source.indexOf('*/', i + 2);
        if (end < 0) fail(i, 'A comment is not closed with */');
        if (source.slice(i, end).includes('\n')) newLine = true;
        i = end + 2;
      } else break;
    }
    const at = i;
    const make = (t: Token['t'], v: string, end: number): Token => (ahead = { t, v, at, end, newLine });
    if (i >= source.length) return make('end', 'the end of the rules', i);
    const rest = source.slice(i, i + 300);
    if (firebase) {
      const text = firebaseToken(rest, i);
      if (text) return make(text.t, text.v, text.end);
    }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
    if (id) return make('id', id[0], i + id[0].length);
    const num = /^\d+(\.\d+)?([eE][+-]?\d+)?/.exec(rest);
    if (num) return make('num', num[0], i + num[0].length);
    const quote = source[i];
    if (quote === '"' || quote === "'") {
      let text = '';
      for (i++; ; i++) {
        const c = source[i];
        if (c === undefined || c === '\n') fail(at, `A text is not closed with ${quote}`);
        if (c === quote) return make('str', text, i + 1);
        if (c !== '\\') { text += c; continue; }
        const e = source[++i];
        if (e === undefined) fail(at, `A text is not closed with ${quote}`);
        // Other escapes keep the backslash, so '\d+' works as a pattern.
        text += ({ n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"' } as Record<string, string>)[e] ?? `\\${e}`;
      }
    }
    const two = rest.slice(0, 2);
    if (['&&', '||', '==', '!=', '<=', '>='].includes(two)) return make('op', two, i + 2);
    return make('op', quote, i + 1);
  }
  /** Texts, bytes and numbers as Firebase writes them. */
  function firebaseToken(rest: string, at: number): Pick<Token, 't' | 'v' | 'end'> | null {
    const num = /^(\d+\.\d+|\d+\.(?![A-Za-z_.])|\.\d+|\d+)/.exec(rest);
    if (num) {
      if (/^[A-Za-z_]/.test(rest.slice(num[0].length))) fail(at, `"${/^[\w.]+/.exec(rest)![0].slice(0, 40)}" is not a number`);
      if (!num[0].includes('.') && BigInt(num[0]) > 9223372036854775807n) fail(at, `The number ${num[0].slice(0, 40)} is too big`);
      return { t: 'num', v: num[0], end: at + num[0].length };
    }
    const quoted = /^(b?)(["'])/.exec(rest);
    if (!quoted) return null;
    const [open, b, quote] = quoted;
    let v = '';
    const add = (code: number, raw: boolean): void => {
      if (!b || raw) v += String.fromCodePoint(code);
      else for (const byte of Buffer.from(String.fromCodePoint(code))) v += String.fromCharCode(byte);
    };
    for (let i = at + open.length; ; ) {
      const c = source[i];
      if (c === undefined || c === '\n') return fail(at, `A text is not closed with ${quote}`);
      if (c === quote) return { t: b ? 'bytes' : 'str', v, end: i + 1 };
      if (c !== '\\') { const code = source.codePointAt(i)!; add(code, false); i += code > 0xffff ? 2 : 1; continue; }
      const e = source.slice(i + 1, i + 10);
      const code = /^(?:x([0-9A-Fa-f]{2})|u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8}))/.exec(e);
      const octal = /^[0-3][0-7]{2}/.exec(e);
      if (code || octal) {
        const n = code ? parseInt(code[1] || code[2] || code[3], 16) : parseInt(octal![0], 8);
        if (n > 0x10ffff) fail(i, 'This character does not exist');
        add(n, !code || Boolean(code[1]));
        i += 1 + (code || octal!)[0].length;
        continue;
      }
      const known = ({ n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', '\\': '\\', "'": "'", '"': '"', '`': '`', '?': '?' } as Record<string, string>)[e[0]];
      if (known === undefined) fail(i, `"\\${e[0] ?? ''}" is not possible in a text. For a pattern, write two backslashes: "\\\\${e[0] ?? ''}"`);
      add(known.charCodeAt(0), false);
      i += 2;
    }
  }
  const next = (): Token => { const t = peek(); pos = t.end; ahead = null; return t; };
  const is = (v: string): boolean => { const t = peek(); return (t.t === 'op' || t.t === 'id') && t.v === v; };
  const accept = (v: string): boolean => (is(v) ? (next(), true) : false);
  const expect = (v: string, where: string): Token => {
    const t = peek();
    return is(v) ? next() : fail(t.at, `Expected "${v}" ${where}, but found "${t.v.slice(0, 40)}"`);
  };
  const name = (what: string): Token => { const t = next(); return t.t === 'id' ? t : fail(t.at, `Expected ${what}, but found "${t.v.slice(0, 40)}"`); };

  // --- Conditions ------------------------------------------------------------------------------------
  const nested = <T>(run: () => T): T => {
    if (++depth > MAX_DEPTH) fail(pos, 'This condition is nested too deeply');
    try { return run(); } finally { depth--; }
  };
  /** How many conditions are inside each other. A long chain of || counts too, and brackets do not hide it. */
  const heights = new WeakMap<object, number>();
  const heightOf = (v: unknown): number => (Array.isArray(v) ? v.reduce((n: number, x) => Math.max(n, heightOf(x)), 0) : typeof v === 'object' && v !== null ? heights.get(v) || 0 : 0);
  const node = (at: number, e: Record<string, unknown>): Expr => {
    const made = { line: lineAt(at), ...e } as Expr;
    const height = heightOf(Object.values(e)) + 1;
    if (height > MAX_NESTED) fail(at, 'This condition is too long. Put parts of it into functions');
    heights.set(made, height);
    return made;
  };
  const expr = (): Expr => nested(() => {
    const test = binary(0);
    if (!is('?')) return test;
    const at = next().at;
    const yes = expr();
    expect(':', 'after the first value of "? :"');
    return node(at, { t: 'if', test, yes, no: expr() });
  });
  const LEVELS = [['||'], ['&&'], ['==', '!='], ['<', '<=', '>', '>=', 'in', 'is'], ['+', '-'], ['*', '/', '%']];
  const PRECEDENCE: Record<string, number> = { '||': 1, '&&': 2, in: 3, is: 3, '==': 4, '!=': 4, '<': 5, '<=': 5, '>': 5, '>=': 5, '+': 6, '-': 6, '*': 7, '/': 7, '%': 7 };
  function firebaseBinary(least: number): Expr {
    let left = unary();
    for (;;) {
      const op = peek();
      const p = (op.t === 'op' || op.t === 'id') && Object.hasOwn(PRECEDENCE, op.v) ? PRECEDENCE[op.v] : 0;
      if (!p || p < least) return left;
      next();
      if (op.v === 'is') {
        const type = name('a type');
        if (!FIREBASE_TYPES.includes(type.v)) fail(type.at, `"${type.v}" is not a type. Known types: ${FIREBASE_TYPES.join(', ')}`);
        left = node(op.at, { t: 'is', a: left, type: type.v });
      } else left = node(op.at, { t: 'bin', op: op.v, a: left, b: firebaseBinary(p + 1) });
    }
  }
  function binary(level: number): Expr {
    if (firebase) return firebaseBinary(1);
    if (level === LEVELS.length) return unary();
    let left = binary(level + 1);
    while (LEVELS[level].some(is)) {
      const op = next();
      if (op.v === 'is') {
        const type = name('a type');
        if (!TYPES.includes(type.v)) fail(type.at, `"${type.v}" is not a type. Known types: ${TYPES.join(', ')}`);
        left = node(op.at, { t: 'is', a: left, type: type.v });
      } else left = node(op.at, { t: 'bin', op: op.v, a: left, b: binary(level + 1) });
    }
    return left;
  }
  function unary(): Expr {
    const t = peek();
    if (!is('!') && !is('-')) return postfix();
    next();
    return nested(() => node(t.at, { t: 'un', op: t.v, a: unary() }));
  }
  function args(): Expr[] {
    const list: Expr[] = [];
    if (accept(')')) return list;
    do list.push(expr()); while (accept(',') && !(firebase && is(')')));
    expect(')', 'after the values of a function');
    return list;
  }
  const checkCount = (at: number, label: string, [min, max]: [number, number], n: number) => {
    if (n < min || n > max) fail(at, `${label}() takes ${min === max ? min : `${min} to ${max}`} value${max === 1 ? '' : 's'}, not ${n}`);
  };
  function postfix(): Expr {
    let e = primary();
    for (;;) {
      if (is('[')) {
        const at = next().at;
        const index = expr();
        if (firebase && accept(':')) {
          e = node(at, { t: 'slice', of: e, from: index, to: expr() });
          expect(']', 'after the end of a range');
          continue;
        }
        expect(']', 'after an index');
        e = node(at, { t: 'index', of: e, at: index });
      } else if (is('.')) {
        next();
        const n = name('a field or a method after "."');
        if (is('(')) {
          next();
          const list = args();
          const base: Expr = e;
          if (firebase) {
            const full = base.t === 'var' ? `${base.name}.${n.v}` : '';
            const known = FIREBASE_BOTH.includes(full) || Object.values(FIREBASE_GLOBALS).some((g) => g.includes(full));
            const pattern = list[0];
            if (!known && ['matches', 'split', 'replace'].includes(n.v) && pattern?.t === 'lit' && typeof pattern.value === 'string') {
              try { firebasePattern(pattern.value); } catch (err) { fail(n.at, (err as Error).message); }
            }
            e = known ? node(n.at, { t: 'call', name: full, args: list }) : node(n.at, { t: 'method', of: e, name: n.v, args: list });
          } else if (base.t === 'var' && NAMESPACES.includes(base.name)) {
            const full = `${base.name}.${n.v}`;
            if (!GLOBALS[full]) fail(n.at, `${full}() does not exist`);
            checkCount(n.at, full, GLOBALS[full], list.length);
            e = node(n.at, { t: 'call', name: full, args: list });
          } else {
            if (!Object.hasOwn(METHODS, n.v)) fail(n.at, `The method .${n.v}() does not exist`);
            checkCount(n.at, `.${n.v}`, METHODS[n.v], list.length);
            const pattern = list[0];
            if (n.v === 'matches' && pattern?.t === 'lit') {
              try { compilePattern(String(pattern.value)); } catch (err) { fail(n.at, (err as Error).message); }
            }
            e = node(n.at, { t: 'method', of: e, name: n.v, args: list });
          }
        } else e = node(n.at, { t: 'member', of: e, name: n.v });
      } else return e;
    }
  }
  function primary(): Expr {
    const t = peek();
    if (t.t === 'op' && t.v === '/') return path(t.at);
    next();
    if (t.t === 'num') return node(t.at, { t: 'lit', value: Number(t.v), ...(firebase && t.v.includes('.') ? { float: true } : {}) });
    if (t.t === 'bytes') return node(t.at, { t: 'bytes', value: Array.from(t.v, (c) => c.charCodeAt(0)) });
    if (t.t === 'str') return node(t.at, { t: 'lit', value: t.v });
    if (t.t === 'op' && t.v === '(') { const e = expr(); expect(')', 'to close a bracket'); return e; }
    if (t.t === 'op' && t.v === '[') {
      const items: Expr[] = [];
      if (!accept(']')) { do items.push(expr()); while (accept(',') && !(firebase && is(']'))); expect(']', 'to close a list'); }
      return node(t.at, { t: 'list', items });
    }
    if (t.t === 'op' && t.v === '{') {
      const items: Array<[Expr, Expr]> = [];
      if (!accept('}')) {
        do { const k = expr(); expect(':', 'after a name in a map'); items.push([k, expr()]); } while (accept(',') && !(firebase && is('}')));
        expect('}', 'to close a map');
      }
      return node(t.at, { t: 'map', items });
    }
    if (t.t !== 'id') return fail(t.at, `Expected a value, but found "${t.v.slice(0, 40)}"`);
    if (t.v === 'true' || t.v === 'false') return node(t.at, { t: 'lit', value: t.v === 'true' });
    if (t.v === 'null') return node(t.at, { t: 'lit', value: null });
    if (!firebase && Object.hasOwn(NOT_YET, t.v)) fail(t.at, `${NOT_YET[t.v]} here. It works in rules that begin with "service ${FIREBASE_SERVICE[kind]}"`);
    if (!firebase && t.v in NOT_YET) fail(t.at, `"${t.v}" cannot be used as a name here`);
    if (is('(')) { next(); return node(t.at, { t: 'call', name: t.v, args: args() }); }
    return node(t.at, { t: 'var', name: t.v });
  }
  /** /databases/$(database)/documents/users/$(request.auth.uid) */
  function path(at: number): Expr {
    ahead = null;
    pos = at;
    const parts: Array<string | Expr> = [];
    while (source[pos] === '/') {
      pos++;
      if (source.startsWith('$(', pos)) {
        pos += 2;
        parts.push(expr());
        expect(')', 'after $(');
      } else {
        const text = (firebase && /^\{[A-Za-z_]\w*\}/.exec(source.slice(pos, pos + 300))) || /^(\(default\)|[A-Za-z0-9_.~%@+=-]+)/.exec(source.slice(pos, pos + 300));
        if (!text) return fail(pos, 'A part of this path is empty or not valid');
        parts.push(text[0]);
        pos += text[0].length;
      }
      ahead = null;
    }
    return node(at, { t: 'path', parts });
  }

  // --- Blocks ----------------------------------------------------------------------------------------
  function pattern(text: string, at: number, plain = false): PatternPart[] {
    const parts = text.split('/').filter(Boolean);
    return parts.map((p, i): PatternPart => {
      const m = /^\{([A-Za-z_]\w*)(=\*\*)?\}$/.exec(p);
      if (m?.[2] || p === '**') {
        if (firebase && parts.filter((x) => x.endsWith('=**}')).length > 1) fail(at, 'Only one {name=**} is possible in a path');
        if (i < parts.length - 1 && !(firebase && result.version === 2)) fail(at, `{name=**} must be the last part of a path${firebase ? ". To use it elsewhere, begin the file with rules_version = '2';" : ''}`);
        return { t: 'rest', name: m?.[1] || '' };
      }
      if (m) return { t: 'one', name: m[1] };
      if (plain && p === '*') return { t: 'one', name: '' };
      if (/[{}*$]/.test(p)) fail(at, `"${p}" is not a valid part of a path. Use a name, {name} or {name=**}`);
      return { t: 'text', value: p };
    });
  }
  const end = (): void => {
    const t = peek();
    if (accept(';') || t.newLine || t.t === 'end' || is('}') || (firebase && (is('allow') || is('match') || is('function')))) return;
    fail(t.at, `Unexpected "${t.v.slice(0, 40)}" after a condition. Is an operator or a ";" missing?`);
  };
  function fn(scope: Scope): void {
    const line = lineAt(next().at);
    const id = name('the name of the function');
    if (!firebase && (GLOBALS[id.v] || NOT_YET[id.v] || NAMESPACES.includes(id.v))) fail(id.at, `"${id.v}" is a built-in name. Choose another one`);
    if (scope.fns.has(id.v)) fail(id.at, `There are two functions "${id.v}" in this block`);
    expect('(', 'after the name of a function');
    const params: string[] = [];
    if (!accept(')')) { do params.push(name('the name of a value').v); while (accept(',')); expect(')', 'after the values of a function'); }
    expect('{', 'to begin a function');
    const lets: FnDef['lets'] = [];
    while (is('let')) { next(); const n = name('a name after let').v; expect('=', 'after the name'); lets.push({ name: n, value: expr() }); end(); }
    expect('return', 'in a function');
    const body = expr();
    accept(';');
    expect('}', 'to end the function');
    scope.fns.set(id.v, { name: id.v, params, lets, body, line, scope });
  }
  function allow(scope: Scope, colonStyle: boolean): void {
    const start = colonStyle ? peek() : next();
    const ops = new Set<Operation>();
    do {
      const op = name('read, write, get, list, create, update or delete');
      if (!Object.hasOwn(OPS, op.v)) fail(op.at, `"${op.v}" is not an operation. Use read, write, get, list, create, update or delete`);
      OPS[op.v].forEach((o) => ops.add(o));
    } while (accept(','));
    let when: Expr | null = null;
    if (colonStyle || !(is(';') || is('}'))) {
      expect(':', 'after the operations');
      if (!accept('if') && !colonStyle) fail(peek().at, 'Expected "if" after "allow …:"');
      when = expr();
    }
    const stop = pos;
    end();
    const full: PatternPart[] = [];
    for (let s: Scope | null = scope; s; s = s.parent) full.unshift(...s.pattern);
    rules.push({ ops: [...ops], when, scope, pattern: full, line: lineAt(start.at), text: source.slice(start.at, stop).replace(/\s+/g, ' ').trim() });
  }
  /** A mistake in one rule makes that rule allow nothing. The others stay, as they did before. */
  const guarded = (run: () => void): void => {
    const from = pos;
    depth = 0;
    try {
      run();
    } catch (err) {
      if (!(err instanceof SyntaxProblem)) throw err;
      problems.push({ line: err.line, message: err.message });
      ahead = null;
      pos = Math.max(pos, from + 1);
      while (pos < source.length && !';\n}'.includes(source[pos])) pos++;
      if (source[pos] === ';') pos++;
    }
  };
  const allScopes: Scope[] = [];
  let blocks = 0;
  function block(scope: Scope, top: boolean): void {
    if (++blocks > MAX_BLOCKS) fail(pos, `More than ${MAX_BLOCKS - 1} blocks are inside each other`);
    allScopes.push(scope);
    for (;;) {
      const t = peek();
      if (t.t === 'end') { if (!top) fail(t.at, 'A "}" is missing at the end'); return; }
      if (is('}')) { if (top) fail(t.at, 'There is one "}" too many'); next(); blocks--; return; }
      if (accept(';')) continue;
      if (is('function')) guarded(() => fn(scope));
      else if (is('match')) {
        if (firebase && !scope.parent) fail(t.at, '"match" must be inside a "service" block');
        next();
        const m = /^[ \t]*(\S+)/.exec(source.slice(pos, pos + 1000));
        if (!m) fail(pos, 'A path is missing after "match"');
        // "match /a/{b}{" without a space before the bracket is fine too.
        const text = m![1].replace(/\{$/, '');
        const at = pos;
        pos += m![0].length - (m![1].length - text.length);
        ahead = null;
        let parts = pattern(text, at);
        const [a, b, c] = parts;
        const names = { ...(parts.length >= 3 && a.t === 'text' && a.value === 'databases' && c.t === 'text' && c.value === 'documents' ? { db: b } : {}) };
        const inner: Scope = { parent: scope, pattern: [], fns: new Map() };
        if (names.db && !firebase) { databaseNames.add(names.db.t === 'one' ? names.db.name : ''); parts = parts.slice(3); }
        inner.pattern = parts;
        const above: PatternPart[] = [];
        for (let s: Scope | null = scope; s; s = s.parent) above.unshift(...s.pattern);
        if (above.some((p) => p.t === 'rest') && parts.length && !(firebase && result.version === 2)) fail(at, 'Nothing can follow {name=**}');
        expect('{', 'after the path of "match"');
        if (firebase && is('}')) guarded(() => fail(at, 'There is nothing in this "match" block. Add a rule, or remove the block'));
        block(inner, false);
      } else if (is('allow')) {
        if (!scope.parent || scope.service) guarded(() => { next(); fail(t.at, '"allow" must be inside a "match" block'); });
        else guarded(() => allow(scope, false));
      } else if (is('collection')) {
        next();
        const n = next();
        if (n.t !== 'str') fail(n.at, 'Expected the name of a collection in quotes');
        expect('{', 'after the name of the collection');
        const parts = pattern(n.v, n.at, true);
        if (parts.length % 2 === 0) fail(n.at, `"${n.v}" is a document. A collection is for example "posts" or "posts/{postId}/comments"`);
        // Inside another collection it is a subcollection of its documents.
        block({ parent: scope, pattern: [...parts, { t: 'one', name: 'id' }], fns: new Map() }, false);
      } else if (style === 'collection' && t.t === 'id' && Object.hasOwn(OPS, t.v) && scope.pattern.length) guarded(() => allow(scope, true));
      else if (scope.parent === null && (is('service') || is('rules'))) {
        next();
        let service = '';
        while (!is('{') && peek().t !== 'end') service += next().v;
        expect('{', 'after "service"');
        block({ parent: scope, pattern: [], fns: new Map(), ...(firebase ? { service } : {}) }, false);
      } else if (is('rules_version')) {
        next();
        expect('=', 'after rules_version');
        const v = next();
        if (firebase && !['1', '2'].includes(v.v)) fail(v.at, `rules_version ${v.v.slice(0, 20)} does not exist. Write rules_version = '2';`);
        if (v.v === '2') result.version = 2;
        accept(';');
      } else guarded(() => { next(); fail(t.at, `"${t.v.slice(0, 40)}" is not expected here`); });
    }
  }

  const databaseNames = new Set<string>();
  const root: Scope = { parent: null, pattern: [], fns: new Map() };
  try {
    block(root, true);
  } catch (err) {
    if (!(err instanceof SyntaxProblem)) throw err;
    problems.push({ line: err.line, message: err.message });
  }

  // --- Names that do not exist -----------------------------------------------------------------------
  const once = (list: Problem[]) => {
    const known = new Set(list.map((p) => `${p.line} ${p.message}`));
    return (line: number, message: string): void => { const key = `${line} ${message}`; if (!known.has(key)) { known.add(key); list.push({ line, message }); } };
  };
  const report = once(problems);
  const warn = once(warnings);
  const checked = new Set<FnDef>();
  const findFn = (scope: Scope | null, id: string): FnDef | null => (scope ? scope.fns.get(id) || findFn(scope.parent, id) : null);
  const paramsOf = (scope: Scope): string[] => [...databaseNames, ...(scope.parent ? paramsOf(scope.parent) : []), ...scope.pattern.flatMap((p) => (p.t === 'text' ? [] : [p.name]))];
  const check = (e: Expr, scope: Scope, locals: Set<string>, calls: string[]): void => {
    const go = (x: Expr) => check(x, scope, locals, calls);
    if (firebase && e.t === 'var') {
      if (!locals.has(e.name) && e.name !== 'request' && e.name !== 'resource') warn(e.line, `"${e.name}" does not exist here. A condition that needs it never allows anything`);
    } else if (firebase && e.t === 'call') {
      e.args.forEach(go);
      const own = findFn(scope, e.name);
      if (own) {
        if (own.params.length !== e.args.length) warn(e.line, `${e.name}() takes ${own.params.length} values, not ${e.args.length}`);
        if (calls.includes(e.name)) report(e.line, `${e.name}() calls itself. Functions cannot do that`);
        else checkFn(own, calls);
      } else if (!FIREBASE_BOTH.includes(e.name) && !FIREBASE_GLOBALS[kind].includes(e.name)) {
        const other = kind === 'storage' && FIREBASE_GLOBALS.storage.includes(`firestore.${e.name}`) ? `. In storage rules write firestore.${e.name}()` : '';
        warn(e.line, `The function ${e.name}() does not exist here${other}. A condition that needs it never allows anything`);
      }
    } else if (e.t === 'slice') { go(e.of); go(e.from); go(e.to); } else if (e.t === 'var') {
      if (NAMESPACES.includes(e.name)) report(e.line, `"${e.name}" is only used with a function, for example ${Object.keys(GLOBALS).find((g) => g.startsWith(`${e.name}.`))}()`);
      else if (!locals.has(e.name) && !ROOTS.includes(e.name)) report(e.line, `"${e.name}" does not exist here`);
    } else if (e.t === 'member') {
      if (!firebase && e.of.t === 'var' && e.of.name === 'request' && !locals.has('request') && !REQUEST_PARTS.includes(e.name)) {
        report(e.line, e.name === 'query' ? 'request.query is not available yet' : `request.${e.name} does not exist. Known: ${REQUEST_PARTS.join(', ')}`);
      }
      go(e.of);
    } else if (e.t === 'index') { go(e.of); go(e.at); } else if (e.t === 'method') {
      if (firebase && !FIREBASE_METHODS.has(e.name)) warn(e.line, `The method .${e.name}() does not exist in Firebase rules. A condition that needs it never allows anything`);
      go(e.of);
      e.args.forEach(go);
    } else if (e.t === 'un' || e.t === 'is') go(e.a);
    else if (e.t === 'bin') { go(e.a); go(e.b); } else if (e.t === 'if') { go(e.test); go(e.yes); go(e.no); } else if (e.t === 'list') e.items.forEach(go);
    else if (e.t === 'map') e.items.forEach(([k, v]) => { go(k); go(v); });
    else if (e.t === 'path') e.parts.forEach((p) => typeof p !== 'string' && go(p));
    else if (e.t === 'call') {
      e.args.forEach(go);
      const own = findFn(scope, e.name);
      if (own) {
        if (own.params.length !== e.args.length) report(e.line, `${e.name}() takes ${own.params.length} values, not ${e.args.length}`);
        if (calls.includes(e.name)) report(e.line, `${e.name}() calls itself. Functions cannot do that`);
        else checkFn(own, calls);
      } else if (!Object.hasOwn(GLOBALS, e.name)) report(e.line, `The function ${e.name}() does not exist`);
      else {
        if (kind === 'storage' && (e.name === 'get' || e.name === 'exists')) report(e.line, `In storage rules write firestore.${e.name}() to read the database`);
        const [min, max] = GLOBALS[e.name];
        if (e.args.length < min || e.args.length > max) report(e.line, `${e.name}() takes ${min} value${min === 1 ? '' : 's'}, not ${e.args.length}`);
      }
    }
  };
  const checkFn = (f: FnDef, calls: string[]): void => {
    if (checked.has(f)) return;
    if (calls.length >= MAX_BLOCKS) return report(f.line, `More than ${MAX_BLOCKS - 1} functions call each other`);
    const locals = new Set([...paramsOf(f.scope), ...f.params]);
    for (const l of f.lets) { check(l.value, f.scope, locals, [...calls, f.name]); locals.add(l.name); }
    check(f.body, f.scope, locals, [...calls, f.name]);
    checked.add(f);
  };
  const serviceOf = (s: Scope | null): string | undefined => (s ? s.service || serviceOf(s.parent) : undefined);
  // One Firebase file may hold the rules of both services. Only those asked for count here.
  if (firebase) result.rules = rules.filter((r) => serviceOf(r.scope) === FIREBASE_SERVICE[kind]);
  const scopes = new Set<Scope>();
  for (const r of result.rules) for (let s: Scope | null = r.scope; s; s = s.parent) scopes.add(s);
  for (const s of scopes) for (const f of s.fns.values()) checkFn(f, []);
  for (const r of result.rules) if (r.when) check(r.when, r.scope, new Set(paramsOf(r.scope)), []);
  if (firebase) {
    const wanted = FIREBASE_SERVICE[kind];
    if (!problems.length && !allScopes.some((s) => s.service === wanted)) report(1, `This file has no "service ${wanted}" block. ${kind === 'storage' ? 'Storage' : 'Database'} rules need one`);
    warnings.sort((x, y) => x.line - y.line);
  }
  problems.sort((x, y) => x.line - y.line);
  return result;
}
