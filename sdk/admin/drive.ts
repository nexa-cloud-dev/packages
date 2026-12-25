import crypto from 'node:crypto';
import fs from 'node:fs';

/** The JSON key file of a service account, from the Nexa Cloud console under IAM. It is not the same as a NexaID service account key. */
export interface DriveCredentials {
  type: 'nexa_service_account';
  project_id: string;
  client_email: string;
  key_id: string;
  private_key: string;
  token_uri: string;
}
export interface DriveConfig {
  /** The key file as an object or as text. Without it, the file named by NEXA_CLOUD_SERVICE_ACCOUNT is read. */
  credential?: DriveCredentials | string;
  /** Another Cloud project the service account has a role in. Without it: the project of the key. */
  projectId?: string;
}
export interface DriveFile {
  id: string;
  name: string;
  /** The folder it is in, such as `/reports/2026`. */
  folderPath: string;
  isFolder: boolean;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  currentVersion?: number;
  visibility: 'private' | 'org-shared';
  starred: boolean;
  trashed: boolean;
  ownerEmail: string;
  createdAt: string;
  updatedAt: string;
}
export interface DriveVersion { versionNumber: number; sizeBytes: number; createdAt?: string; note?: string }
export interface DriveLink { id: string; url: string; expiresAt: string; label?: string }
/** Bytes, text, or a file on this computer. A file is read in parts, so it can be larger than the memory. */
export type DriveContent = string | Uint8Array | { path: string };
export interface DriveUpload {
  /** `/` without it. A folder that does not exist yet is fine. */
  folder?: string;
  mimeType?: string;
  visibility?: 'private' | 'org-shared';
  /** The ID of a file that gets a new version. */
  replace?: string;
  versionNote?: string;
  onProgress?: (sentBytes: number, totalBytes: number) => void;
}

/** `message` is the reason in words, `code` a fixed name such as DRIVE_QUOTA_EXCEEDED. */
export class DriveError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'DriveError';
  }
}

const b64url = (v: string | Buffer) => Buffer.from(v).toString('base64url');
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

function readCredential(given: DriveConfig['credential']): DriveCredentials {
  const file = process.env.NEXA_CLOUD_SERVICE_ACCOUNT?.trim();
  if (!given && !file) throw new Error('Pass `credential`, or set NEXA_CLOUD_SERVICE_ACCOUNT to the path of the JSON key file');
  const c = given && typeof given === 'object' ? given : (JSON.parse(given || fs.readFileSync(file!, 'utf-8')) as DriveCredentials);
  if (c?.type !== 'nexa_service_account' || !c.private_key || !c.key_id || !c.token_uri) throw new Error('This is not a key of a Nexa Cloud service account. Create one in the Nexa Cloud console, under IAM.');
  return c;
}

/** Nexa Drive for your own server. The service account needs the role Drive User, or Drive Viewer to read only. */
export function initializeDrive(config: DriveConfig = {}) {
  const key = readCredential(config.credential);
  const api = key.token_uri.replace(/\/v1\/iam\/token$/, '');
  const drive = `/v1/projects/${encodeURIComponent(config.projectId || key.project_id)}/drive`;
  let token: { value: string; until: number } | null = null;
  let asking: Promise<string> | null = null;

  async function newToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const text = `${b64url(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: key.key_id }))}.${b64url(JSON.stringify({ iss: key.client_email, sub: key.client_email, aud: key.token_uri, iat: now, exp: now + 300, jti: crypto.randomUUID() }))}`;
    const assertion = `${text}.${b64url(crypto.sign(null, Buffer.from(text), key.private_key))}`;
    const res = await fetch(key.token_uri, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }) });
    const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
    if (!res.ok || !data.access_token) throw new DriveError(res.status, data.error || 'TOKEN_REFUSED', data.error_description || `No access token (HTTP ${res.status})`);
    token = { value: data.access_token, until: Date.now() + (Number(data.expires_in) || 3600) * 1000 - 60_000 };
    return token.value;
  }
  // Many calls at once ask for one token only.
  const accessToken = async () => (token && Date.now() < token.until ? token.value : (asking ??= newToken().finally(() => { asking = null; })));

  /** `again`: the call may be repeated without doing anything twice. */
  async function send(method: string, path: string, body?: unknown, o: { headers?: Record<string, string>; again?: boolean } = {}): Promise<Response> {
    const bytes = body instanceof Uint8Array;
    for (let attempt = 0; ; attempt++) {
      const last = !(o.again ?? method === 'GET') || attempt >= 3;
      let res: Response;
      try {
        res = await fetch(api + path, {
          method,
          headers: { Authorization: `Bearer ${await accessToken()}`, ...(body === undefined ? {} : { 'Content-Type': bytes ? 'application/octet-stream' : 'application/json' }), ...o.headers },
          body: body === undefined ? undefined : bytes ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body),
        });
      } catch (err) {
        if (last || err instanceof DriveError) throw err;
        await pause(500 * 2 ** attempt);
        continue;
      }
      if (res.ok) return res;
      if (!last && (res.status === 429 || res.status >= 500)) {
        await res.body?.cancel();
        await pause(Math.min(30, Number(res.headers.get('retry-after')) || 0) * 1000 || 500 * 2 ** attempt);
        continue;
      }
      const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
      throw new DriveError(res.status, data.error || `HTTP_${res.status}`, data.message || data.error || `Nexa Drive answered with HTTP ${res.status}`);
    }
  }
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => (await send(method, path, body)).json() as Promise<T>;
  const at = (fileId: string) => `${drive}/files/${encodeURIComponent(fileId)}`;
  const file = (r: { file: DriveFile }) => r.file;

  async function upload(name: string, content: DriveContent, o: DriveUpload = {}): Promise<DriveFile> {
    const handle = typeof content === 'object' && 'path' in content ? await fs.promises.open(content.path, 'r') : null;
    try {
      const bytes = handle ? null : typeof content === 'string' ? Buffer.from(content) : (content as Uint8Array);
      const total = handle ? (await handle.stat()).size : bytes!.byteLength;
      const mimeType = o.mimeType || (typeof content === 'string' ? 'text/plain' : 'application/octet-stream');
      // The upload in parts needs at least one byte.
      if (!total) {
        return file(o.replace ? await call('PATCH', at(o.replace), { content: '', versionNote: o.versionNote }) : await call('POST', `${drive}/files`, { name, content: '', mimeType, folderPath: o.folder, visibility: o.visibility }));
      }
      const up = await call<{ uploadId: string; chunkSizeBytes: number; totalChunks: number }>('POST', `${drive}/uploads/init`, {
        name, mimeType, totalSizeBytes: total, folderPath: o.folder, visibility: o.visibility, replaceFileId: o.replace, versionNote: o.versionNote,
      });
      for (let i = 0; i < up.totalChunks; i++) {
        const from = i * up.chunkSizeBytes;
        const size = Math.min(up.chunkSizeBytes, total - from);
        let part: Uint8Array;
        if (handle) {
          part = Buffer.alloc(size);
          for (let n = 0; n < size;) {
            const { bytesRead } = await handle.read(part, n, size - n, from + n);
            if (!bytesRead) throw new Error('The file became shorter during the upload.');
            n += bytesRead;
          }
        } else part = bytes!.subarray(from, from + size);
        await send('PUT', `${drive}/uploads/${up.uploadId}/chunks/${i}`, part, { again: true });
        o.onProgress?.(from + size, total);
      }
      return file(await call('POST', `${drive}/uploads/${up.uploadId}/complete`));
    } finally {
      await handle?.close();
    }
  }

  return {
    projectId: config.projectId || key.project_id,
    /** Without options: everything outside the trash. `search` looks at names, folders and types. */
    list: async (o: { folder?: string; search?: string; view?: 'recent' | 'starred' | 'shared' | 'trash' } = {}): Promise<DriveFile[]> => {
      const q = new URLSearchParams();
      if (o.folder) q.set('folderPath', o.folder);
      if (o.search) q.set('q', o.search);
      if (o.view) q.set('view', o.view);
      return (await call<{ files: DriveFile[] }>('GET', `${drive}/files?${q}`)).files;
    },
    /** Sends the file in parts and tries a part again when the connection breaks. */
    upload,
    /** The whole file, or some bytes of it: `{ start: 0, end: 99 }` are the first 100. */
    download: async (fileId: string, range?: { start: number; end?: number }): Promise<Buffer> =>
      Buffer.from(await (await send('GET', `${at(fileId)}/download`, undefined, range ? { headers: { Range: `bytes=${range.start}-${range.end ?? ''}` } } : {})).arrayBuffer()),
    createFolder: async (name: string, folder = '/'): Promise<DriveFile> => file(await call('POST', `${drive}/files`, { name, folderPath: folder, isFolder: true })),
    /** Renames, moves (`folder`), stars or shares inside the organization. */
    update: async (fileId: string, o: { name?: string; folder?: string; starred?: boolean; visibility?: 'private' | 'org-shared' }): Promise<DriveFile> =>
      file(await call('PATCH', at(fileId), { name: o.name, folderPath: o.folder, starred: o.starred, visibility: o.visibility })),
    trash: async (fileId: string): Promise<DriveFile> => file(await call('PATCH', at(fileId), { trashed: true })),
    restore: async (fileId: string): Promise<DriveFile> => file(await call('PATCH', at(fileId), { trashed: false })),
    /** For good, with all versions. A folder goes with everything in it. */
    delete: async (fileId: string): Promise<void> => void (await call('DELETE', at(fileId))),
    versions: async (fileId: string): Promise<DriveVersion[]> => (await call<{ versions: DriveVersion[] }>('GET', `${at(fileId)}/versions`)).versions,
    restoreVersion: async (fileId: string, versionNumber: number): Promise<DriveFile> => file(await call('POST', `${at(fileId)}/versions/${versionNumber}/restore`)),
    /** The person gets an email and opens the file with a Nexa account that has this address. */
    share: async (fileId: string, email: string, role: 'viewer' | 'commenter' | 'editor' = 'viewer'): Promise<Array<{ email: string; role: string }>> =>
      (await call<{ sharedWith: Array<{ email: string; role: string }> }>('POST', `${at(fileId)}/permissions`, { email, role })).sharedWith,
    unshare: async (fileId: string, email: string): Promise<void> => void (await call('DELETE', `${at(fileId)}/permissions/${encodeURIComponent(email)}`)),
    /** An address that opens the file without signing in: for a day, at most 30 days. */
    createLink: async (fileId: string, o: { expiresInSec?: number; password?: string; label?: string } = {}): Promise<DriveLink> => {
      const { link } = await call<{ link: { id: string; expiresAt: string; label?: string; downloadPath: string } }>('POST', `${at(fileId)}/links`, o);
      return { id: link.id, url: api + link.downloadPath, expiresAt: link.expiresAt, label: link.label };
    },
    deleteLink: async (fileId: string, linkId: string): Promise<void> => void (await call('DELETE', `${at(fileId)}/links/${encodeURIComponent(linkId)}`)),
    usage: (): Promise<{ totalBytesUsed: number; quotaBytes: number; fileCount: number; folderCount: number; trashedCount: number; trashedBytes: number }> => call('GET', `${drive}/storage-summary`),
  };
}
