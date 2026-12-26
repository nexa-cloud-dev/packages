/**
 * Regular expressions for security rules. JavaScript's own can take minutes on an unlucky text, and here the
 * pattern comes from one developer while many projects share a server. This one goes through the text once,
 * whatever the pattern is, like RE2. Not supported: look-around, back references and \b.
 */
import { spend } from './work.ts';

export class PatternError extends Error {}

type Test = (code: number) => boolean;
type Node =
  | { t: 'char'; test: Test }
  | { t: 'seq'; list: Node[] }
  | { t: 'alt'; list: Node[] }
  | { t: 'rep'; node: Node; min: number; max: number }
  | { t: 'start' }
  | { t: 'end' };
type Step = { op: 'char'; test: Test } | { op: 'split'; a: number; b: number } | { op: 'jump'; to: number } | { op: 'start' | 'end' | 'done' };

const MAX_STEPS = 5000;
const between = (a: string, b: string): Test => (c) => c >= a.charCodeAt(0) && c <= b.charCodeAt(0);
const digit = between('0', '9');
const word: Test = (c) => digit(c) || between('a', 'z')(c) || between('A', 'Z')(c) || c === 95;
const space: Test = (c) => c === 32 || (c >= 9 && c <= 13);
const not = (t: Test): Test => (c) => !t(c);
const CLASSES: Record<string, Test> = { d: digit, w: word, s: space, D: not(digit), W: not(word), S: not(space) };
const CONTROL: Record<string, number> = { n: 10, t: 9, r: 13, f: 12, v: 11 };

function parse(source: string): Node {
  let i = 0;
  let ignoreCase = false;
  const fail = (msg: string): never => { throw new PatternError(`${msg} in the pattern "${source}"`); };
  if (source.startsWith('(?i)')) { ignoreCase = true; i = 4; }
  const literal = (code: number): Test => {
    const c = String.fromCharCode(code);
    const lower = c.toLowerCase().charCodeAt(0);
    const upper = c.toUpperCase().charCodeAt(0);
    return ignoreCase && lower !== upper ? (x) => x === lower || x === upper : (x) => x === code;
  };
  /** After a backslash: a class such as \d, or one character. */
  const escape = (): { test: Test; code?: number } => {
    const c = source[i++];
    if (c === undefined) fail('A backslash at the end');
    if (CLASSES[c]) return { test: CLASSES[c] };
    if (CONTROL[c]) return { test: literal(CONTROL[c]), code: CONTROL[c] };
    if (/[A-Za-z0-9]/.test(c)) fail(`\\${c} is not supported`);
    return { test: literal(c.charCodeAt(0)), code: c.charCodeAt(0) };
  };
  const set = (): Test => {
    const negative = source[i] === '^';
    if (negative) i++;
    const tests: Test[] = [];
    for (let first = true; ; first = false) {
      if (i >= source.length) fail('[ without ]');
      if (source[i] === ']' && !first) { i++; break; }
      if (source.startsWith('[:', i)) fail('[:name:] is not supported');
      let from: { test: Test; code?: number };
      if (source[i] === '\\') { i++; from = escape(); } else { const code = source.charCodeAt(i++); from = { test: literal(code), code }; }
      if (source[i] === '-' && source[i + 1] !== ']' && i + 1 < source.length && from.code !== undefined) {
        i++;
        let to: number;
        if (source[i] === '\\') { i++; to = escape().code ?? fail('A range must end with one character'); } else to = source.charCodeAt(i++);
        const lo = from.code;
        if (to < lo) fail('A range is the wrong way round');
        tests.push((c) => {
          if (c >= lo && c <= to) return true;
          if (!ignoreCase) return false;
          const s = String.fromCharCode(c);
          const l = s.toLowerCase().charCodeAt(0);
          const u = s.toUpperCase().charCodeAt(0);
          return (l >= lo && l <= to) || (u >= lo && u <= to);
        });
      } else tests.push(from.test);
    }
    const cost = tests.length >> 3;
    return cost ? (c) => { spend(cost); return tests.some((t) => t(c)) !== negative; } : (c) => tests.some((t) => t(c)) !== negative;
  };
  const atom = (depth: number): Node => {
    const c = source[i++];
    if (c === '(') {
      if (source[i] === '?') {
        if (source[i + 1] !== ':') fail('(? is not supported, except (?:');
        i += 2;
      }
      const inner = alt(depth + 1);
      if (source[i++] !== ')') fail('( without )');
      return inner;
    }
    if (c === '[') return { t: 'char', test: set() };
    if (c === '.') return { t: 'char', test: (x) => x !== 10 };
    if (c === '^') return { t: 'start' };
    if (c === '$') return { t: 'end' };
    if (c === '\\') return { t: 'char', test: escape().test };
    if (c === '*' || c === '+' || c === '?') return fail(`Nothing to repeat before ${c}`);
    return { t: 'char', test: literal(c.charCodeAt(0)) };
  };
  const repeated = (depth: number): Node => {
    let node = atom(depth);
    for (let count = 0; ; count++) {
      let min: number;
      let max: number;
      const braces = /^\{(\d{1,4})(,(\d{0,4}))?\}/.exec(source.slice(i, i + 12));
      if (source[i] === '*') [min, max] = [0, Infinity];
      else if (source[i] === '+') [min, max] = [1, Infinity];
      else if (source[i] === '?') [min, max] = [0, 1];
      else if (braces) {
        min = Number(braces[1]);
        max = braces[2] === undefined ? min : braces[3] ? Number(braces[3]) : Infinity;
        if (max < min || min > 1000 || (max !== Infinity && max > 1000)) fail('Wrong numbers of repetitions');
      } else return node;
      if (count) fail('Two repetitions in a row');
      i += braces && source[i] === '{' ? braces[0].length : 1;
      if (source[i] === '?') i++; // "As few as possible" makes no difference to whether the whole text matches.
      node = { t: 'rep', node, min, max };
    }
  };
  function alt(depth: number): Node {
    if (depth > 50) fail('Too many brackets');
    const list: Node[] = [];
    let seq: Node[] = [];
    while (i < source.length && source[i] !== ')') {
      if (source[i] === '|') { i++; list.push({ t: 'seq', list: seq }); seq = []; } else seq.push(repeated(depth));
    }
    list.push({ t: 'seq', list: seq });
    return list.length === 1 ? list[0] : { t: 'alt', list };
  }
  const tree = alt(0);
  if (i < source.length) fail(') without (');
  return tree;
}

function compile(tree: Node, source: string): Step[] {
  const steps: Step[] = [];
  const add = (s: Step): number => {
    if (steps.length >= MAX_STEPS) throw new PatternError(`The pattern "${source.slice(0, 60)}" is too big`);
    return steps.push(s) - 1;
  };
  let emitted = 0;
  const emit = (n: Node): void => {
    // Counted too when it adds no step: (?:){1000} inside itself a few times would never end.
    if (++emitted > MAX_STEPS * 4) throw new PatternError(`The pattern "${source.slice(0, 60)}" is too big`);
    if (n.t === 'char') add({ op: 'char', test: n.test });
    else if (n.t === 'start' || n.t === 'end') add({ op: n.t });
    else if (n.t === 'seq') n.list.forEach(emit);
    else if (n.t === 'alt') {
      const jumps: number[] = [];
      n.list.forEach((branch, k) => {
        if (k === n.list.length - 1) return emit(branch);
        const split = add({ op: 'split', a: steps.length + 1, b: 0 });
        emit(branch);
        jumps.push(add({ op: 'jump', to: 0 }));
        (steps[split] as { b: number }).b = steps.length;
      });
      for (const j of jumps) (steps[j] as { to: number }).to = steps.length;
    } else {
      for (let k = 0; k < n.min; k++) emit(n.node);
      if (n.max === Infinity) {
        const split = add({ op: 'split', a: steps.length + 1, b: 0 });
        emit(n.node);
        add({ op: 'jump', to: split });
        (steps[split] as { b: number }).b = steps.length;
      } else {
        const splits: number[] = [];
        for (let k = n.min; k < n.max; k++) { splits.push(add({ op: 'split', a: steps.length + 1, b: 0 })); emit(n.node); }
        for (const s of splits) (steps[s] as { b: number }).b = steps.length;
      }
    }
  };
  emit(tree);
  add({ op: 'done' });
  return steps;
}

const cache = new Map<string, Step[]>();

export function compilePattern(source: string): Step[] {
  let steps = cache.get(source);
  if (!steps) {
    if (source.length > 1000) throw new PatternError('A pattern can have 1,000 characters');
    steps = compile(parse(source), source);
    if (cache.size >= 500) cache.clear();
    cache.set(source, steps);
  }
  return steps;
}

/** True when the pattern describes the whole text, as `matches` does in Firestore rules. */
export function matchesWhole(source: string, text: string): boolean {
  const steps = compilePattern(source);
  if (text.length * steps.length > 5_000_000) throw new PatternError('The text is too long for this pattern');
  let now: number[] = [];
  let seen = new Int32Array(steps.length).fill(-1);
  const enter = (list: number[], first: number, at: number): void => {
    const todo = [first];
    while (todo.length) {
      const pc = todo.pop()!;
      if (seen[pc] === at) continue;
      seen[pc] = at;
      spend(1);
      const s = steps[pc];
      if (s.op === 'jump') todo.push(s.to);
      else if (s.op === 'split') todo.push(s.b, s.a);
      else if (s.op === 'start') { if (at === 0) todo.push(pc + 1); } else if (s.op === 'end') { if (at === text.length) todo.push(pc + 1); } else list.push(pc);
    }
  };
  enter(now, 0, 0);
  for (let i = 0; i < text.length && now.length; i++) {
    const next: number[] = [];
    const code = text.charCodeAt(i);
    for (const pc of now) { const s = steps[pc]; if (s.op === 'char' && s.test(code)) enter(next, pc + 1, i + 1); }
    now = next;
  }
  return now.some((pc) => steps[pc].op === 'done');
}
