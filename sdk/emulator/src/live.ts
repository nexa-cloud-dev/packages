// Live updates: onSnapshot() of the SDKs, over one WebSocket for each app.
import type { WebSocket } from 'ws';
import type { Caller } from './accounts.ts';
import type { Database } from './database.ts';
import { Problem } from './problem.ts';
import { newId } from './store.ts';
import { answerOf, collectionName, readWhere, type Condition, type Data, type Doc, type Order } from './values.ts';
import { QUERY_REFUSED } from '../../rules/src/index.ts';

interface Listener { id: string; collection: string; docId?: string; asked: { where?: Condition[]; orderBy?: Order[]; limit?: number }; sent: Set<string> }
interface Client { socket: WebSocket; caller: Caller | null; listeners: Map<string, Listener> }
const MOST = 100;

export class Live {
  private readonly project: string;
  private readonly database: Database;
  private readonly clients = new Set<Client>();
  private readonly events: Array<{ seq: number; collection: string; id: string; type: string; at: string }> = [];
  private seq = 0;
  private count = 0;
  constructor(project: string, database: Database) { this.project = project; this.database = database; }

  connect(socket: WebSocket, caller: Caller | null): void {
    const client: Client = { socket, caller, listeners: new Map() };
    this.clients.add(client);
    socket.on('close', () => this.clients.delete(client));
    socket.on('error', () => socket.terminate());
    socket.on('message', (raw) => {
      let m: Data;
      try { m = JSON.parse(String(raw)) as Data; } catch { return; }
      if (m?.type === 'ping') this.send(client, { type: 'pong', timestamp: new Date().toISOString() });
      else if (m?.type === 'subscribe_collection' && typeof m.collection === 'string') this.subscribe(client, m);
      else if (m?.type === 'unsubscribe_collection' && typeof m.subscriptionId === 'string') {
        client.listeners.delete(m.subscriptionId);
        this.send(client, { type: 'unsubscribed', subscriptionId: m.subscriptionId });
      } else this.send(client, { type: 'error', code: 'NOT_IN_EMULATOR', message: `${String(m?.type)} is not available in the emulator` });
    });
    this.send(client, { type: 'realtime_connected', connectionId: `ws_${(this.count += 1)}`, projectId: this.project, uid: caller?.uid ?? null, timestamp: new Date().toISOString() });
  }
  /** After a sign-out: the listeners of that session end. */
  drop(gone: (c: Caller) => boolean): void { for (const c of this.clients) if (c.caller && gone(c.caller)) c.socket.close(4001, 'SESSION_ENDED'); }
  close(): void { for (const c of this.clients) c.socket.terminate(); }

  private send(c: Client, m: Data): void { if (c.socket.readyState === 1) c.socket.send(JSON.stringify(m)); }
  private refuse(c: Client, id: string): void { this.send(c, { type: 'snapshot_error', subscriptionId: id, code: QUERY_REFUSED.status, message: QUERY_REFUSED.message }); }
  private snapshot(l: Listener, docs: Doc[], changes: Data[], more: Data): Data {
    return {
      type: 'snapshot', subscriptionId: l.id, projectId: this.project, collection: l.collection, ...(l.docId ? { docId: l.docId } : {}), ...more,
      docs: docs.map((d) => answerOf(this.project, l.collection, d)), changes, timestamp: new Date().toISOString(),
    };
  }
  private nothing(collection: string, id: string, at: string): Data {
    return { ...answerOf(this.project, collection, { id, data: {}, created: at, updated: at }) };
  }

  private subscribe(c: Client, m: Data): void {
    const id = String(m.subscriptionId ?? '').trim().slice(0, 64) || newId('sub');
    if (c.listeners.size >= MOST) { this.send(c, { type: 'error', code: 'SUBSCRIPTION_LIMIT', message: `Maximum ${MOST} active listeners per connection` }); return; }
    const l: Listener = { id, collection: '', sent: new Set(), asked: {}, ...(typeof m.docId === 'string' && m.docId.trim() ? { docId: m.docId.trim() } : {}) };
    let docs: Doc[] | null;
    try {
      l.collection = collectionName(m.collection);
      l.asked = {
        ...(Array.isArray(m.where) ? { where: readWhere(m.where) } : {}), ...(Array.isArray(m.orderBy) ? { orderBy: m.orderBy as Order[] } : {}),
        ...(typeof m.limit === 'number' ? { limit: Math.max(1, Math.min(500, Math.floor(m.limit))) } : {}),
      };
      docs = this.database.listen(c.caller, l.collection, l.docId, l.asked);
    } catch (err) {
      if (!(err instanceof Problem)) throw err;
      this.send(c, { type: 'snapshot_error', subscriptionId: id, code: l.collection ? 'INVALID_QUERY' : 'INVALID_COLLECTION', message: err.message });
      return;
    }
    if (!docs) { this.refuse(c, id); return; }
    c.listeners.set(id, l);
    l.sent = new Set(docs.map((d) => d.id));
    const since = typeof m.resumeAfterSeq === 'number' && m.resumeAfterSeq > 0 ? m.resumeAfterSeq : 0;
    const show = (docId: string): Data | undefined => { const d = docs.find((x) => x.id === docId); return d && answerOf(this.project, l.collection, d); };
    const changes: Data[] = since
      ? this.events.filter((e) => e.seq > since && e.collection === l.collection && (!l.docId || e.id === l.docId) && (e.type === 'removed' || l.sent.has(e.id)))
        .map((e) => ({ type: e.type, eventSeq: e.seq, doc: show(e.id) ?? this.nothing(e.collection, e.id, e.at) }))
      : docs.map((d) => ({ type: 'added', doc: show(d.id) }));
    this.send(c, this.snapshot(l, docs, changes, { initial: true, resumed: since > 0, eventSeq: this.seq }));
  }

  /** A document changed: every listener it concerns gets the new state. */
  changed(collection: string, id: string, type: 'added' | 'modified' | 'removed'): void {
    const at = new Date().toISOString();
    this.seq += 1;
    this.events.push({ seq: this.seq, collection, id, type, at });
    if (this.events.length > 200) this.events.shift();
    for (const c of this.clients) {
      for (const l of c.listeners.values()) {
        if (l.collection !== collection || (l.docId && l.docId !== id)) continue;
        const docs = this.database.listen(c.caller, collection, l.docId, l.asked);
        // The rules changed, or a document came that they deny: the listener ends.
        if (!docs && !l.docId) { c.listeners.delete(l.id); this.refuse(c, l.id); continue; }
        const now = docs?.find((d) => d.id === id);
        const before = l.sent.has(id);
        l.sent = new Set(docs?.map((d) => d.id));
        if (!now && !before) continue;
        this.send(c, this.snapshot(l, docs ?? [], [{ type: now ? type : 'removed', eventSeq: this.seq, doc: now ? answerOf(this.project, collection, now) : this.nothing(collection, id, at) }], { initial: false, eventSeq: this.seq }));
      }
    }
  }
}
