// The addresses of the emulator: the same /v1 as online, and a page for the browser.
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { rulesProblems, type RulesKind } from '../../rules/src/index.ts';
import { Accounts, type Caller } from './accounts.ts';
import { Database, type RulesTexts } from './database.ts';
import { Files } from './files.ts';
import { Live } from './live.ts';
import { PAGE } from './page.ts';
import { Problem } from './problem.ts';
import { Store, type Settings } from './store.ts';
import { answerOf, collectionName, documentId, type Data } from './values.ts';

const signedIn = (service: string, match: string): string => `rules_version = '2';
service ${service} {
  match ${match} {
      allow read, write: if request.auth != null;
  }
}
`;
/** What a new project has online: signed-in people may do everything. */
export const NEW_RULES: RulesTexts = { database: signedIn('nexaid.db', '/databases/{database}/documents/{document=**}'), storage: signedIn('nexaid.storage', '/b/{bucket}/o/{allPaths=**}') };

export interface Options {
  project: string;
  /** 0: any free one. */
  port?: number;
  /** null: nothing is kept. */
  folder?: string | null;
  rules?: Partial<RulesTexts>;
  /** Websites that may use the emulator besides those on this computer. */
  origins?: string[];
  say?: (line: string) => void;
}
export interface Emulator {
  url: string;
  store: Store;
  setRules(kind: RulesKind, text: string): void;
  stop(): Promise<void>;
}
interface Entry { at: string; method: string; path: string; status: number; user: string | null; rules: string }

const HERE = new Set(['127.0.0.1', 'localhost', '[::1]', '10.0.2.2']); // 10.0.2.2: this computer, as the Android emulator sees it
const MOST_BODY = 30 * 1024 * 1024;
const bodyOf = (req: http.IncomingMessage): Promise<Buffer> => new Promise((resolve, reject) => {
  const parts: Buffer[] = [];
  let size = 0;
  req.on('data', (b: Buffer) => { size += b.length; if (size > MOST_BODY) { reject(new Problem(413, 'REQUEST_TOO_LARGE')); req.resume(); } else parts.push(b); });
  req.on('end', () => resolve(Buffer.concat(parts)));
  req.on('error', reject);
});

/** Throws when rules cannot be used, with the lines that are wrong. */
export function checkRules(kind: RulesKind, text: string): void {
  const list = rulesProblems(text, kind);
  if (list.length) throw new Error(`${kind} rules:\n${list.slice(0, 5).map((p) => `  line ${p.line}: ${p.message}`).join('\n')}`);
}

export async function startEmulator(options: Options): Promise<Emulator> {
  const { project } = options;
  if (!/^[\w-]{1,80}$/.test(project)) throw new Error(`"${project}" cannot be the ID of a project`);
  const say = options.say ?? (() => {});
  const rules: RulesTexts = { database: options.rules?.database ?? NEW_RULES.database, storage: options.rules?.storage ?? NEW_RULES.storage };
  checkRules('database', rules.database);
  checkRules('storage', rules.storage);

  const store = new Store(options.folder ?? null);
  const accounts = new Accounts(project, store, say);
  const live: { hub?: Live } = {};
  const database = new Database(project, store, accounts, rules, (...change) => live.hub?.changed(...change));
  const files = new Files(project, store, accounts, rules, database);
  const hub = (live.hub = new Live(project, database));
  const log: Entry[] = [];
  /** The page in the browser has it; no other website can read it. */
  const pageKey = crypto.randomBytes(24).toString('base64url');

  const isHere = (host: string | undefined): boolean => HERE.has(String(host).replace(/:\d+$/, ''));
  function originAllowed(origin: string): boolean {
    if (options.origins?.includes(origin)) return true;
    try { return HERE.has(new URL(origin).hostname); } catch { return false; }
  }
  const callerOf = (token: string): Caller | null => { try { return token ? accounts.caller(token) : null; } catch { return null; } };

  function api(req: http.IncomingMessage, url: URL, way: string[], body: Data): [number, Data] {
    const method = req.method ?? 'GET';
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1].trim() ?? '';
    const caller = callerOf(bearer);
    const [part, ...rest] = way;
    if (part === 'auth') {
      const answer = accounts.answer(method, rest.join('/'), body, caller);
      hub.drop((c) => !store.sessions.has(c.session));
      return answer;
    }
    if (part === 'databases') {
      const [db, what, collection, id, more] = rest;
      if (method === 'POST' && what === undefined) {
        if (db === 'default:runQuery') return [200, database.query(caller, body)];
        if (db === 'default:aggregate') return [200, database.aggregate(caller, body)];
        if (db === 'default:commit') return [200, database.commit(caller, body)];
        throw new Problem(404, 'UNSUPPORTED_DATABASE_ACTION');
      }
      if (db === 'default' && what === 'documents' && collection !== undefined && more === undefined) {
        if (id === undefined && method === 'GET') return [200, database.list(caller, collection)];
        if (id === undefined && method === 'POST') return database.write(caller, 'add', collection, null, body, false);
        if (id !== undefined && method === 'GET') return [200, database.get(caller, collection, id)];
        if (id !== undefined && method === 'PUT') return database.write(caller, 'set', collection, id, body, url.searchParams.get('merge')?.toLowerCase() === 'true');
        if (id !== undefined && method === 'PATCH') return database.write(caller, 'update', collection, id, body, true);
        if (id !== undefined && method === 'DELETE') return [200, database.delete(caller, collection, id)];
      }
    }
    if (part === 'storage') {
      const [id, what] = rest;
      files.unknownToken = Boolean(bearer) && !caller;
      if (id === undefined && method === 'GET') return [200, files.list(caller, url.searchParams.get('prefix') ?? '')];
      if (id === undefined && method === 'POST') return [201, files.upload(caller, body)];
      if (id !== undefined && what === undefined && method === 'PATCH') return [200, files.change(caller, id, body)];
      if (id !== undefined && what === undefined && method === 'DELETE') return [200, files.delete(caller, id)];
      if (id !== undefined && what === 'signed-url' && method === 'GET') return [200, files.signedUrl(caller, id, url.searchParams.get('expiresInSec'), `http://${req.headers.host}`)];
    }
    throw new Problem(501, 'NOT_IN_EMULATOR', { detail: `${method} /${way.join('/')} is not available in the emulator. It has sign-in, the database, files and live updates.` });
  }

  /** What the page in the browser does. It goes around the rules, like the console. */
  function pageApi(what: string, b: Data): Data {
    const uid = String(b.uid ?? '');
    switch (what) {
      case 'state': return {
        project, settings: store.settings, rules, log: log.slice(-200).reverse(), users: [...store.users.values()], files: [...store.files.values()],
        collections: [...store.collections].map(([name, docs]) => ({ name, count: docs.size })),
        documents: b.collection ? store.docs(String(b.collection)).slice(0, 500).map((d) => answerOf(project, String(b.collection), d)) : [],
      };
      case 'settings': {
        const next = b.settings as Partial<Settings> | undefined;
        for (const k of ['signUps', 'guests', 'phone', 'deleteOwnAccount'] as const) if (typeof next?.[k] === 'boolean') store.settings[k] = next[k];
        store.changed();
        return {};
      }
      case 'user-add': return { user: accounts.create(b) };
      case 'user-disable': accounts.setDisabled(uid, Boolean(b.disabled)); break;
      case 'user-claims': accounts.setClaims(uid, (b.claims ?? {}) as Data); break;
      case 'user-delete': accounts.delete(uid); break;
      case 'doc-save': {
        const [collection, id] = [collectionName(b.collection), documentId(b.id)];
        const old = store.doc(collection, id);
        const now = new Date().toISOString();
        if (typeof b.data !== 'object' || !b.data || Array.isArray(b.data)) throw new Problem(400, 'A document is an object');
        store.put(collection, { id, data: b.data as Data, created: old?.created ?? now, updated: now });
        hub.changed(collection, id, old ? 'modified' : 'added');
        return {};
      }
      case 'doc-delete': store.remove(String(b.collection), String(b.id)); hub.changed(String(b.collection), String(b.id), 'removed'); return {};
      case 'file-delete': store.removeFile(String(b.id)); return {};
      case 'clear': store.clear(); log.length = 0; break;
      case 'export': return { data: store.export() };
      case 'import': store.import(b.data); break;
      default: throw new Problem(404, 'NOT_FOUND');
    }
    hub.drop((c) => !store.sessions.has(c.session));
    return {};
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const send = (status: number, body: Data): void => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
      let entry: Entry | null = null;
      try {
        // A website cannot reach the emulator under a name of its own that points to this computer.
        if (!isHere(req.headers.host)) throw new Problem(403, 'ONLY_FROM_THIS_COMPUTER');
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const { origin } = req.headers;
        const way = url.pathname.split('/').filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { throw new Problem(400, 'INVALID_PATH'); } });
        if (url.pathname === '/' && req.method === 'GET') {
          const nonce = crypto.randomBytes(16).toString('base64');
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
          });
          res.end(PAGE.replaceAll('%NONCE%', nonce).replaceAll('%KEY%', pageKey));
          return;
        }
        if (way[0] === 'emulator' && way.length === 2 && req.method === 'POST') {
          // Never with the headers that would let another website read the answer.
          if (req.headers['x-emulator-page'] !== pageKey) throw new Problem(403, 'ONLY_FOR_THE_PAGE');
          send(200, pageApi(way[1], JSON.parse((await bodyOf(req)).toString() || '{}') as Data));
          return;
        }
        if (origin && originAllowed(origin)) {
          res.setHeader('Access-Control-Allow-Origin', origin);
          res.setHeader('Vary', 'Origin');
          res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, x-nexaid-api-key');
          res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE');
        } else if (origin) throw new Problem(403, 'ORIGIN_NOT_ALLOWED', { detail: `Start the emulator with --allow-origin ${origin} if this is your app.` });
        if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
        if (way[0] === 'files' && way[1] === project && way.length === 3 && req.method === 'GET') {
          const { file, content } = files.open(way[2], url.searchParams.get('exp') ?? '', url.searchParams.get('sig') ?? '');
          // Files of others are shown as downloads: they cannot act as a page of the emulator.
          const name = encodeURIComponent(file.path.split('/').at(-1)!);
          res.writeHead(200, { 'Content-Type': file.contentType.replace(/[^\x20-\x7e]/g, ''), 'Content-Length': content.length, 'Content-Disposition': `attachment; filename*=UTF-8''${name}`, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox' });
          res.end(content);
          return;
        }
        if (way[0] !== 'v1' || way[1] !== 'projects') throw new Problem(501, 'NOT_IN_EMULATOR', { detail: `${req.method} ${url.pathname} is not available in the emulator` });
        if (way[2] !== project) throw new Problem(404, 'PROJECT_NOT_FOUND', { detail: `The emulator runs for the project "${project}". Start it with --project ${way[2]?.replace(/[^\w-]/g, '')} for the other one.` });
        const raw = (await bodyOf(req)).toString();
        let body: unknown = {};
        try { if (raw) body = JSON.parse(raw); } catch { throw new Problem(400, 'INVALID_JSON'); }
        entry = { at: new Date().toISOString(), method: req.method ?? '', path: `/${way.slice(3).join('/')}`, status: 0, user: callerOf(req.headers.authorization?.slice(7) ?? '')?.uid ?? null, rules: '' };
        database.why = files.why = '';
        const [status, answer] = api(req, url, way.slice(3), typeof body === 'object' && body !== null ? (body as Data) : {});
        entry.status = status;
        send(status, answer);
      } catch (err) {
        const p = err instanceof Problem ? err : new Problem(err instanceof SyntaxError ? 400 : 500, err instanceof SyntaxError ? 'INVALID_JSON' : 'EMULATOR_ERROR');
        if (p.status === 500) say(`The emulator made a mistake: ${(err as Error).stack}`);
        if (entry) entry.status = p.status;
        if (!res.headersSent) send(p.status, { error: { code: p.status, message: p.message, ...p.more } });
      }
      if (entry) {
        entry.rules = files.why || database.why;
        log.push(entry);
        if (log.length > 500) log.shift();
        say(`${entry.status} ${entry.method} ${entry.path}${entry.rules ? `  rules: ${entry.rules}` : ''}`);
      }
    })();
  });

  const sockets = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const no = (status: string): void => { socket.end(`HTTP/1.1 ${status}\r\n\r\n`); };
    if (!isHere(req.headers.host) || (req.headers.origin && !originAllowed(req.headers.origin))) return no('403 Forbidden');
    if (url.pathname !== `/v1/projects/${project}/realtime/ws`) return no('404 Not Found');
    const token = url.searchParams.get('token') || /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] || '';
    const caller = callerOf(token);
    if (token && !caller) return no('401 Unauthorized');
    sockets.handleUpgrade(req, socket, head, (ws) => hub.connect(ws, caller));
  });

  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(options.port ?? 0, '127.0.0.1', resolve); });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    store,
    setRules(kind, text) { checkRules(kind, text); rules[kind] = text; },
    async stop() {
      hub.close();
      sockets.close();
      store.save();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}
