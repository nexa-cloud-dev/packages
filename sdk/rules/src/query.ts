import type { RulesRequest } from './evaluate.ts';
import { notInFirebaseResult, queryCases, type QueryCondition } from './queryProof.ts';
import { MOST_QUERY_WORK } from './work.ts';

type Data = Record<string, unknown>;
export interface AskedQuery { where?: QueryCondition[]; limit?: unknown; offset?: unknown; orderBy?: Array<{ field: string; direction?: string }> }
/** One question to the rules. Who asks, the rules and get() are added by the server. */
export type QueryQuestion = Pick<RulesRequest, 'operation' | 'path' | 'wholeCollection' | 'found' | 'query' | 'resourceData' | 'budget'>;

/** request.query in rules. A limit the app did not ask for is null, as in Firebase. */
export function rulesQuery(q: AskedQuery): NonNullable<RulesRequest['query']> {
  return {
    limit: typeof q.limit === 'number' ? Math.floor(q.limit) : null,
    offset: typeof q.offset === 'number' ? Math.floor(q.offset) : 0,
    orderBy: Object.fromEntries((Array.isArray(q.orderBy) ? q.orderBy : []).map((o) => [String(o.field), String(o.direction).toLowerCase().startsWith('desc') ? 'DESC' as const : 'ASC' as const])),
  };
}

/**
 * Rules are not filters: a query is allowed as a whole or refused as a whole, by what the query itself asks for.
 * all: the rules allow every document of the collection. proven: every document this query can find. null: refused.
 * A generator, so that a server can answer at once or read documents in between: see answer() and answerLater().
 */
export function* queryAccess(collection: string, asked: AskedQuery = {}): Generator<QueryQuestion, 'all' | 'proven' | null, boolean> {
  const ask = { operation: 'list' as const, path: `${collection}/_doc`, wholeCollection: true, query: rulesQuery(asked), budget: { left: MOST_QUERY_WORK } };
  if (yield ask) return 'all';
  const cases = queryCases(asked.where);
  if (!cases) return null;
  for (const found of cases) if (!(yield { ...ask, found })) return null;
  return 'proven';
}

/** Looks at each document a proven query found once more. null when the rules deny one of them: then nothing is given. */
export function* provenDocuments<T extends { id: string }>(collection: string, docs: T[], dataOf: (doc: T) => Data, asked: AskedQuery): Generator<QueryQuestion, T[] | null, boolean> {
  const budget = { left: MOST_QUERY_WORK };
  const query = rulesQuery(asked);
  const out: T[] = [];
  for (const d of docs) {
    const resourceData = dataOf(d);
    if (yield { operation: 'list', path: `${collection}/${d.id}`, resourceData, query, budget }) out.push(d);
    else if (!notInFirebaseResult(resourceData, asked.where)) return null;
  }
  return out;
}

export function answer<R>(questions: Generator<QueryQuestion, R, boolean>, allowed: (q: QueryQuestion) => boolean): R {
  let step = questions.next();
  while (!step.done) step = questions.next(allowed(step.value));
  return step.value;
}
export async function answerLater<R>(questions: Generator<QueryQuestion, R, boolean>, allowed: (q: QueryQuestion) => Promise<boolean>): Promise<R> {
  let step = questions.next();
  while (!step.done) step = questions.next(await allowed(step.value));
  return step.value;
}
