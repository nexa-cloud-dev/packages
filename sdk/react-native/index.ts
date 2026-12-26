/**
 * Official React Native SDK for NexaID BaaS.
 * Works with `@react-native-async-storage/async-storage` (or any compatible KV adapter)
 * and `@react-native-community/netinfo` for offline-first mobile apps.
 */

export interface AsyncStorageLike {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface NetInfoLike {
  addEventListener(listener: (state: { isConnected: boolean | null }) => void): () => void;
}

export interface ReactNativeNexaConfig {
  projectId: string;
  apiKey: string;
  /** Default: https://nexaid.nexasoft.co.in. For the local emulator http://127.0.0.1:4700, on an Android emulator http://10.0.2.2:4700. */
  baseUrl?: string;
  /** Needed when the API key is restricted to your app. The certificate is the SHA-1 of your signing key. */
  app?: { androidPackage?: string; androidCertSha1?: string; iosBundleId?: string };
  /** Keep the user signed in between starts. The tokens go into `storage`; pass a secure store there if you need one. */
  persistSession?: boolean;
  storage?: AsyncStorageLike;
  netInfo?: NetInfoLike;
  conflictStrategy?: 'server-wins' | 'client-wins';
  maxRetries?: number;
  /** After every try to report a tapped push message. `problem` null: the server has it. Otherwise it is tried again, unless the server said no. */
  onPushOpenedReport?: (report: { messageId: string; problem: Error | null }) => void;
}

interface QueuedMutation {
  id: string;
  kind: 'add' | 'set' | 'update' | 'delete';
  collection: string;
  docId?: string;
  payload?: Record<string, unknown>;
  merge?: boolean;
  baseUpdateTime?: string;
  createdAt: string;
}

class MemoryStorageFallback implements AsyncStorageLike {
  private map = new Map<string, string>();
  async getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  async setItem(key: string, value: string) {
    this.map.set(key, value);
  }
  async removeItem(key: string) {
    this.map.delete(key);
  }
}

function isTransientError(err: unknown): boolean {
  if (err instanceof NexaIdError) return err.status === 502 || err.status === 503 || err.status === 504;
  const msg = err instanceof Error ? err.message : String(err);
  return /Network request failed|Failed to fetch|fetch failed|ECONNREFUSED|ENOTFOUND|timeout|503|502|504/i.test(msg);
}

/** An answer of the server that says no. `status` is the HTTP status. */
/** A stored file. `metadata` holds your own fields. */
export interface StoredFile { id: string; name: string; path: string; sizeBytes: number; contentType: string; updatedAt: string; metadata?: Record<string, string> }

export class NexaIdError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'NexaIdError';
    this.status = status;
  }
}

export interface NexaDocument { id: string; data: Record<string, unknown>; createTime?: string; updateTime?: string }

/** The payload of a token. React Native does not have atob everywhere. */
function readToken(token: string): { iat: number; exp: number } | null {
  try {
    const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    let bits = '';
    for (const c of token.split('.')[1]) bits += abc.indexOf(c).toString(2).padStart(6, '0');
    let text = '';
    for (let i = 0; i + 8 <= bits.length; i += 8) text += String.fromCharCode(parseInt(bits.slice(i, i + 8), 2));
    return JSON.parse(text);
  } catch {
    return null;
  }
}
// Leaving the list of phones and reporting a tap also work when the sign-in has ended by itself.
const NO_TOKEN_NEEDED = /^\/auth\/(refresh|sign|forgot|reset|verify|resend|send-otp|nexa\/|google\/)|^\/messaging\/(devices\/[^/]+|messages\/[^/]+\/opened)$/;

/** Keep it until the app is opened again with the answer. */
export interface NexaSignInStart {
  url: string;
  state: string;
  verifier: string;
  link: boolean;
}

export interface RnPaymentOrder { id: string; status: 'created' | 'paid' | 'partially_refunded' | 'refunded'; amount: number; refunded: number; lastError?: string; checkoutUrl?: string }

export interface RnPushDevice { id: string; packageName: string; language: string | null; appVersion: string | null; topics: string[]; createdAt: string; lastSeenAt: string }

interface PushTap { id: string; deviceId: string; at: number }

export class NexaIdReactNativeClient {
  public readonly config: ReactNativeNexaConfig;
  private readonly storage: AsyncStorageLike;
  private readonly baseUrl: string;
  private readonly queueKey: string;
  private readonly maxRetries: number;
  private idToken: string | null = null;
  private refreshToken: string | null = null;
  private unsubscribeNetInfo: (() => void) | null = null;
  private tokenEndsAt = Infinity;
  private refreshing: Promise<unknown> | null = null;
  private flushing: Promise<{ flushed: number; conflicts: number; failed: number; remaining: number }> | null = null;

  constructor(config: ReactNativeNexaConfig) {
    this.config = config;
    this.storage = config.storage || new MemoryStorageFallback();
    this.baseUrl = (config.baseUrl || 'https://nexaid.nexasoft.co.in').replace(/\/+$/, '');
    this.queueKey = `nexaid:rn:queue:${config.projectId}`;
    this.maxRetries = Math.max(0, Math.min(5, config.maxRetries ?? 2));

    if (config.netInfo) {
      this.unsubscribeNetInfo = config.netInfo.addEventListener((state) => {
        if (state.isConnected) {
          void this.flushOfflineQueue();
        }
      });
    }
  }

  setTokens(idToken: string | null, refreshToken: string | null, fresh = false) {
    this.idToken = idToken;
    this.refreshToken = refreshToken;
    const t = idToken ? readToken(idToken) : null;
    const life = t ? (t.exp - t.iat) * 1000 : 0;
    // A token that was just made is judged by its lifetime, so a wrong clock on the phone does not matter.
    this.tokenEndsAt = t ? Date.now() + (fresh ? life : Math.min(life, t.exp * 1000 - Date.now())) - Math.min(60_000, life / 2) : Infinity;
    if (this.config.persistSession) {
      const key = `nexaid:rn:session:${this.config.projectId}`;
      void (idToken ? this.storage.setItem(key, JSON.stringify({ idToken, refreshToken })) : this.storage.removeItem(key)).catch(() => {});
    }
  }

  /** With `persistSession`: signs in the user of the last start. False when there is none. */
  async restoreSession(): Promise<boolean> {
    const raw = await this.storage.getItem(`nexaid:rn:session:${this.config.projectId}`);
    if (!raw) return false;
    try {
      const { idToken, refreshToken } = JSON.parse(raw);
      this.setTokens(idToken, refreshToken);
      return true;
    } catch {
      return false;
    }
  }

  get isSignedIn(): boolean {
    return this.idToken !== null;
  }

  private appHeaders(): Record<string, string> {
    const a = this.config.app || {};
    return {
      ...(a.androidPackage ? { 'x-android-package': a.androidPackage } : {}),
      ...(a.androidCertSha1 ? { 'x-android-cert': a.androidCertSha1 } : {}),
      ...(a.iosBundleId ? { 'x-ios-bundle-identifier': a.iosBundleId } : {}),
    };
  }

  /** ID tokens live for a short time; a new one is fetched shortly before the end. */
  private async renewIfNeeded(): Promise<void> {
    if (!this.idToken || !this.refreshToken || Date.now() < this.tokenEndsAt) return;
    this.refreshing ||= this.refreshSession().finally(() => {
      this.refreshing = null;
    });
    await this.refreshing;
  }

  dispose() {
    this.unsubscribeNetInfo?.();
    this.unsubscribeNetInfo = null;
  }

  async request<T>(path: string, init?: RequestInit): Promise<T> {
    if (!NO_TOKEN_NEEDED.test(path)) await this.renewIfNeeded();
    const isIdempotent = !init?.method || init.method.toUpperCase() === 'GET';
    const attempts = isIdempotent ? this.maxRetries + 1 : 1;
    let lastError: unknown;

    for (let i = 0; i < attempts; i++) {
      try {
        const res = await fetch(
          `${this.baseUrl}/v1/projects/${encodeURIComponent(this.config.projectId)}${path}`,
          {
            ...init,
            headers: {
              'Content-Type': 'application/json',
              'x-nexaid-api-key': this.config.apiKey,
              ...this.appHeaders(),
              ...(this.idToken ? { Authorization: `Bearer ${this.idToken}` } : {}),
              ...(init?.headers || {}),
            },
          }
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg =
            (data as { error?: { message?: string } | string })?.error &&
            typeof (data as { error?: { message?: string } }).error === 'object'
              ? (data as { error: { message?: string } }).error.message
              : (data as { error?: string }).error;
          throw new NexaIdError(msg || `NexaID error ${res.status}`, res.status);
        }
        return data as T;
      } catch (err) {
        lastError = err;
        if (i + 1 < attempts && isTransientError(err)) {
          await new Promise((r) => setTimeout(r, 200 * 2 ** i));
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  }

  private async readQueue(): Promise<QueuedMutation[]> {
    const raw = await this.storage.getItem(this.queueKey);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as QueuedMutation[]) : [];
    } catch {
      return [];
    }
  }

  private async writeQueue(items: QueuedMutation[]): Promise<void> {
    await this.storage.setItem(this.queueKey, JSON.stringify(items));
  }

  private cacheKey(collection: string): string {
    return `nexaid:rn:col:${this.config.projectId}:${collection}`;
  }

  async signUp(email: string, password: string, displayName?: string) {
    const res = await this.request<{ uid: string; idToken: string; refreshToken?: string }>('/auth/signup', {
      method: 'POST',
      body: JSON.stringify({ email, password, displayName, acceptTerms: true }),
    });
    this.setTokens(res.idToken, res.refreshToken || null, true);
    return res;
  }

  async signIn(email: string, password: string, totpCode?: string) {
    const res = await this.request<{ uid: string; idToken: string; refreshToken?: string }>('/auth/signin', {
      method: 'POST',
      body: JSON.stringify({ email, password, totpCode }),
    });
    this.setTokens(res.idToken, res.refreshToken || null, true);
    return res;
  }

  async refreshSession() {
    if (!this.refreshToken) throw new Error('No refresh token available');
    const res = await this.request<{ idToken: string; refreshToken: string }>('/auth/refresh', {
      method: 'POST',
      body: JSON.stringify({ refreshToken: this.refreshToken }),
    });
    this.setTokens(res.idToken, res.refreshToken, true);
    return res;
  }

  private async signInWith(path: string, body: Record<string, unknown>) {
    const res = await this.request<{ uid: string; idToken: string; refreshToken?: string }>(path, { method: 'POST', body: JSON.stringify(body) });
    this.setTokens(res.idToken, res.refreshToken || null, true);
    return res;
  }
  /** Turn "Anonymous Guest" on in the console first. */
  signInAnonymously() {
    return this.signInWith('/auth/signin-anonymously', {});
  }
  sendPhoneCode(phoneNumber: string) {
    return this.request<{ sent: boolean }>('/auth/send-otp', { method: 'POST', body: JSON.stringify({ phoneNumber }) });
  }
  signInWithPhoneCode(phoneNumber: string, otp: string, displayName?: string) {
    return this.signInWith('/auth/verify-otp', { phoneNumber, otp, displayName });
  }
  /**
   * Sign in with a Nexa account. Open `url` in the browser, and give the address your app is opened with to
   * finishNexaSignIn. `redirectUri` starts with your package name or bundle id: com.example.app://nexa
   * With `link` the Nexa account is linked to the user who is signed in now.
   */
  beginNexaSignIn(redirectUri: string, link = false): Promise<NexaSignInStart> {
    return this.beginOutside('nexa', redirectUri, link);
  }
  finishNexaSignIn(callbackUrl: string, start: NexaSignInStart) {
    return this.finishOutside('nexa', callbackUrl, start);
  }
  /** The same with a Google account: com.example.app://google */
  beginGoogleSignIn(redirectUri: string, link = false): Promise<NexaSignInStart> {
    return this.beginOutside('google', redirectUri, link);
  }
  finishGoogleSignIn(callbackUrl: string, start: NexaSignInStart) {
    return this.finishOutside('google', callbackUrl, start);
  }
  private async beginOutside(way: 'nexa' | 'google', redirectUri: string, link: boolean): Promise<NexaSignInStart> {
    if (link) await this.renewIfNeeded();
    const s = await this.request<NexaSignInStart>(`/auth/${way}/begin`, { method: 'POST', body: JSON.stringify({ redirectUri, link }) });
    return { url: s.url, state: s.state, verifier: s.verifier, link };
  }
  private async finishOutside(way: 'nexa' | 'google', callbackUrl: string, start: NexaSignInStart) {
    // React Native has no complete URL class.
    const value = (name: string) => decodeURIComponent(new RegExp(`[?&]${name}=([^&#]*)`).exec(callbackUrl)?.[1] || '');
    if (value(`${way}_state`) !== start.state) throw new Error('This is not the sign-in that was started');
    if (!value(`${way}_code`)) throw new Error(value(`${way}_error`) || 'SIGN_IN_FAILED');
    if (start.link) await this.renewIfNeeded();
    const res = await this.request<{ uid: string; idToken?: string; refreshToken?: string; linked?: boolean; isNewUser?: boolean }>(`/auth/${way}/finish`, {
      method: 'POST',
      body: JSON.stringify({ code: value(`${way}_code`), verifier: start.verifier }),
    });
    if (res.idToken) this.setTokens(res.idToken, res.refreshToken || null, true);
    return res;
  }
  sendPasswordReset(email: string) {
    return this.request<Record<string, unknown>>('/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) });
  }
  getUser() {
    return this.request<{ user: Record<string, unknown>; claims: Record<string, unknown> }>('/auth/user');
  }
  async signOut(): Promise<void> {
    await this.unregisterPushDevice().catch(() => {});
    try {
      if (this.idToken) await this.request('/auth/signout', { method: 'POST' });
    } catch {
      // Without a connection the app is signed out all the same.
    }
    this.setTokens(null, null);
  }

  private docPath(collection: string, docId?: string): string {
    return `/databases/default/documents/${encodeURIComponent(collection)}${docId === undefined ? '' : `/${encodeURIComponent(docId)}`}`;
  }
  /** For subcollections, `collection` is a path such as "posts/p1/comments". */
  getDoc(collection: string, docId: string) {
    return this.request<NexaDocument>(this.docPath(collection, docId));
  }
  addDoc(collection: string, data: Record<string, unknown>) {
    return this.request<NexaDocument>(this.docPath(collection), { method: 'POST', body: JSON.stringify(data) });
  }
  updateDoc(collection: string, docId: string, data: Record<string, unknown>) {
    return this.request<NexaDocument>(this.docPath(collection, docId), { method: 'PATCH', body: JSON.stringify(data) });
  }
  deleteDoc(collection: string, docId: string) {
    return this.request<Record<string, unknown>>(this.docPath(collection, docId), { method: 'DELETE' });
  }
  commitBatch(writes: Array<{ type: 'create' | 'set' | 'update' | 'delete'; collection: string; docId: string; data?: Record<string, unknown>; merge?: boolean }>) {
    return this.request<{ committed: boolean }>('/databases/default:commit', { method: 'POST', body: JSON.stringify({ writes }) });
  }

  readRealtime() {
    return this.request<{ data: Record<string, unknown> }>('/rtdb');
  }
  mergeRealtime(patch: Record<string, unknown>) {
    return this.request<{ data: Record<string, unknown> }>('/rtdb', { method: 'PUT', body: JSON.stringify(patch) });
  }
  /** The files the user may see, or only those in a folder, such as `user/abc`. */
  listFiles(folder?: string) {
    return this.request<{ files: StoredFile[] }>(`/storage${folder ? `?prefix=${encodeURIComponent(folder)}` : ''}`);
  }
  uploadBase64(name: string, contentBase64: string, contentType = 'application/octet-stream', metadata?: Record<string, string>) {
    return this.request<{ file: StoredFile }>('/storage', { method: 'POST', body: JSON.stringify({ name, contentBase64, contentType, metadata }) });
  }
  /**
   * Changes the content type or your own fields of a file. What you leave out stays; `metadata` takes the place of all your
   * own fields. This and `deleteFile` need storage rules made for Firebase (`service firebase.storage`).
   */
  updateFileMetadata(fileId: string, change: { metadata?: Record<string, string>; contentType?: string }) {
    return this.request<{ file: StoredFile }>(`/storage/${encodeURIComponent(fileId)}`, { method: 'PATCH', body: JSON.stringify(change) });
  }
  deleteFile(fileId: string) {
    return this.request<{ deleted: boolean }>(`/storage/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
  }
  getDownloadUrl(fileId: string) {
    return this.request<{ signedUrl: string; expiresAt: string }>(`/storage/${encodeURIComponent(fileId)}/signed-url`);
  }
  getRemoteConfig(userId?: string) {
    return this.request<{ parameters: Record<string, string> }>(`/remote-config${userId ? `?userId=${encodeURIComponent(userId)}` : ''}`);
  }
  /** Asks an AI model with a key that stays on the server (Console > Credentials > AI provider keys). */
  generateAI(keyName: string, prompt: string) {
    return this.request<{ text: string; model: string }>(`/ai/${encodeURIComponent(keyName)}/generate`, { method: 'POST', body: JSON.stringify({ prompt }) });
  }

  async runQuery(querySpec: {
    collection: string;
    where?: Array<{ field: string; op: string; value: unknown }>;
    orderBy?: Array<{ field: string; direction?: 'asc' | 'desc' }>;
    limit?: number;
    startAfter?: string;
  }) {
    try {
      const res = await this.request<{
        documents: Array<{ id: string; data: Record<string, unknown>; updateTime?: string }>;
        nextPageToken: string | null;
        totalMatched: number;
      }>('/databases/default:runQuery', {
        method: 'POST',
        body: JSON.stringify(querySpec),
      });
      if (!querySpec.where || querySpec.where.length === 0) {
        await this.storage.setItem(this.cacheKey(querySpec.collection), JSON.stringify(res.documents));
      }
      return { ...res, fromCache: false };
    } catch (err) {
      if (isTransientError(err)) {
        const cachedRaw = await this.storage.getItem(this.cacheKey(querySpec.collection));
        if (cachedRaw) {
          const docs = JSON.parse(cachedRaw) as Array<{ id: string; data: Record<string, unknown> }>;
          return { documents: docs, nextPageToken: null, totalMatched: docs.length, fromCache: true };
        }
      }
      throw err;
    }
  }

  async setDoc(
    collection: string,
    docId: string,
    payload: Record<string, unknown>,
    opts?: { merge?: boolean; baseUpdateTime?: string }
  ) {
    try {
      return await this.request<{ id: string; data: Record<string, unknown>; updateTime: string }>(
        `/databases/default/documents/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}${
          opts?.merge ? '?merge=true' : ''
        }`,
        {
          method: 'PUT',
          body: JSON.stringify(payload),
        }
      );
    } catch (err) {
      if (isTransientError(err)) {
        const q = await this.readQueue();
        q.push({
          id: `rn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          kind: 'set',
          collection,
          docId,
          payload,
          merge: opts?.merge,
          baseUpdateTime: opts?.baseUpdateTime,
          createdAt: new Date().toISOString(),
        });
        await this.writeQueue(q);
        return { id: docId, data: payload, updateTime: new Date().toISOString(), queuedOffline: true };
      }
      throw err;
    }
  }

  /** Sends the writes made without a connection. `failed` counts writes the server refused, for example by its rules; they are dropped. */
  flushOfflineQueue() {
    this.flushing ||= this.flushNow().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async flushNow(): Promise<{ flushed: number; conflicts: number; failed: number; remaining: number }> {
    const queue = await this.readQueue();
    const remaining: QueuedMutation[] = [];
    let flushed = 0;
    let conflicts = 0;
    let failed = 0;

    for (let idx = 0; idx < queue.length; idx++) {
      const op = queue[idx];
      try {
        if (op.baseUpdateTime && this.config.conflictStrategy === 'server-wins' && op.docId) {
          await this.request('/databases/default:commit', {
            method: 'POST',
            body: JSON.stringify({
              writes: [
                {
                  type: 'set',
                  collection: op.collection,
                  docId: op.docId,
                  data: op.payload || {},
                  merge: op.merge,
                  precondition: { updateTime: op.baseUpdateTime },
                },
              ],
            }),
          });
        } else if (op.kind === 'set' && op.docId) {
          await this.request(
            `/databases/default/documents/${encodeURIComponent(op.collection)}/${encodeURIComponent(op.docId)}${
              op.merge ? '?merge=true' : ''
            }`,
            { method: 'PUT', body: JSON.stringify(op.payload || {}) }
          );
        } else if (op.kind === 'add') {
          await this.request(`/databases/default/documents/${encodeURIComponent(op.collection)}`, {
            method: 'POST',
            body: JSON.stringify(op.payload || {}),
          });
        } else if (op.kind === 'delete' && op.docId) {
          await this.request(
            `/databases/default/documents/${encodeURIComponent(op.collection)}/${encodeURIComponent(op.docId)}`,
            { method: 'DELETE' }
          );
        }
        flushed += 1;
      } catch (err) {
        if (isTransientError(err)) {
          remaining.push(...queue.slice(idx));
          break;
        }
        if (/TRANSACTION_CONFLICT|PRECONDITION_FAILED/i.test(String(err))) {
          conflicts += 1;
        } else {
          failed += 1;
        }
      }
    }

    // Writes that were queued while this ran stay in the queue.
    const late = (await this.readQueue()).filter((op) => !queue.some((q) => q.id === op.id));
    await this.writeQueue([...remaining, ...late]);
    return { flushed, conflicts, failed, remaining: remaining.length + late.length };
  }

  onSnapshot(
    collection: string,
    onNext: (snapshot: Record<string, unknown>) => void,
    opts?: { where?: Array<{ field: string; op: string; value: unknown }>; limit?: number; onError?: (err: Error) => void }
  ): () => void {
    const wsBase = this.baseUrl.replace(/^http/, 'ws');
    const subId = `rn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    let closed = false;
    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const connect = () => {
      void this.renewIfNeeded().catch(() => {}).then(open);
    };
    // React Native's WebSocket takes headers as a third value; browsers and Node do not.
    const WithHeaders = WebSocket as unknown as new (url: string, protocols?: string[], options?: { headers: Record<string, string> }) => WebSocket;
    const open = () => {
      if (closed) return;
      const tokenQ = this.idToken ? `&token=${encodeURIComponent(this.idToken)}` : '';
      const headers = this.appHeaders();
      const url = `${wsBase}/v1/projects/${encodeURIComponent(this.config.projectId)}/realtime/ws?key=${encodeURIComponent(this.config.apiKey)}${tokenQ}`;
      ws = Object.keys(headers).length ? new WithHeaders(url, [], { headers }) : new WebSocket(url);
      ws.onopen = () => {
        attempt = 0;
        ws?.send(
          JSON.stringify({
            type: 'subscribe_collection',
            subscriptionId: subId,
            collection,
            ...(opts?.where ? { where: opts.where } : {}),
            ...(opts?.limit ? { limit: opts.limit } : {}),
          })
        );
        void this.flushOfflineQueue();
      };
      ws.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
          if (parsed.type === 'snapshot' && parsed.subscriptionId === subId) {
            onNext(parsed);
          } else if (parsed.type === 'snapshot_error' && parsed.subscriptionId === subId) {
            opts?.onError?.(new Error(String(parsed.message || parsed.code)));
          }
        } catch {
          // ignore
        }
      };
      ws.onclose = () => {
        if (closed) return;
        retryTimer = setTimeout(connect, Math.min(15_000, 300 * 2 ** attempt++));
      };
    };

    connect();
    return () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      ws?.close();
    };
  }

  invokeFunction(name: string, payload?: Record<string, unknown>) {
    return this.request<{ statusCode: number; durationMs: number; output: unknown; logs: string[] }>(
      `/functions/${encodeURIComponent(name)}`,
      { method: 'POST', body: JSON.stringify({ payload: payload || {} }) }
    );
  }

  // --- Push messages (Android) ---------------------------------------------------------------------

  private pushKey(): string {
    return `nexaid:rn:push:${this.config.projectId}`;
  }
  private async pushDeviceId(): Promise<string> {
    const id = await this.storage.getItem(this.pushKey());
    if (!id) throw new Error('Call registerPushDevice first');
    return id;
  }
  /**
   * Call it after sign-in, at every start and whenever Firebase gives a new token. `token` is the FCM token, for example from
   * @react-native-firebase/messaging or getDevicePushTokenAsync of expo-notifications. Messages to iOS apps are not available yet.
   */
  async registerPushDevice(device: { token?: string; installationId?: string; packageName?: string; language?: string; appVersion?: string }): Promise<RnPushDevice> {
    const packageName = device.packageName || this.config.app?.androidPackage;
    if (!packageName) throw new Error('Set app.androidPackage in the configuration, or send packageName');
    const known = await this.storage.getItem(this.pushKey());
    const { device: saved } = await this.request<{ device: RnPushDevice }>('/messaging/devices', { method: 'POST', body: JSON.stringify({ ...device, packageName, ...(known ? { deviceId: known } : {}) }) });
    await this.storage.setItem(this.pushKey(), saved.id);
    void this.reportTaps();
    return saved;
  }
  /** signOut does this by itself. */
  async unregisterPushDevice(): Promise<void> {
    const id = await this.storage.getItem(this.pushKey());
    if (!id) return;
    await this.storage.removeItem(this.pushKey());
    if (this.idToken) await this.request(`/messaging/devices/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }
  async subscribeToTopics(topics: string[]): Promise<RnPushDevice> {
    return (await this.request<{ device: RnPushDevice }>(`/messaging/devices/${encodeURIComponent(await this.pushDeviceId())}/topics`, { method: 'POST', body: JSON.stringify({ topics }) })).device;
  }
  async unsubscribeFromTopic(topic: string): Promise<RnPushDevice> {
    return (await this.request<{ device: RnPushDevice }>(`/messaging/devices/${encodeURIComponent(await this.pushDeviceId())}/topics/${encodeURIComponent(topic)}`, { method: 'DELETE' })).device;
  }
  /**
   * Call it with the data of the message a person tapped. It counts the tap and gives you the link to open at once, or null.
   * The tap is saved first and then reported in the background. After a failure it is tried again: after 2 and 10 seconds,
   * with the next tap and with the next registerPushDevice, for 7 days. `onPushOpenedReport` in the configuration tells you.
   */
  async reportPushOpened(data: Record<string, unknown> | undefined): Promise<string | null> {
    const id = data?.nexa_message_id;
    const link = typeof data?.nexa_link === 'string' ? data.nexa_link : null;
    if (typeof id !== 'string') return link;
    try {
      const deviceId = await this.storage.getItem(this.pushKey());
      if (deviceId) {
        await this.changeTaps((all) => [...all.filter((t) => t.id !== id).slice(-49), { id, deviceId, at: Date.now() }]);
        void this.reportTaps();
      }
    } catch (err) {
      // Counting must never stop the person from getting where they want to go.
      this.config.onPushOpenedReport?.({ messageId: id, problem: err instanceof Error ? err : new Error(String(err)) });
    }
    return link;
  }

  private tapsChange: Promise<unknown> = Promise.resolve();
  private tapsReport: Promise<void> | null = null;
  private async taps(): Promise<PushTap[]> {
    try {
      const all = JSON.parse((await this.storage.getItem(`${this.pushKey()}:taps`)) || '[]');
      return Array.isArray(all) ? all : [];
    } catch {
      return [];
    }
  }
  /** One change after the other: the storage of React Native has no transactions. */
  private changeTaps(next: (all: PushTap[]) => PushTap[]): Promise<void> {
    const work = this.tapsChange.then(async () => this.storage.setItem(`${this.pushKey()}:taps`, JSON.stringify(next(await this.taps()))));
    this.tapsChange = work.catch(() => {});
    return work;
  }
  private reportTaps(): Promise<void> {
    return (this.tapsReport ||= (async () => {
      for (const pause of [0, 2_000, 10_000]) {
        if (!(await this.taps()).length) return;
        if (pause) await new Promise((r) => setTimeout(r, pause));
        for (const tap of await this.taps()) {
          let problem: Error | null = null;
          try {
            await this.request(`/messaging/messages/${encodeURIComponent(tap.id)}/opened`, { method: 'POST', body: JSON.stringify({ deviceId: tap.deviceId }) });
          } catch (err) {
            problem = err instanceof Error ? err : new Error(String(err));
          }
          // No again would stay no. 401: signed out for the moment.
          const refused = problem instanceof NexaIdError && problem.status >= 400 && problem.status < 500 && ![401, 408, 429].includes(problem.status);
          if (!problem || refused || Date.now() - tap.at > 7 * 86_400_000) await this.changeTaps((all) => all.filter((t) => t.id !== tap.id));
          this.config.onPushOpenedReport?.({ messageId: tap.id, problem });
        }
      }
    })().catch(() => {}).finally(() => { this.tapsReport = null; }));
  }

  // --- Payments, invoices, privacy ---------------------------------------------------------------

  /** Prices from Console > Payments, in paise. */
  getPrices() {
    return this.request<{ prices: Array<{ id: string; name: string; amount: number }> }>('/payments/prices').then((r) => r.prices);
  }

  /** Open checkoutUrl with Linking.openURL. returnUrl, such as com.example.app://paid, brings the person back; then call confirmOrder. */
  createOrder(order: { items: Array<{ id: string; quantity?: number }>; returnUrl?: string; customer?: { phone?: string; email?: string }; notes?: Record<string, string>; provider?: 'razorpay' | 'cashfree'; requestId?: string }) {
    return this.request<{ order: RnPaymentOrder }>('/payments/orders', { method: 'POST', body: JSON.stringify(order) }).then((r) => r.order);
  }

  /** Asks the payment provider whether the order is paid. */
  confirmOrder(orderId: string) {
    return this.request<{ order: RnPaymentOrder }>(`/payments/orders/${encodeURIComponent(orderId)}/confirm`, { method: 'POST', body: '{}' }).then((r) => r.order);
  }

  listOrders() {
    return this.request<{ orders: RnPaymentOrder[]; next: string | null }>('/payments/orders');
  }

  listInvoices() {
    return this.request<{ invoices: Array<{ id: string; number: string; date: string; status: string; totals: { total: number } }>; next: string | null }>('/invoices');
  }

  /** An address that opens the PDF for 15 minutes. */
  getInvoicePdfUrl(invoiceId: string) {
    return this.request<{ url: string; expiresAt: string }>(`/invoices/${encodeURIComponent(invoiceId)}/link`).then((r) => r.url);
  }

  /** Grievance contact, privacy policy and what people are asked. */
  getPrivacyInfo() {
    return this.request<{ grievance: Record<string, string> | null; policyUrl: string | null; purposes: Array<{ id: string; title: string; text: string; version: number }> }>('/privacy');
  }

  getConsents() {
    return this.request<{ consents: Array<{ purpose: string; version: number; granted: boolean; answered: boolean }>; history: unknown[] }>('/privacy/consents');
  }

  /** version is the version of the text the person saw. */
  setConsent(purpose: string, granted: boolean, version: number) {
    return this.request<{ consents: Array<{ purpose: string; version: number; granted: boolean; answered: boolean }> }>('/privacy/consents', { method: 'POST', body: JSON.stringify({ purpose, granted, version }) });
  }

  exportMyData() {
    return this.request<Record<string, unknown>>('/privacy/export');
  }

  /** Deletes the account and all data of the user. This cannot be undone. */
  async eraseMyData() {
    const done = await this.request<{ erasedAt: string }>('/privacy/erase', { method: 'POST', body: JSON.stringify({ confirm: 'DELETE' }) });
    await this.signOut().catch(() => {});
    return done;
  }
}
