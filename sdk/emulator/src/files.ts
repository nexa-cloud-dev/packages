// Files: upload, list, download, change and delete, after the storage rules said yes.
import crypto from 'node:crypto';
import { evaluateRules, fileQuestion, fileResource, isFirebaseStorageRules, type RulesRequest } from '../../rules/src/index.ts';
import type { Accounts, Caller } from './accounts.ts';
import type { Database, RulesTexts } from './database.ts';
import { Problem } from './problem.ts';
import { newId, type Store, type StoredFile } from './store.ts';
import type { Data } from './values.ts';

const TYPE = /^[\w.+-]+\/[\w.+-]+(\s*;[\w\s=."'-]*)?$/;
const folderOf = (path: string): string => path.split('/').slice(0, -1).join('/');

export class Files {
  private readonly project: string;
  private readonly store: Store;
  private readonly accounts: Accounts;
  private readonly rules: RulesTexts;
  private readonly database: Database;
  private readonly key = crypto.randomBytes(32);
  why = '';
  /** The request at hand has a token nobody knows. Online that is refused when the rules would be asked. */
  unknownToken = false;
  constructor(project: string, store: Store, accounts: Accounts, rules: RulesTexts, database: Database) {
    this.project = project; this.store = store; this.accounts = accounts; this.rules = rules; this.database = database;
  }

  private get firebase(): boolean { return isFirebaseStorageRules(this.rules.storage); }
  private allowed(caller: Caller | null, operation: RulesRequest['operation'], name: string, more: Partial<RulesRequest> = {}): boolean {
    if (this.unknownToken) throw new Problem(401, 'INVALID_TOKEN');
    const d = evaluateRules({ ...fileQuestion(this.rules.storage, this.project, operation, name), ...this.accounts.forRules(caller), documents: this.database.documents, ...more });
    this.why = `${d.allowed ? 'yes' : 'no'}, line ${d.matchedLine || '-'}: ${d.reason}`;
    return d.allowed;
  }
  private refuse(caller: Caller | null): never { throw new Problem(caller ? 403 : 401, 'PERMISSION_DENIED'); }
  private resource(f: StoredFile): Record<string, unknown> {
    return fileResource(this.project, { name: f.path, size: f.size, contentType: f.contentType, createdAt: f.created, updatedAt: f.updated, metadata: f.metadata, md5Hash: f.md5 }, this.firebase);
  }
  private link(id: string, seconds: number): { url: string; until: number } {
    const until = Date.now() + seconds * 1000;
    return { url: `/files/${encodeURIComponent(this.project)}/${id}?exp=${until}&sig=${this.sign(id, until)}`, until };
  }
  private sign(id: string, until: number): string { return crypto.createHmac('sha256', this.key).update(`${id}:${until}`).digest('hex'); }
  private show(f: StoredFile): Data {
    return {
      id: f.id, name: f.path.split('/').at(-1), path: f.path, folder: folderOf(f.path), contentType: f.contentType, sizeBytes: f.size,
      previewUrl: this.link(f.id, 900).url, updatedAt: f.updated, ...(f.created ? { createdAt: f.created } : {}), ...(f.metadata ? { metadata: f.metadata } : {}), ...(f.md5 ? { md5Hash: f.md5 } : {}),
    };
  }
  private find(id: string): StoredFile {
    const f = this.store.files.get(id);
    if (!f) throw new Problem(404, 'FILE_NOT_FOUND');
    return f;
  }

  list(caller: Caller | null, prefix: string): Data {
    // The newest first.
    const all = [...this.store.files.values()].reverse();
    let files: StoredFile[];
    if (this.firebase) {
      const inside = prefix.replace(/^\/+|\/+$/g, '');
      const known = new Map<string, boolean>();
      const may = (folder: string): boolean => {
        if (!known.has(folder)) known.set(folder, this.allowed(caller, 'list', folder ? `${folder}/_list` : '_list', { wholeCollection: true }));
        return known.get(folder)!;
      };
      files = all.filter((f) => (!inside || f.path.startsWith(`${inside}/`)) && may(folderOf(f.path)));
      if (!files.length && !may(inside)) this.refuse(caller);
    } else if (this.allowed(caller, 'list', '_list', { wholeCollection: true })) files = all;
    else {
      files = all.filter((f) => this.allowed(caller, 'list', f.path, { resourceData: this.resource(f) }));
      if (!files.length) this.refuse(caller);
    }
    return { bucket: this.project, files: files.map((f) => this.show(f)) };
  }

  upload(caller: Caller | null, b: Data): Data {
    if (!b.name || typeof b.name !== 'string') throw new Problem(400, 'FILE_NAME_REQUIRED');
    const parts = b.name.trim().replace(/^\/+/, '').split('/');
    const unusable = parts.some((folder) => ['', '.', '..'].includes(folder)) || /[\x00-\x1f\x7f\\]/.test(b.name) || Buffer.byteLength(b.name) > 1024;
    // Rules made for Firebase keep the folders of a name. The older Nexa rules keep only the last part.
    const path = this.firebase ? (unusable ? '' : parts.join('/')) : (parts.filter(Boolean).at(-1) ?? '');
    if (!path) throw new Problem(400, 'INVALID_FILE_NAME');
    const metadata = this.firebase ? this.metadata(b.metadata) : {};
    const sent = typeof b.contentBase64 === 'string' ? b.contentBase64 : '';
    const content = Buffer.from(sent.includes(',') ? sent.split(',')[1] : sent, 'base64');
    const now = new Date().toISOString();
    const f: StoredFile = {
      id: newId('file'), path, contentType: typeof b.contentType === 'string' ? b.contentType : 'application/octet-stream', size: content.length, updated: now,
      ...(this.firebase ? { created: now, metadata, md5: crypto.createHash('md5').update(content).digest('base64') } : {}),
    };
    const old = this.firebase ? [...this.store.files.values()].filter((x) => x.path === path) : [];
    const requestData = this.firebase ? this.resource(f) : { name: path, size: f.size, contentType: f.contentType };
    if (!this.allowed(caller, 'create', path, { requestData, ...(old.length ? { resourceData: this.resource(old[0]) } : {}) })) this.refuse(caller);
    this.store.putFile(f, content);
    for (const x of old) this.store.removeFile(x.id);
    return { file: this.show(f) };
  }
  /** Fields of your own: texts under simple names, together at most 8 KB. */
  private metadata(sent: unknown): Record<string, string> {
    const wrong = new Problem(400, 'INVALID_METADATA');
    const out: Record<string, string> = {};
    if (sent === undefined || sent === null) return out;
    if (typeof sent !== 'object' || Array.isArray(sent)) throw wrong;
    for (const name of Object.keys(sent)) {
      const value = (sent as Record<string, unknown>)[name];
      if (typeof value !== 'string' || name === '__proto__' || name.length > 100 || !name || /[^\w.-]/.test(name)) throw wrong;
      out[name] = value;
    }
    if (JSON.stringify(out).length > 8192) throw wrong;
    return out;
  }

  private onlyFirebase(): void {
    if (!this.firebase) throw new Problem(403, 'FIREBASE_STORAGE_RULES_NEEDED', { detail: 'Apps can change and delete files when the storage rules begin with "service firebase.storage".' });
  }
  change(caller: Caller | null, id: string, b: Data): Data {
    const metadata = b.metadata === undefined ? undefined : this.metadata(b.metadata);
    const { contentType } = b;
    if (contentType !== undefined && (typeof contentType !== 'string' || !TYPE.test(contentType) || contentType.length > 200)) throw new Problem(400, 'INVALID_CONTENT_TYPE');
    this.onlyFirebase();
    const f = this.find(id);
    const next = { ...f, created: f.created ?? f.updated, ...(metadata ? { metadata } : {}), ...(contentType ? { contentType } : {}), updated: new Date().toISOString() };
    if (!this.allowed(caller, 'update', f.path, { resourceData: this.resource(f), requestData: this.resource(next) })) this.refuse(caller);
    Object.assign(f, next);
    this.store.changed();
    return { file: this.show(f) };
  }
  delete(caller: Caller | null, id: string): Data {
    this.onlyFirebase();
    const f = this.find(id);
    if (!this.allowed(caller, 'delete', f.path, { resourceData: this.resource(f) })) this.refuse(caller);
    this.store.removeFile(id);
    return { deleted: true };
  }
  signedUrl(caller: Caller | null, id: string, seconds: unknown, origin: string): Data {
    const f = this.find(id);
    if (!this.allowed(caller, 'get', f.path, { resourceData: this.resource(f) })) this.refuse(caller);
    const expiresInSec = Math.max(60, Math.min(86_400, Number(seconds) || 900));
    const { url, until } = this.link(id, expiresInSec);
    return { provider: 'local', signedUrl: origin + url, expiresInSec, expiresAt: new Date(until).toISOString() };
  }
  /** Opens a link made by signedUrl(). */
  open(id: string, until: string, signature: string): { file: StoredFile; content: Buffer } {
    const right = Buffer.from(this.sign(id, Number(until)));
    const given = Buffer.from(signature);
    if (right.length !== given.length || !crypto.timingSafeEqual(right, given)) throw new Problem(403, 'INVALID_SIGNATURE');
    if (Number(until) < Date.now()) throw new Problem(403, 'LINK_EXPIRED');
    return { file: this.find(id), content: this.store.content(id) };
  }
}
