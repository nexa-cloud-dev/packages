/**
 * How much one question may cost. Rules are written by many people and decided on a server they share, so a rule must
 * never keep it busy or fill its memory. Everything whose cost grows with the data pays here; when nothing is left,
 * the request is refused.
 */
/** Something in a condition did not work, or is not known. That never allows anything. */
export class RuleFailure extends Error {}

/** The question costs too much, or goes too deep. The whole request is refused then, whatever other rules say. */
export class RulesTooCostly extends Error {}

export interface Budget { left: number }
/** For one question. Ordinary rules use a few hundred. */
export const MOST_WORK = 10_000_000;
/** For all questions about one query together. */
export const MOST_QUERY_WORK = 20_000_000;
/** A text or a list that a rule makes. */
export const MOST_LENGTH = 1_000_000;

let current: Budget | null = null;

/** The engine never waits in the middle of a question, so one place is enough for the budget of the question at hand. */
export function withBudget<T>(budget: Budget, run: () => T): T {
  const before = current;
  current = budget;
  try { return run(); } finally { current = before; }
}
export function spend(units: number): void {
  if (current && (current.left -= units) < 0) throw new RulesTooCostly('The rules need too much work');
}
/** Before a text or a list of this length is made. */
export function make(length: number, unit = 1): void {
  if (length > MOST_LENGTH) throw new RuleFailure('This text or list is too long');
  spend(length * unit);
}
/** Texts put together, unless the result is too long. */
export function joined(list: string[], by: string): string {
  make(list.reduce((n, t) => n + t.length + by.length, 0), 1 / 4);
  return list.join(by);
}
/** How deep conditions and functions can be inside each other while they are worked out. */
export const MAX_NESTED = 700;
const UNITS = new Map<unknown, number>([['w', 604_800_000], ['d', 86_400_000], ['h', 3_600_000], ['m', 60_000], ['s', 1000], ['ms', 1], ['ns', 1e-6]]);
/** Milliseconds of a unit in duration.value(). */
export const unitOf = (name: unknown): number | undefined => UNITS.get(name);
