// Documents: what the API does with them, after the rules said yes.
import { answer, evaluateRules, provenDocuments, QUERY_REFUSED, queryAccess, type AskedQuery, type RulesRequest } from '../../rules/src/index.ts';
import type { Accounts, Caller } from './accounts.ts';
import { Problem } from './problem.ts';
import { newId, type Store } from './store.ts';
import { aggregate, answerOf, collectionName, documentId, matches, readQuery, readWhere, runQuery, smallEnough, written, type Data, type Doc } from './values.ts';

export type Change = (collection: string, id: string, type: 'added' | 'modified' | 'removed') => void;
export interface RulesTexts { database: string; storage: string }
type Question = Omit<RulesRequest, 'rulesText' | 'authenticated' | 'documents'>;
interface Write { type?: unknown; collection?: unknown; docId?: unknown; data?: unknown; merge?: unknown; precondition?: { exists?: unknown; updateTime?: unknown } }

const refused = (): never => { throw new Problem(403, QUERY_REFUSED.message, { status: QUERY_REFUSED.status }); };
const dataOf = (v: unknown): Data => (typeof v === 'object' && v !== null ? (v as Data) : {});

export class Database {
  private readonly project: string;
  private readonly store: Store;
  private readonly accounts: Accounts;
  private readonly rules: RulesTexts;
  private readonly changed: Change;
  /** Why the rules said yes or no the last time, for the terminal and the page. */
  why = '';
  constructor(project: string, store: Store, accounts: Accounts, rules: RulesTexts, changed: Change) {
    this.project = project; this.store = store; this.accounts = accounts; this.rules = rules; this.changed = changed;
  }

  /** A document for get() and exists() in rules. */
  readonly documents = { get: (path: string): Data | null => { const cut = path.lastIndexOf('/'); return this.store.doc(path.slice(0, cut), path.slice(cut + 1))?.data ?? null; } };
  private ask(caller: Caller | null, q: Question): { allowed: boolean; reason: string } {
    const after = q.after ?? new Map(q.operation === 'delete' ? [[q.path, null]] : q.requestData ? [[q.path, q.requestData]] : []);
    const d = evaluateRules({ rulesText: this.rules.database, ...this.accounts.forRules(caller), documents: this.documents, ...q, after });
    this.why = `${d.allowed ? 'yes' : 'no'}, line ${d.matchedLine || '-'}: ${d.reason}`;
    return d;
  }
  private must(caller: Caller | null, q: Question, where = ''): void {
    const d = this.ask(caller, q);
    if (!d.allowed) throw new Problem(403, `PERMISSION_DENIED (Nexa Database Rules${where}): ${d.reason}`);
  }
  /** The documents a query may see, or null when it is refused as a whole. */
  private visible(caller: Caller | null, collection: string, asked: AskedQuery, found: () => Doc[]): Doc[] | null {
    const asks = (q: Question): boolean => this.ask(caller, q).allowed;
    const access = answer(queryAccess(collection, asked), asks);
    if (!access) return null;
    return access === 'all' ? found() : answer(provenDocuments(collection, found(), (d) => d.data, asked), asks);
  }

  list(caller: Caller | null, name: unknown): Data {
    const collection = collectionName(name);
    if (answer(queryAccess(collection), (q) => this.ask(caller, q).allowed) !== 'all') refused();
    const { docs } = runQuery(this.store.docs(collection), { where: [], orderBy: [], limit: 500, offset: 0, select: null, start: null });
    return { documents: docs.map((d) => answerOf(this.project, collection, d, false)) };
  }
  query(caller: Caller | null, sent: Data): Data {
    const q = readQuery(sent);
    let page = { next: null as string | null, total: 0 };
    const docs = this.visible(caller, q.collection, sent as AskedQuery, () => { const r = runQuery(this.store.docs(q.collection), q); page = r; return r.docs; }) ?? refused();
    return { documents: docs.map((d) => answerOf(this.project, q.collection, d)), nextPageToken: page.next, totalMatched: page.total, executionEngine: 'emulator' };
  }
  aggregate(caller: Caller | null, sent: Data): Data {
    if (!sent.collection || typeof sent.collection !== 'string') throw new Problem(400, 'COLLECTION_REQUIRED');
    const collection = collectionName(sent.collection);
    const docs = this.visible(caller, collection, { where: sent.where as AskedQuery['where'] }, () => { const where = readWhere(sent.where); return this.store.docs(collection).filter((d) => matches(d, where)); }) ?? refused();
    return { collection, results: aggregate(docs, sent.aggregations), executionEngine: 'emulator' };
  }

  private find(collection: string, id: unknown): Doc {
    const d = this.store.doc(collection, documentId(id));
    if (!d) throw new Problem(404, 'DOCUMENT_NOT_FOUND');
    return d;
  }
  get(caller: Caller | null, name: unknown, id: unknown): Data {
    const collection = collectionName(name);
    const d = this.find(collection, id);
    this.must(caller, { operation: 'get', path: `${collection}/${d.id}`, resourceData: d.data });
    return answerOf(this.project, collection, d);
  }
  private save(collection: string, id: string, data: Data, now: string): Doc {
    const old = this.store.doc(collection, id);
    const d = { id, data, created: old?.created ?? now, updated: now };
    this.store.put(collection, d);
    this.changed(collection, id, old ? 'modified' : 'added');
    return d;
  }
  /** set: POST and PUT. update: PATCH, for a document that is there. */
  write(caller: Caller | null, how: 'add' | 'set' | 'update', name: unknown, id: unknown, body: unknown, merge: boolean): [number, Data] {
    const sent = dataOf(body);
    const collection = collectionName(name);
    smallEnough(sent);
    const docId = how === 'add' ? newId('doc') : how === 'set' ? documentId(id) : this.find(collection, id).id;
    const old = this.store.doc(collection, docId);
    const now = new Date();
    const next = written(old?.data, sent, merge, now.toISOString());
    this.must(caller, { operation: old ? 'update' : 'create', path: `${collection}/${docId}`, resourceData: old?.data, requestData: next, now: now.getTime() });
    const { name: full, createTime, ...rest } = answerOf(this.project, collection, this.save(collection, docId, next, now.toISOString()));
    return [old ? 200 : 201, how === 'update' ? rest : { name: full, createTime, ...rest }];
  }
  delete(caller: Caller | null, name: unknown, id: unknown): Data {
    const collection = collectionName(name);
    const d = this.find(collection, id);
    this.must(caller, { operation: 'delete', path: `${collection}/${d.id}`, resourceData: d.data });
    this.store.remove(collection, d.id);
    this.changed(collection, d.id, 'removed');
    return { deleted: true };
  }

  /** All writes or none. */
  commit(caller: Caller | null, body: Data): Data {
    const writes = (Array.isArray(body.writes) ? body.writes : []) as Write[];
    if (!writes.length || writes.length > 500) throw new Problem(400, 'WRITES_ARRAY_1_TO_500_REQUIRED');
    if (writes.some((w) => typeof w !== 'object' || w === null)) throw new Problem(400, 'INVALID_WRITE_OP');
    const now = new Date();
    const at = now.toISOString();
    const after = new Map<string, Data | null>();
    const asks: Array<{ where: string; q: Question }> = [];
    // First against what is stored now, and what the rules say. Nothing is written yet.
    for (const w of writes) {
      const collection = collectionName(w.collection);
      if (w.data) smallEnough(dataOf(w.data));
      const id = w.docId ? documentId(w.docId) : '';
      const old = id ? this.store.doc(collection, id) : undefined;
      const what = `${collection}/${String(w.docId)}`;
      const { exists, updateTime } = w.precondition ?? {};
      if (w.type === 'create' && old) throw new Problem(409, `ALREADY_EXISTS: ${what}`);
      if (w.type === 'update' && !old) throw new Problem(404, `NOT_FOUND: ${what}`);
      if ((exists === true && !old) || (exists === false && old)) throw new Problem(412, `PRECONDITION_FAILED: ${what}`);
      if (updateTime && old && old.updated !== updateTime) throw new Problem(409, `TRANSACTION_CONFLICT: ${what} changed concurrently`);
      const path = `${collection}/${id || 'batch_new'}`;
      const merge = w.type !== 'set' || Boolean(w.merge);
      const gone = w.type === 'delete';
      asks.push({ where: ` on ${collection}/${id || 'new'}`, q: {
        operation: gone ? 'delete' : old ? 'update' : 'create', path, resourceData: old?.data, now: now.getTime(),
        requestData: gone ? undefined : written(old?.data, dataOf(w.data), merge, at),
      } });
      const soFar = after.has(path) ? (after.get(path) ?? undefined) : old?.data;
      if (id) after.set(path, gone ? null : written(soFar, dataOf(w.data), merge, at));
    }
    for (const { where, q } of asks) this.must(caller, { ...q, after }, where);
    // Then one after the other, on copies, so that a write that cannot be done undoes the others.
    const copy = new Map<string, Doc | undefined>();
    const results: Data[] = [];
    for (const w of writes) {
      const collection = collectionName(w.collection);
      const id = w.docId ? documentId(w.docId) : newId('doc');
      const path = `${collection}/${id}`;
      const old = copy.has(path) ? copy.get(path) : this.store.doc(collection, id);
      if (w.type === 'create' && old) throw new Problem(409, `ALREADY_EXISTS: ${path}`);
      if (w.type === 'update' && !old) throw new Problem(404, `NOT_FOUND: ${path}`);
      if (w.type === 'delete') copy.set(path, undefined);
      else copy.set(path, { id, data: written(old?.data, dataOf(w.data), w.type === 'update' || Boolean(w.merge), at), created: old?.created ?? at, updated: at });
      results.push({ collection, docId: id, type: w.type, updateTime: at });
    }
    const changes: Array<Parameters<Change>> = [];
    for (const [path, d] of copy) {
      const cut = path.lastIndexOf('/');
      const [collection, id] = [path.slice(0, cut), path.slice(cut + 1)];
      const old = this.store.doc(collection, id);
      if (d) this.store.put(collection, d);
      else if (old) this.store.remove(collection, id);
      if (d || old) changes.push([collection, id, d ? (old ? 'modified' : 'added') : 'removed']);
    }
    // Listeners see the batch as a whole.
    for (const c of changes) this.changed(...c);
    return { committed: true, commitTime: at, writeResults: results, executionEngine: 'emulator' };
  }

  /** What a live listener sees now. null: refused. */
  listen(caller: Caller | null, collection: string, docId: string | undefined, asked: AskedQuery): Doc[] | null {
    if (docId === undefined) {
      const q = readQuery({ limit: 100, ...asked, collection });
      return this.visible(caller, collection, asked, () => runQuery(this.store.docs(collection), q).docs);
    }
    const d = this.store.doc(collection, docId);
    return this.ask(caller, { operation: 'get', path: `${collection}/${docId}`, resourceData: d?.data }).allowed ? (d ? [d] : []) : null;
  }
}
