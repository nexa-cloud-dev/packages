// Everything the emulator remembers: in memory, and in one folder on this computer.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Doc } from './values.ts';

export interface User {
  uid: string; email: string; displayName: string; provider: 'password' | 'phone' | 'anonymous'; status: 'active' | 'suspended'; disabled: boolean;
  emailVerified: boolean; username?: string; phoneNumber?: string; phoneVerified?: boolean; photoUrl?: string; customClaims?: Record<string, unknown>;
  passwordUpdatedAt?: string; createdAt: string; lastSignInAt: string;
}
export interface Session { id: string; uid: string; refresh: string; created: string }
export interface StoredFile { id: string; path: string; contentType: string; size: number; updated: string; /** Only with rules made for Firebase. */ created?: string; metadata?: Record<string, string>; md5?: string }
/** The switches of Console > Authentication, as a new project has them. */
export interface Settings { signUps: boolean; guests: boolean; phone: boolean; deleteOwnAccount: boolean }
export const NEW_PROJECT: Settings = { signUps: true, guests: false, phone: false, deleteOwnAccount: false };

interface Saved {
  format: 'nexa-emulator-1'; settings: Settings; users: User[]; passwords: Record<string, string>; collections: Record<string, Doc[]>;
  /** With `content` (base64) in start data; in the folder, the contents are files of their own. */
  files: Array<StoredFile & { content?: string }>;
}
export const newId = (kind: string): string => `${kind}_${crypto.randomBytes(6).toString('hex')}`;

export class Store {
  readonly folder: string | null;
  settings: Settings = { ...NEW_PROJECT };
  users = new Map<string, User>();
  /** scrypt: salt and hash. */
  passwords = new Map<string, string>();
  sessions = new Map<string, Session>();
  collections = new Map<string, Map<string, Doc>>();
  files = new Map<string, StoredFile>();
  private contents = new Map<string, Buffer>();
  private timer: NodeJS.Timeout | null = null;

  /** null: nothing is written to the disk. */
  constructor(folder: string | null) {
    this.folder = folder;
    const saved = folder && path.join(folder, 'data.json');
    if (saved && fs.existsSync(saved)) this.take(JSON.parse(fs.readFileSync(saved, 'utf8')) as Saved);
  }

  docs(collection: string): Doc[] { return [...(this.collections.get(collection)?.values() ?? [])]; }
  doc(collection: string, id: string): Doc | undefined { return this.collections.get(collection)?.get(id); }
  put(collection: string, d: Doc): void {
    let all = this.collections.get(collection);
    if (!all) this.collections.set(collection, (all = new Map()));
    all.set(d.id, d);
    this.changed();
  }
  remove(collection: string, id: string): void {
    const all = this.collections.get(collection);
    all?.delete(id);
    if (all && !all.size) this.collections.delete(collection);
    this.changed();
  }

  private at(id: string): string { return path.join(this.folder!, 'files', path.basename(id)); }
  putFile(f: StoredFile, content: Buffer): void {
    if (this.folder) {
      fs.mkdirSync(path.join(this.folder, 'files'), { recursive: true });
      fs.writeFileSync(this.at(f.id), content);
    } else this.contents.set(f.id, content);
    this.files.set(f.id, f);
    this.changed();
  }
  content(id: string): Buffer { return this.folder ? fs.readFileSync(this.at(id)) : (this.contents.get(id) ?? Buffer.alloc(0)); }
  removeFile(id: string): void {
    this.files.delete(id);
    this.contents.delete(id);
    if (this.folder) fs.rmSync(this.at(id), { force: true });
    this.changed();
  }

  clear(): void {
    for (const id of [...this.files.keys()]) this.removeFile(id);
    for (const m of [this.users, this.passwords, this.sessions, this.collections]) m.clear();
    this.changed();
  }

  /** Start data: one JSON file with everything in it, also the contents of the files. */
  export(withContents = true): Saved {
    return {
      format: 'nexa-emulator-1', settings: this.settings, users: [...this.users.values()], passwords: Object.fromEntries(this.passwords),
      collections: Object.fromEntries([...this.collections].map(([k, v]) => [k, [...v.values()]])),
      files: [...this.files.values()].map((f) => (withContents ? { ...f, content: this.content(f.id).toString('base64') } : f)),
    };
  }
  /** Takes the place of everything that is there. */
  import(from: unknown): void {
    const s = from as Saved;
    if (s?.format !== 'nexa-emulator-1') throw new Error('This is not a file with start data of the Nexa emulator');
    this.clear();
    this.take(s);
    this.changed();
  }
  private take(s: Saved): void {
    if (s.format !== 'nexa-emulator-1') throw new Error(`${this.folder} holds data of something else`);
    this.settings = { ...NEW_PROJECT, ...s.settings };
    for (const u of s.users ?? []) this.users.set(u.uid, u);
    this.passwords = new Map(Object.entries(s.passwords ?? {}));
    for (const [name, docs] of Object.entries(s.collections ?? {})) this.collections.set(name, new Map(docs.map((d) => [d.id, d])));
    for (const { content, ...f } of s.files ?? []) {
      if (content !== undefined) this.putFile(f, Buffer.from(content, 'base64'));
      else this.files.set(f.id, f);
    }
  }

  changed(): void {
    if (this.folder) this.timer ??= setTimeout(() => this.save(), 200);
  }
  save(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.folder) return;
    fs.mkdirSync(this.folder, { recursive: true });
    const file = path.join(this.folder, 'data.json');
    fs.writeFileSync(`${file}.new`, JSON.stringify(this.export(false)));
    fs.renameSync(`${file}.new`, file);
  }
}
