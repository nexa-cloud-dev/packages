/**
 * Regular expressions as Firebase rules know them (RE2): matches(), split() and replace(). The text is read
 * once from left to right for every search, whatever the pattern is, so no pattern can keep a server busy.
 */
import { PatternError } from './regex.ts';
import { MOST_LENGTH, spend } from './work.ts';

type Test = (code: number) => boolean;
type Node =
  | { t: 'char'; test: Test }
  | { t: 'seq'; list: Node[] }
  | { t: 'alt'; list: Node[] }
  | { t: 'rep'; node: Node; min: number; max: number; lazy: boolean }
  | { t: 'group'; node: Node; index: number }
  | { t: 'at'; what: 'start' | 'end' | 'lineStart' | 'lineEnd' | 'word' | 'notWord' };
type Step = { op: 'char'; test: Test } | { op: 'split'; a: number; b: number } | { op: 'jump'; to: number } | { op: 'save'; slot: number } | { op: 'at'; what: (Node & { t: 'at' })['what'] } | { op: 'done' };
interface Program { steps: Step[]; groups: number }

const MAX_STEPS = 5000;
const MAX_WORK = 5_000_000;
const between = (a: number, b: number): Test => (c) => c >= a && c <= b;
const any = (...list: Test[]): Test => (c) => list.some((t) => t(c));
const not = (t: Test): Test => (c) => !t(c);
const one = (chars: string): Test => (c) => chars.includes(String.fromCodePoint(c));
const digit = between(48, 57);
const upper = between(65, 90);
const lower = between(97, 122);
const word = any(digit, upper, lower, one('_'));
const space = one(' \t\n\r\f');
const CLASSES: Record<string, Test> = { d: digit, w: word, s: space, D: not(digit), W: not(word), S: not(space) };
const NAMED: Record<string, Test> = {
  alnum: any(digit, upper, lower), alpha: any(upper, lower), ascii: between(0, 127), blank: one(' \t'), cntrl: any(between(0, 31), between(127, 127)), digit, graph: between(33, 126), lower,
  print: between(32, 126), punct: any(between(33, 47), between(58, 64), between(91, 96), between(123, 126)), space: any(space, one('\v')), upper, word, xdigit: any(digit, between(65, 70), between(97, 102)),
};
const CONTROL: Record<string, number> = { n: 10, t: 9, r: 13, f: 12, v: 11, a: 7 };

function parse(source: string): { tree: Node; groups: number } {
  const src = [...source];
  let i = 0;
  let groups = 0;
  let flags = { i: false, m: false, s: false, U: false };
  const fail = (msg: string): never => { throw new PatternError(`${msg} in the pattern "${source.slice(0, 200)}"`); };
  const starts = (s: string): boolean => src.slice(i, i + s.length).join('') === s;
  const folded = (t: Test): Test => {
    if (!flags.i) return t;
    return (c) => {
      if (t(c)) return true;
      const s = String.fromCodePoint(c);
      return [s.toLowerCase(), s.toUpperCase()].some((x) => [...x].length === 1 && t(x.codePointAt(0)!));
    };
  };
  const literal = (code: number): Test => folded((c) => c === code);
  const property = (negative: boolean): Test => {
    let name = src[i++] || fail('\\p without a name');
    if (name === '{') {
      const end = src.indexOf('}', i);
      if (end < 0) fail('\\p{ without }');
      name = src.slice(i, end).join('');
      i = end + 1;
    }
    if (name.startsWith('^')) { negative = !negative; name = name.slice(1); }
    if (!/^[A-Za-z_]{1,40}$/.test(name)) fail(`\\p{${name}} is not known`);
    for (const p of [name, `Script=${name}`]) {
      let re: RegExp;
      try { re = new RegExp(`^\\p{${p}}$`, 'u'); } catch { continue; }
      return folded((c) => re.test(String.fromCodePoint(c)) !== negative);
    }
    return fail(`\\p{${name}} is not known`);
  };
  /** After a backslash: a class such as \d, or one character. */
  const escape = (): { test: Test; code?: number } => {
    const c = src[i++];
    if (c === undefined) fail('A backslash at the end');
    if (CLASSES[c]) return { test: CLASSES[c] };
    if (c === 'p' || c === 'P') return { test: property(c === 'P') };
    let code = CONTROL[c];
    if (c === 'x') {
      const hex = /^(?:([0-9A-Fa-f]{2})|\{([0-9A-Fa-f]{1,6})\})/.exec(src.slice(i, i + 8).join('')) || fail('\\x needs two hexadecimal digits');
      i += hex[0].length;
      code = parseInt(hex[1] || hex[2], 16);
      if (code > 0x10ffff) fail('\\x is too big');
    } else if (/[0-7]/.test(c) && (c === '0' || /[0-7]/.test(src[i] || ''))) {
      let oct = c;
      while (oct.length < 3 && /[0-7]/.test(src[i] || '')) oct += src[i++];
      code = parseInt(oct, 8);
    } else if (code === undefined) {
      if (/[A-Za-z0-9]/.test(c)) fail(`\\${c} is not supported`);
      code = c.codePointAt(0)!;
    }
    return { test: literal(code), code };
  };
  const set = (): Test => {
    const negative = src[i] === '^';
    if (negative) i++;
    const tests: Test[] = [];
    for (let first = true; ; first = false) {
      if (i >= src.length) fail('[ without ]');
      if (src[i] === ']' && !first) { i++; break; }
      const named = /^\[:(\^?)([a-z]+):\]/.exec(src.slice(i, i + 14).join(''));
      if (named) {
        const t = NAMED[named[2]] || fail(`[:${named[2]}:] is not known`);
        tests.push(folded(named[1] ? not(t) : t));
        i += named[0].length;
        continue;
      }
      let from: { test: Test; code?: number };
      if (src[i] === '\\') { i++; from = escape(); } else { const code = src[i++].codePointAt(0)!; from = { test: literal(code), code }; }
      if (src[i] === '-' && src[i + 1] !== ']' && i + 1 < src.length && from.code !== undefined) {
        i++;
        let to: number;
        if (src[i] === '\\') { i++; to = escape().code ?? fail('A range must end with one character'); } else to = src[i++].codePointAt(0)!;
        if (to < from.code) fail('A range is the wrong way round');
        tests.push(folded(between(from.code, to)));
      } else tests.push(from.test);
    }
    const cost = tests.length >> 3;
    return cost ? (c) => { spend(cost); return tests.some((t) => t(c)) !== negative; } : (c) => tests.some((t) => t(c)) !== negative;
  };
  const atom = (depth: number): Node | null => {
    const c = src[i++];
    if (c === '(') {
      const before = { ...flags };
      let index = 0;
      if (src[i] === '?') {
        const name = /^\?P?<([A-Za-z_]\w*)>/.exec(src.slice(i, i + 60).join(''));
        const set_ = /^\?([imsU]*)(?:-([imsU]+))?([:)])/.exec(src.slice(i, i + 16).join(''));
        if (name) { i += name[0].length; index = ++groups; } else if (set_) {
          i += set_[0].length;
          for (const f of set_[1]) flags[f as 'i'] = true;
          for (const f of set_[2] || '') flags[f as 'i'] = false;
          if (set_[3] === ')') return null; // Until the end of this group.
        } else fail('Looking ahead or behind is not possible');
      } else index = ++groups;
      const inner = alt(depth + 1);
      if (src[i++] !== ')') fail('( without )');
      flags = before;
      return index ? { t: 'group', node: inner, index } : inner;
    }
    if (c === '[') return { t: 'char', test: set() };
    if (c === '.') return { t: 'char', test: flags.s ? () => true : (x) => x !== 10 };
    if (c === '^') return { t: 'at', what: flags.m ? 'lineStart' : 'start' };
    if (c === '$') return { t: 'at', what: flags.m ? 'lineEnd' : 'end' };
    if (c === '\\') {
      const n = src[i];
      const at = ({ b: 'word', B: 'notWord', A: 'start', z: 'end' } as const)[n as 'b'];
      if (at) { i++; return { t: 'at', what: at }; }
      if (n === 'Q') {
        i++;
        const list: Node[] = [];
        while (i < src.length && !starts('\\E')) list.push({ t: 'char', test: literal(src[i++].codePointAt(0)!) });
        i += 2;
        return { t: 'seq', list };
      }
      return { t: 'char', test: escape().test };
    }
    if (c === '*' || c === '+' || c === '?') return fail(`Nothing to repeat before ${c}`);
    return { t: 'char', test: literal(c.codePointAt(0)!) };
  };
  const repeated = (depth: number): Node | null => {
    let node = atom(depth);
    for (let count = 0; ; count++) {
      let min: number;
      let max: number;
      const braces = /^\{(\d{1,5})(,(\d{0,5}))?\}/.exec(src.slice(i, i + 14).join(''));
      if (src[i] === '*') [min, max] = [0, Infinity];
      else if (src[i] === '+') [min, max] = [1, Infinity];
      else if (src[i] === '?') [min, max] = [0, 1];
      else if (braces) {
        min = Number(braces[1]);
        max = braces[2] === undefined ? min : braces[3] ? Number(braces[3]) : Infinity;
        if (max < min || min > 1000 || (max !== Infinity && max > 1000)) fail('Wrong numbers of repetitions');
      } else return node;
      if (count) fail('Two repetitions in a row');
      if (!node) return fail('Nothing to repeat');
      i += braces ? braces[0].length : 1;
      const lazy = src[i] === '?';
      if (lazy) i++;
      node = { t: 'rep', node, min, max, lazy: lazy !== flags.U };
    }
  };
  function alt(depth: number): Node {
    if (depth > 50) fail('Too many brackets');
    const list: Node[] = [];
    let seq: Node[] = [];
    while (i < src.length && src[i] !== ')') {
      if (src[i] === '|') { i++; list.push({ t: 'seq', list: seq }); seq = []; } else { const n = repeated(depth); if (n) seq.push(n); }
    }
    list.push({ t: 'seq', list: seq });
    return list.length === 1 ? list[0] : { t: 'alt', list };
  }
  const tree = alt(0);
  if (i < src.length) fail(') without (');
  return { tree, groups };
}

function compile(source: string): Program {
  const { tree, groups } = parse(source);
  const steps: Step[] = [];
  const add = (s: Step): number => {
    if (steps.length >= MAX_STEPS) throw new PatternError(`The pattern "${source.slice(0, 60)}" is too big`);
    return steps.push(s) - 1;
  };
  /** `a` is tried first. */
  const split = (lazy: boolean): { skipTo(to: number): void } => {
    const at = add({ op: 'split', a: 0, b: 0 });
    const s = steps[at] as { a: number; b: number };
    s.a = s.b = at + 1;
    return { skipTo: (to) => { if (lazy) s.a = to; else s.b = to; } };
  };
  let emitted = 0;
  const emit = (n: Node): void => {
    // Counted too when it adds no step: (?:){1000} inside itself a few times would never end.
    if (++emitted > MAX_STEPS * 4) throw new PatternError(`The pattern "${source.slice(0, 60)}" is too big`);
    if (n.t === 'char') add({ op: 'char', test: n.test });
    else if (n.t === 'at') add({ op: 'at', what: n.what });
    else if (n.t === 'seq') n.list.forEach(emit);
    else if (n.t === 'group') { add({ op: 'save', slot: n.index * 2 }); emit(n.node); add({ op: 'save', slot: n.index * 2 + 1 }); } else if (n.t === 'alt') {
      const jumps: number[] = [];
      n.list.forEach((branch, k) => {
        if (k === n.list.length - 1) return emit(branch);
        const s = split(false);
        emit(branch);
        jumps.push(add({ op: 'jump', to: 0 }));
        s.skipTo(steps.length);
      });
      for (const j of jumps) (steps[j] as { to: number }).to = steps.length;
    } else {
      for (let k = 0; k < n.min; k++) emit(n.node);
      if (n.max === Infinity) {
        const at = steps.length;
        const s = split(n.lazy);
        emit(n.node);
        add({ op: 'jump', to: at });
        s.skipTo(steps.length);
      } else {
        const list: Array<{ skipTo(to: number): void }> = [];
        for (let k = n.min; k < n.max; k++) { list.push(split(n.lazy)); emit(n.node); }
        for (const s of list) s.skipTo(steps.length);
      }
    }
  };
  emit(tree);
  add({ op: 'done' });
  return { steps, groups };
}

const cache = new Map<string, Program>();
export function firebasePattern(source: string): Program {
  let p = cache.get(source);
  if (!p) {
    if (source.length > 1000) throw new PatternError('A pattern can have 1,000 characters');
    p = compile(source);
    if (cache.size >= 500) cache.clear();
    cache.set(source, p);
  }
  return p;
}

type Slots = number[];
/** Shared by all searches in one text, so that split() and replace() are limited as a whole. */
interface Work { left: number }

/** The first match from `from` on, or with `whole` only one that takes the whole text. Positions count characters. */
function find({ steps, groups }: Program, text: number[], from: number, whole: boolean, work: Work): Slots | null {
  let now: Array<{ pc: number; slots: Slots }> = [];
  const seen = new Int32Array(steps.length).fill(-1);
  const isWord = (k: number): boolean => k >= 0 && k < text.length && word(text[k]);
  const holds = (what: (Step & { op: 'at' })['what'], at: number): boolean => {
    if (what === 'start') return at === 0;
    if (what === 'end') return at === text.length;
    if (what === 'lineStart') return at === 0 || text[at - 1] === 10;
    if (what === 'lineEnd') return at === text.length || text[at] === 10;
    return (isWord(at - 1) !== isWord(at)) === (what === 'word');
  };
  const enter = (list: Array<{ pc: number; slots: Slots }>, first: number, at: number, start: Slots): void => {
    const todo = [{ pc: first, slots: start }];
    while (todo.length) {
      const { pc, slots } = todo.pop()!;
      if (seen[pc] === at) continue;
      seen[pc] = at;
      if (--work.left < 0) throw new PatternError('The text is too long for this pattern');
      spend(1);
      const s = steps[pc];
      if (s.op === 'jump') todo.push({ pc: s.to, slots });
      else if (s.op === 'split') todo.push({ pc: s.b, slots }, { pc: s.a, slots });
      else if (s.op === 'save') { const copy = slots.slice(); copy[s.slot] = at; todo.push({ pc: pc + 1, slots: copy }); } else if (s.op === 'at') { if (holds(s.what, at)) todo.push({ pc: pc + 1, slots }); } else list.push({ pc, slots });
    }
  };
  let best: Slots | null = null;
  for (let at = from; at <= text.length; at++) {
    // A new start has the lowest priority: the match that begins first wins.
    if (!best && (!whole || at === from)) { const slots: Slots = new Array((groups + 1) * 2).fill(-1); slots[0] = at; enter(now, 0, at, slots); }
    if (!now.length) { if (best || whole) break; continue; }
    const next: typeof now = [];
    for (const { pc, slots } of now) {
      const s = steps[pc];
      if (s.op === 'done') {
        if (whole && at !== text.length) continue;
        best = slots.slice();
        best[1] = at;
        break; // Everything after this has a lower priority.
      }
      if (s.op === 'char' && at < text.length && s.test(text[at])) enter(next, pc + 1, at + 1, slots);
    }
    now = next;
  }
  return best;
}

const codes = (text: string): number[] => Array.from(text, (c) => c.codePointAt(0)!);
const words = (list: number[]): string => { let out = ''; for (const c of list) out += String.fromCodePoint(c); return out; };

export function firebaseMatches(pattern: string, text: string): boolean {
  return find(firebasePattern(pattern), codes(text), 0, true, { left: MAX_WORK }) !== null;
}

function* all(pattern: string, text: number[]): Generator<Slots> {
  const p = firebasePattern(pattern);
  const work = { left: MAX_WORK };
  for (let from = 0; from <= text.length; ) {
    const m = find(p, text, from, false, work);
    if (!m) return;
    yield m;
    from = m[1] > m[0] ? m[1] : m[1] + 1;
  }
}

/** Empty parts at the end are left out, but one part always stays. */
export function firebaseSplit(pattern: string, value: string): string[] {
  const text = codes(value);
  const out: string[] = [];
  let from = 0;
  let found = false;
  for (const m of all(pattern, text)) { found = true; out.push(words(text.slice(from, m[0]))); from = m[1]; }
  if (!found) return [value];
  out.push(words(text.slice(from)));
  while (out.length > 1 && out[out.length - 1] === '') out.pop();
  return out;
}

/** In `by`, $1 is what the first bracket found, and \$ is a dollar sign. */
export function firebaseReplace(pattern: string, value: string, by: string): string {
  const text = codes(value);
  const { groups } = firebasePattern(pattern);
  const parts: Array<string | number> = [];
  for (let i = 0; i < by.length; i++) {
    if (by[i] === '\\') {
      if (++i >= by.length) throw new PatternError('A backslash at the end of the new text');
      parts.push(by[i]);
    } else if (by[i] === '$') {
      if (!/\d/.test(by[i + 1] || '')) throw new PatternError('Write \\\\$ for a dollar sign, or $1 for the first bracket of the pattern');
      let n = Number(by[++i]);
      while (/\d/.test(by[i + 1] || '') && n * 10 + Number(by[i + 1]) <= groups) n = n * 10 + Number(by[++i]);
      if (n > groups) throw new PatternError(`The pattern has no bracket number ${n}`);
      parts.push(n);
    } else parts.push(by[i]);
  }
  let out = '';
  let from = 0;
  for (const m of all(pattern, text)) {
    out += words(text.slice(from, m[0]));
    for (const p of parts) {
      const add = typeof p === 'string' ? p : m[p * 2] < 0 ? '' : words(text.slice(m[p * 2], m[p * 2 + 1]));
      spend(1 + add.length / 4);
      if (out.length + add.length > MOST_LENGTH) throw new PatternError('The new text is too long');
      out += add;
    }
    from = m[1];
  }
  return out + words(text.slice(from));
}
