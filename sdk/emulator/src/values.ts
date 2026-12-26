// Documents and queries: the values, their order, and what a query finds.
import { Problem } from './problem.ts';

export type Data = Record<string, unknown>;
export interface Doc { id: string; data: Data; created: string; updated: string }
export interface Condition { field: string; op: string; value: unknown }
export interface Order { field: string; direction: 'asc' | 'desc' }
export interface Query { collection: string; where: Condition[]; orderBy: Order[]; limit: number; offset: number; select: string[] | null; start: { id: string; values: unknown[]; including: boolean } | null }

const isMap = (v: unknown): v is Data => typeof v === 'object' && v !== null && !Array.isArray(v);

/** posts, or posts/p1/comments for a subcollection. */
export function collectionName(given: unknown): string {
  const name = String(given || '').trim();
  const parts = name.split('/');
  const deep = parts.length > 1;
  if (name.length > 512 || parts.length > 11 || parts.length % 2 === 0 || !parts.every((p) => /^[\w.-]{1,128}$/.test(p) && !(deep && (p === '.' || p === '..')))) {
    throw new Problem(400, `INVALID_COLLECTION: "${String(given)}"`);
  }
  // Names the online server keeps for itself.
  if (parts.some((p, i) => i % 2 === 0 && /^(__|nexaid_|auth_|platform_|system_)|^(function_secrets|service_accounts)$/i.test(p))) {
    throw new Problem(400, `RESERVED_COLLECTION_ACCESS_DENIED: "${name}" cannot be accessed through NexaDB APIs`);
  }
  return name;
}
export function documentId(given: unknown): string {
  const id = String(given || '').trim();
  if (!/^[\w.-]{1,128}$/.test(id)) throw new Problem(400, 'INVALID_DOCUMENT_ID');
  return id;
}
export function smallEnough(data: Data): void {
  const bytes = Buffer.byteLength(JSON.stringify(data));
  if (bytes > 524_288) throw new Problem(400, `DOCUMENT_TOO_LARGE: ${bytes} bytes exceeds 524288 byte limit`);
}

const typeName = (v: unknown): string =>
  v === null || v === undefined ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'object' ? 'map'
    : typeof v === 'string' ? (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(v) ? 'timestamp' : 'string') : typeof v;
/** A document as the API sends it. */
export function answerOf(project: string, collection: string, d: Doc, withData = true): Data {
  return {
    name: `projects/${project}/databases/(default)/documents/${collection}/${d.id}`, id: d.id,
    fields: Object.fromEntries(Object.entries(d.data).map(([k, value]) => [k, { type: typeName(value), value }])),
    ...(withData ? { data: d.data } : {}), createTime: d.created, updateTime: d.updated,
  };
}

/** The same text for equal values, whatever the order of the keys in a map. */
function keyOf(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(keyOf).join()}]`;
  return isMap(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${keyOf(v[k])}`).join()}}` : JSON.stringify(v ?? null);
}

/** What a document holds after a write, with increment(), serverTimestamp(), arrayUnion() and arrayRemove() worked out. */
export function written(before: Data | undefined, sent: Data, merge: boolean, now: string): Data {
  const next: Data = merge ? { ...before } : {};
  for (const [k, v] of Object.entries(sent)) {
    const change = isMap(v) && typeof v.__nexaidTransform === 'string' ? v : null;
    if (!change) { next[k] = v; continue; }
    const old = before && Object.hasOwn(before, k) ? before[k] : undefined;
    const list: unknown[] = Array.isArray(old) ? old : [];
    const items: unknown[] = Array.isArray(change.value) ? change.value : [change.value];
    if (change.__nexaidTransform === 'serverTimestamp') next[k] = now;
    if (change.__nexaidTransform === 'increment') next[k] = (typeof old === 'number' ? old : 0) + (Number(change.value ?? 0) || 0);
    if (change.__nexaidTransform === 'arrayRemove') next[k] = list.filter((x) => !items.some((i) => JSON.stringify(i) === JSON.stringify(x)));
    if (change.__nexaidTransform === 'arrayUnion') {
      const all = [...list];
      for (const i of items) if (!all.some((x) => JSON.stringify(x) === JSON.stringify(i))) all.push(i);
      next[k] = all;
    }
  }
  return next;
}

const TIMES: Record<string, 'created' | 'updated'> = { createdAt: 'created', createTime: 'created', updatedAt: 'updated', updateTime: 'updated' };
/** undefined: the document does not have the field. */
export function fieldOf(d: Doc, path: string): unknown {
  if (path === 'id' || path === '__name__') return d.id;
  if (Object.hasOwn(TIMES, path)) return d[TIMES[path]];
  let at: unknown = d.data;
  for (const k of path.split('.')) {
    if (!isMap(at) || !Object.hasOwn(at, k)) return undefined;
    at = at[k];
  }
  return at;
}

const ORDER = ['boolean', 'number', 'string', 'array', 'map'];
const placeOf = (v: unknown): number => (v === null || v === undefined ? -1 : ORDER.indexOf(Array.isArray(v) ? 'array' : typeof v === 'object' ? 'map' : typeof v));
const texts = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
const sameType = (a: unknown, b: unknown): number => (typeof a === 'string' ? texts(a, b as string) : typeof a === 'object' ? 0 : Number(a) - Number(b));
/** Missing and null come last, up and down. Then by type, then by value. */
function compare(a: unknown, b: unknown, direction: Order['direction']): number {
  const [x, y] = [placeOf(a), placeOf(b)];
  if (x < 0 || y < 0) return x === y ? 0 : x < 0 ? 1 : -1;
  return (x - y || sameType(a, b)) * (direction === 'asc' ? 1 : -1);
}

export function matches(d: Doc, where: Condition[]): boolean {
  return where.every(({ field, op, value }) => {
    const v = fieldOf(d, field);
    const among = (x: unknown): boolean => Array.isArray(value) && value.some((y) => keyOf(y) === keyOf(x));
    if (op === '==') return v !== undefined && keyOf(v) === keyOf(value);
    if (op === '!=') return v === undefined || keyOf(v) !== keyOf(value);
    if (op === 'in') return v !== undefined && among(v);
    if (op === 'not-in') return !(value as unknown[]).length || (v !== undefined && !among(v));
    if (op === 'array-contains') return Array.isArray(v) && v.some((x) => keyOf(x) === keyOf(value));
    if (op === 'array-contains-any') return Array.isArray(v) && v.some(among);
    if (op === 'startsWith') return typeof v === 'string' && typeof value === 'string' && v.startsWith(value);
    if (typeof v !== typeof value || !['number', 'string', 'boolean'].includes(typeof v)) return false;
    const c = sameType(v, value);
    return op === '<' ? c < 0 : op === '<=' ? c <= 0 : op === '>' ? c > 0 : c >= 0;
  });
}

const OPS = ['==', '!=', '<', '<=', '>', '>=', 'in', 'not-in', 'array-contains', 'array-contains-any', 'startsWith'];
function fieldName(given: unknown): string {
  const f = String(given || '').trim();
  if (!/^[\w.-]{1,128}$/.test(f) || f.includes('..')) throw new Problem(400, `Invalid query field path: "${String(given)}"`);
  return f;
}
export function readWhere(given: unknown): Condition[] {
  return (Array.isArray(given) ? given : []).map((w: Partial<Condition> | null) => {
    const field = fieldName(w?.field);
    if (!OPS.includes(String(w?.op))) throw new Problem(400, `Unsupported query operator: "${String(w?.op)}"`);
    if (['in', 'not-in', 'array-contains-any'].includes(String(w!.op)) && !Array.isArray(w!.value)) throw new Problem(400, `Operator "${w!.op}" requires an array value`);
    return { field, op: String(w!.op), value: w!.value };
  });
}
/** Checks a query and fills in what was left out. */
export function readQuery(sent: Data): Query {
  if (!sent?.collection || typeof sent.collection !== 'string') throw new Problem(400, 'COLLECTION_REQUIRED');
  const tooMuch = (what: string): never => { throw new Problem(400, `QUERY_COMPLEXITY_EXCEEDED: ${what}`); };
  const collection = collectionName(sent.collection);
  const where = readWhere(sent.where);
  if (where.length > 10) tooMuch('max 10 where clauses allowed');
  for (const w of where) if (Array.isArray(w.value) && w.value.length > 30) tooMuch(`operator "${w.op}" max 30 values`);
  const orderBy = (Array.isArray(sent.orderBy) ? sent.orderBy : []).map((o: Partial<Order> | null): Order => ({ field: fieldName(o?.field), direction: o?.direction === 'asc' ? 'asc' : 'desc' }));
  if (orderBy.length > 4) tooMuch('max 4 orderBy fields allowed');
  const whole = (v: unknown, or: number, least: number, most: number): number => (v === undefined ? or : Math.max(least, Math.min(most, Math.floor(Number(v) || or))));
  let start: Query['start'] = null;
  for (const [token, including] of [[sent.startAfter, false], [sent.startAt, true]] as const) {
    if (start || typeof token !== 'string' || !token.trim()) continue;
    try {
      const at = JSON.parse(Buffer.from(token.trim(), 'base64url').toString()) as { docId?: unknown; values?: unknown };
      if (typeof at.docId === 'string' && Array.isArray(at.values)) start = { id: at.docId, values: at.values, including };
    } catch { /* a token nobody can read is no start */ }
  }
  return {
    collection, where, orderBy, start,
    limit: whole(sent.limit, 100, 1, 500), offset: whole(sent.offset, 0, 0, 10_000),
    select: Array.isArray(sent.select) && sent.select.length ? sent.select.slice(0, 50).map(fieldName) : null,
  };
}

export function runQuery(docs: Doc[], q: Omit<Query, 'collection'>): { docs: Doc[]; next: string | null; total: number } {
  const orderBy = q.orderBy.length ? q.orderBy : [{ field: 'updatedAt', direction: 'desc' as const }];
  const all = docs.filter((d) => matches(d, q.where));
  all.sort((a, b) => {
    for (const o of orderBy) { const c = compare(fieldOf(a, o.field), fieldOf(b, o.field), o.direction); if (c) return c; }
    return texts(a.id, b.id);
  });
  const { start } = q;
  const rest = (start ? all.filter((d) => {
    for (const [i, o] of orderBy.entries()) { const c = compare(fieldOf(d, o.field), start.values[i], o.direction); if (c) return c > 0; }
    const c = texts(d.id, start.id);
    return start.including ? c >= 0 : c > 0;
  }) : all).slice(q.offset);
  const page = rest.slice(0, q.limit);
  const last = page.at(-1);
  return {
    total: all.length,
    next: last && rest.length > page.length ? Buffer.from(JSON.stringify({ docId: last.id, values: orderBy.map((o) => fieldOf(last, o.field)) })).toString('base64url') : null,
    docs: q.select ? page.map((d) => ({ ...d, data: Object.fromEntries(Object.entries(d.data).filter(([k]) => q.select!.includes(k))) })) : page,
  };
}

export function aggregate(docs: Doc[], sent: unknown): Record<string, number> {
  const list = (Array.isArray(sent) ? sent.slice(0, 12) : []) as Array<{ alias?: unknown; type?: unknown; field?: unknown }>;
  if (!list.length) throw new Problem(400, 'AGGREGATIONS_REQUIRED');
  return Object.fromEntries(list.map((a, i) => {
    const name = String(a.alias || `agg_${i}`).replace(/\W/g, '_');
    if (a.type === 'count') return [name, docs.length];
    if (a.type !== 'sum' && a.type !== 'avg') throw new Problem(400, `Unsupported aggregation type "${String(a.type)}"`);
    const field = fieldName(a.field);
    const numbers = docs.map((d) => fieldOf(d, field)).filter((v) => typeof v === 'number');
    const sum = numbers.reduce((x, y) => x + y, 0);
    return [name, a.type === 'sum' ? sum : numbers.length ? sum / numbers.length : 0];
  }));
}
