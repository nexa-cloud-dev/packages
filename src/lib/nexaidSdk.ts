import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import type {
  AuthSecurityEvent,
  AuthSessionRecord,
  AuthUser,
  PasskeyCredentialMeta,
} from '../types/sdk';

export interface NexaidSdkConfig {
  projectId: string;
  apiKey: string;
  baseUrl?: string;
  enableOfflinePersistence?: boolean;
}

export interface NexaidAuthResult {
  localId: string;
  uid?: string;
  email: string;
  username?: string;
  displayName: string;
  status?: string;
  emailVerified?: boolean;
  customClaims?: Record<string, unknown>;
  idToken: string;
  accessToken?: string;
  refreshToken?: string;
  sessionId?: string;
  emailVerificationSent?: boolean;
  previewVerificationOtp?: string;
  previewVerificationLink?: string;
  expiresIn?: string;
}

export type WhereOp =
  | '=='
  | '!='
  | '<'
  | '<='
  | '>'
  | '>='
  | 'in'
  | 'not-in'
  | 'array-contains'
  | 'array-contains-any'
  | 'startsWith';

export interface QueryWhereFilter {
  field: string;
  op: WhereOp;
  value: unknown;
}

export interface QueryOrderSpec {
  field: string;
  direction?: 'asc' | 'desc';
}

export interface QuerySpec {
  collection: string;
  where?: QueryWhereFilter[];
  orderBy?: QueryOrderSpec[];
  limit?: number;
  offset?: number;
  startAfter?: string;
  select?: string[];
}

export interface DocSnapshot {
  id: string;
  name?: string;
  fields: Record<string, { type: string; value: unknown }>;
  data: Record<string, unknown>;
  createTime: string;
  updateTime?: string;
}

export interface CollectionSnapshot {
  collection: string;
  docs: DocSnapshot[];
  changes: Array<{ type: 'added' | 'modified' | 'removed'; doc: DocSnapshot }>;
  fromCache: boolean;
  hasPendingWrites: boolean;
  timestamp: string;
}

export interface OfflineQueuedWrite {
  id: string;
  kind: 'add' | 'set' | 'update' | 'delete';
  collection: string;
  docId?: string;
  payload?: Record<string, unknown>;
  merge?: boolean;
  baseUpdateTime?: string;
  createdAt: string;
}

export function increment(delta: number) {
  return { __nexaidTransform: 'increment' as const, value: delta };
}

export function serverTimestamp() {
  return { __nexaidTransform: 'serverTimestamp' as const };
}

export function arrayUnion(...elements: unknown[]) {
  return { __nexaidTransform: 'arrayUnion' as const, value: elements };
}

export function arrayRemove(...elements: unknown[]) {
  return { __nexaidTransform: 'arrayRemove' as const, value: elements };
}

export function where(field: string, op: WhereOp, value: unknown): { _t: 'where'; clause: QueryWhereFilter } {
  return { _t: 'where', clause: { field, op, value } };
}

export function orderBy(field: string, direction: 'asc' | 'desc' = 'asc'): { _t: 'orderBy'; clause: QueryOrderSpec } {
  return { _t: 'orderBy', clause: { field, direction } };
}

export function limit(count: number): { _t: 'limit'; value: number } {
  return { _t: 'limit', value: count };
}

export function startAfter(pageToken: string): { _t: 'startAfter'; value: string } {
  return { _t: 'startAfter', value: pageToken };
}

export function select(...fields: string[]): { _t: 'select'; value: string[] } {
  return { _t: 'select', value: fields };
}

export type QueryConstraint =
  | ReturnType<typeof where>
  | ReturnType<typeof orderBy>
  | ReturnType<typeof limit>
  | ReturnType<typeof startAfter>
  | ReturnType<typeof select>;

export function query(collection: string, ...constraints: QueryConstraint[]): QuerySpec {
  const spec: QuerySpec = { collection, where: [], orderBy: [] };
  for (const c of constraints) {
    if (c._t === 'where') spec.where!.push(c.clause);
    else if (c._t === 'orderBy') spec.orderBy!.push(c.clause);
    else if (c._t === 'limit') spec.limit = c.value;
    else if (c._t === 'startAfter') spec.startAfter = c.value;
    else if (c._t === 'select') spec.select = c.value;
  }
  return spec;
}

/**
 * Offline-First Persistence Engine backed by browser IndexedDB with automatic
 * memory fallback in Node.js/SSR environments.
 */
class NexaidOfflineStore {
  private readonly dbName: string;
  private memoryCache = new Map<string, DocSnapshot[]>();
  private memoryQueue: OfflineQueuedWrite[] = [];
  private dbPromise: Promise<IDBDatabase | null> | null = null;

  constructor(projectId: string) {
    this.dbName = `nexaid_offline_${projectId}`;
  }

  private openIdb(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(this.dbName, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('collections')) {
            db.createObjectStore('collections', { keyPath: 'collection' });
          }
          if (!db.objectStoreNames.contains('mutation_queue')) {
            db.createObjectStore('mutation_queue', { keyPath: 'id' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return this.dbPromise;
  }

  async putCollectionCache(collection: string, docs: DocSnapshot[]): Promise<void> {
    this.memoryCache.set(collection, docs);
    const db = await this.openIdb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction('collections', 'readwrite');
        tx.objectStore('collections').put({ collection, docs, updatedAt: Date.now() });
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async getCollectionCache(collection: string): Promise<DocSnapshot[] | null> {
    if (this.memoryCache.has(collection)) {
      return this.memoryCache.get(collection)!;
    }
    const db = await this.openIdb();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction('collections', 'readonly');
        const req = tx.objectStore('collections').get(collection);
        req.onsuccess = () => {
          const docs = (req.result?.docs as DocSnapshot[] | undefined) || null;
          if (docs) this.memoryCache.set(collection, docs);
          resolve(docs);
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async enqueueWrite(write: OfflineQueuedWrite): Promise<void> {
    this.memoryQueue.push(write);
    const db = await this.openIdb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction('mutation_queue', 'readwrite');
        tx.objectStore('mutation_queue').put(write);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async listQueuedWrites(): Promise<OfflineQueuedWrite[]> {
    const db = await this.openIdb();
    if (!db) return [...this.memoryQueue];
    return new Promise((resolve) => {
      try {
        const tx = db.transaction('mutation_queue', 'readonly');
        const req = tx.objectStore('mutation_queue').getAll();
        req.onsuccess = () => {
          const items = (req.result as OfflineQueuedWrite[]) || [];
          this.memoryQueue = items;
          resolve(items);
        };
        req.onerror = () => resolve([...this.memoryQueue]);
      } catch {
        resolve([...this.memoryQueue]);
      }
    });
  }

  async removeQueuedWrite(id: string): Promise<void> {
    this.memoryQueue = this.memoryQueue.filter((w) => w.id !== id);
    const db = await this.openIdb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction('mutation_queue', 'readwrite');
        tx.objectStore('mutation_queue').delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  pendingCount(): number {
    return this.memoryQueue.length;
  }
}

export interface NexaidAppInstance {
  config: Required<NexaidSdkConfig>;
  setIdToken: (token: string | null) => void;
  getIdToken: () => string | null;
  setRefreshToken: (token: string | null) => void;
  getRefreshToken: () => string | null;
  request: <T>(path: string, init?: RequestInit & { raw?: boolean }) => Promise<T>;
  offlineStore: NexaidOfflineStore;
  enableOfflinePersistence: (enabled?: boolean) => void;
  isOfflinePersistenceEnabled: () => boolean;
  /** Called when a new pair of tokens was fetched, so that an app that stores them can store the new ones. */
  onTokenRefresh: (cb: ((t: { idToken: string; refreshToken: string }) => void) | null) => void;
  /** Waits until the ID token is valid. The live listeners use it before they connect. */
  ready: () => Promise<void>;
}

/** When to fetch a new ID token: a minute before it ends. `fresh` = it was just made, so a wrong clock on this device does not matter. */
export function tokenRenewalTime(token: string, fresh: boolean, now = Date.now()): number {
  try {
    const { iat, exp } = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as { iat: number; exp: number };
    const life = (exp - iat) * 1000;
    return now + (fresh ? life : Math.min(life, exp * 1000 - now)) - Math.min(60_000, life / 2) || Infinity;
  } catch {
    return Infinity;
  }
}
/** Requests that work without a valid ID token. */
const NO_TOKEN_NEEDED = /^\/auth\/(refresh|sign|forgot|reset|verify|resend|send-otp|nexa\/|passkeys\/login)/;

/** Sends everything this app does to the local emulator (`nexaid emulators:start`). Call it right after initializeApp. */
export function connectEmulator(app: NexaidAppInstance, url = 'http://127.0.0.1:4700'): NexaidAppInstance {
  app.config.baseUrl = url.replace(/\/+$/, '');
  return app;
}

export function initializeApp(config: NexaidSdkConfig): NexaidAppInstance {
  const resolved: Required<NexaidSdkConfig> = {
    projectId: config.projectId,
    apiKey: config.apiKey,
    baseUrl: config.baseUrl || (typeof window !== 'undefined' ? window.location.origin : ''),
    enableOfflinePersistence: Boolean(config.enableOfflinePersistence),
  };

  let idToken: string | null = null;
  let refreshToken: string | null = null;
  let offlineEnabled = resolved.enableOfflinePersistence;
  const offlineStore = new NexaidOfflineStore(resolved.projectId);

  let idTokenEndsAt = Infinity;
  let refreshing: Promise<void> | null = null;
  /** ID tokens live for a short time. A new one is fetched shortly before the end, once for all waiting requests. */
  function renewIfNeeded(path: string): Promise<void> | null {
    if (!idToken || !refreshToken || Date.now() < idTokenEndsAt || NO_TOKEN_NEEDED.test(path)) return null;
    refreshing ||= request<{ idToken: string; refreshToken: string }>('/auth/refresh', { method: 'POST', body: JSON.stringify({ refreshToken }) })
      .then((r) => {
        idToken = r.idToken;
        idTokenEndsAt = tokenRenewalTime(r.idToken, true);
        refreshToken = r.refreshToken;
        onTokens?.({ idToken: r.idToken, refreshToken: r.refreshToken });
      })
      .finally(() => {
        refreshing = null;
      });
    return refreshing;
  }
  let onTokens: ((t: { idToken: string; refreshToken: string }) => void) | null = null;
  function setIdToken(t: string | null): void {
    idToken = t;
    idTokenEndsAt = t ? tokenRenewalTime(t, false) : Infinity;
  }

  async function request<T>(path: string, init?: RequestInit & { raw?: boolean }): Promise<T> {
    await renewIfNeeded(path);
    const authHeader: Record<string, string> = idToken ? { Authorization: `Bearer ${idToken}` } : {};
    const method = (init?.method || 'GET').toUpperCase();
    const maxAttempts = method === 'GET' ? 3 : 1;
    let lastError: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const res = await fetch(`${resolved.baseUrl}/v1/projects/${resolved.projectId}${path}`, {
          ...init,
          headers: {
            'Content-Type': 'application/json',
            'x-nexaid-api-key': resolved.apiKey,
            ...authHeader,
            ...(init?.headers || {}),
          },
        });
        if (init?.raw && res.ok) return res as T;
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          if (method === 'GET' && (res.status === 502 || res.status === 503 || res.status === 504) && attempt + 1 < maxAttempts) {
            await new Promise((r) => setTimeout(r, 150 * 2 ** attempt));
            continue;
          }
          throw new Error(data?.error?.message || data?.error || `Nexa ID SDK Error (${res.status})`);
        }
        return data as T;
      } catch (err) {
        lastError = err;
        if (method === 'GET' && attempt + 1 < maxAttempts && isNetworkFailure(err)) {
          await new Promise((r) => setTimeout(r, 150 * 2 ** attempt));
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  }

  return {
    config: resolved,
    setIdToken,
    onTokenRefresh: (cb) => {
      onTokens = cb;
    },
    ready: async () => {
      await renewIfNeeded('');
    },
    getIdToken: () => idToken,
    setRefreshToken: (t) => {
      refreshToken = t;
    },
    getRefreshToken: () => refreshToken,
    request,
    offlineStore,
    enableOfflinePersistence: (enabled = true) => {
      offlineEnabled = enabled;
    },
    isOfflinePersistenceEnabled: () => offlineEnabled,
  };
}

type OutsideWay = 'nexa' | 'google';
type OutsideResult = (Partial<NexaidAuthResult> & { linked?: boolean }) | { error: string } | null;

async function startOutside(app: Parameters<typeof getAuth>[0], way: OutsideWay, redirectUri: string | undefined, link: boolean): Promise<void> {
  if (typeof window === 'undefined') throw new Error(`Sign in with ${way === 'google' ? 'Google' : 'Nexa'} works in a browser`);
  const start = await app.request<{ url: string; state: string; verifier: string }>(`/auth/${way}/begin`, {
    method: 'POST',
    body: JSON.stringify({ redirectUri: redirectUri || window.location.href.split('#')[0], link }),
  });
  window.sessionStorage.setItem(`nexaid_${way}_${app.config.projectId}`, JSON.stringify({ state: start.state, verifier: start.verifier, link }));
  window.location.assign(start.url);
}

async function finishOutside(app: Parameters<typeof getAuth>[0], way: OutsideWay): Promise<OutsideResult> {
  if (typeof window === 'undefined') return null;
  const here = new URL(window.location.href);
  const [code, state, error] = [`${way}_code`, `${way}_state`, `${way}_error`].map((k) => here.searchParams.get(k));
  if (!state || (!code && !error)) return null;
  for (const k of [`${way}_code`, `${way}_state`, `${way}_error`]) here.searchParams.delete(k);
  window.history.replaceState(null, '', here.toString());
  const key = `nexaid_${way}_${app.config.projectId}`;
  const start = JSON.parse(window.sessionStorage.getItem(key) || 'null') as { state: string; verifier: string; link: boolean } | null;
  window.sessionStorage.removeItem(key);
  if (!start || start.state !== state) return { error: 'SIGN_IN_EXPIRED' };
  if (!code) return { error: error || 'SIGN_IN_FAILED' };
  try {
    const res = await app.request<Partial<NexaidAuthResult> & { linked?: boolean }>(`/auth/${way}/finish`, { method: 'POST', body: JSON.stringify({ code, verifier: start.verifier }) });
    if (res.idToken) app.setIdToken(res.idToken);
    if (res.refreshToken) app.setRefreshToken(res.refreshToken);
    return res;
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'SIGN_IN_FAILED' };
  }
}

export function getAuth(app: NexaidAppInstance) {
  return {
    signUp: async (
      email: string,
      password?: string,
      displayName?: string,
      inviteCode?: string,
      username?: string
    ) => {
      const res = await app.request<NexaidAuthResult>('/auth/signup', {
        method: 'POST',
        body: JSON.stringify({ email, password, displayName, inviteCode, username, acceptTerms: true }),
      });
      if (res.idToken) app.setIdToken(res.idToken);
      if (res.refreshToken) app.setRefreshToken(res.refreshToken);
      return res;
    },

    signIn: async (
      email: string,
      password?: string,
      totpCode?: string,
      recoveryCode?: string,
      rememberDevice = false
    ) => {
      const res = await app.request<NexaidAuthResult>('/auth/signin', {
        method: 'POST',
        body: JSON.stringify({ email, password, totpCode, recoveryCode, rememberDevice }),
      });
      if (res.idToken) app.setIdToken(res.idToken);
      if (res.refreshToken) app.setRefreshToken(res.refreshToken);
      return res;
    },

    refreshSession: async (explicitRefreshToken?: string) => {
      const tokenToUse = explicitRefreshToken || app.getRefreshToken();
      if (!tokenToUse) throw new Error('No refresh token available');
      const res = await app.request<{
        uid: string;
        email: string;
        idToken: string;
        accessToken: string;
        refreshToken: string;
        sessionId: string;
        expiresIn: string;
      }>('/auth/refresh', {
        method: 'POST',
        body: JSON.stringify({ refreshToken: tokenToUse }),
      });
      if (res.idToken) app.setIdToken(res.idToken);
      if (res.refreshToken) app.setRefreshToken(res.refreshToken);
      return res;
    },

    signOut: async () => {
      try {
        if (app.getIdToken()) {
          await app.request<{ signedOut: boolean }>('/auth/signout', { method: 'POST' });
        }
      } finally {
        app.setIdToken(null);
        app.setRefreshToken(null);
      }
    },

    logoutAll: async () => {
      const res = await app.request<{ revokedCount: number }>('/auth/logout-all', { method: 'POST' });
      app.setIdToken(null);
      app.setRefreshToken(null);
      return res;
    },

    getUser: () =>
      app.request<{ user: AuthUser; sessionId: string; claims: Record<string, unknown> }>('/auth/user'),

    updateProfile: (payload: {
      displayName?: string;
      phoneNumber?: string;
      photoUrl?: string;
      username?: string;
    }) =>
      app.request<{ user: AuthUser }>('/auth/user', {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }),

    exportMyData: () =>
      app.request<{
        exportedAt: string;
        projectId: string;
        profile: AuthUser;
        sessions: AuthSessionRecord[];
        passkeys: PasskeyCredentialMeta[];
        securityEvents: AuthSecurityEvent[];
      }>('/auth/user/export'),

    deleteAccount: async () => {
      const res = await app.request<{ deleted: boolean; status: string; revokedSessions: number }>(
        '/auth/user',
        { method: 'DELETE' }
      );
      app.setIdToken(null);
      app.setRefreshToken(null);
      return res;
    },

    verifyEmail: (payload: { token?: string; email?: string; otp?: string }) =>
      app.request<{ verified: boolean; uid: string; email: string; status: string }>(
        '/auth/verify-email',
        {
          method: 'POST',
          body: JSON.stringify(payload),
        }
      ),

    resendVerification: (email: string) =>
      app.request<{
        sent: boolean;
        delivered?: boolean;
        provider?: string;
        previewOtp?: string;
        previewLink?: string;
        message?: string;
      }>('/auth/resend-verification', {
        method: 'POST',
        body: JSON.stringify({ email }),
      }),

    forgotPassword: (email: string) =>
      app.request<{
        accepted: boolean;
        message: string;
        previewOtp?: string;
        previewLink?: string;
      }>('/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify({ email }),
      }),

    resetPassword: (payload: { token?: string; email?: string; otp?: string; newPassword: string }) =>
      app.request<{ reset: boolean; revokedSessions: number }>('/auth/reset-password', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),

    changePassword: (currentPassword: string, newPassword: string) =>
      app.request<{ changed: boolean; revokedOtherSessions: number }>('/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword }),
      }),

    enrollTotp: () =>
      app.request<{ secret: string; otpauthUri: string; backupCodes: string[] }>(
        '/auth/mfa/enroll',
        { method: 'POST' }
      ),

    verifyTotp: (code: string) =>
      app.request<{ enrolled: boolean; factor: string }>('/auth/mfa/verify', {
        method: 'POST',
        body: JSON.stringify({ code }),
      }),

    disableTotp: (code: string) =>
      app.request<{ enrolled: boolean }>('/auth/mfa/disable', {
        method: 'POST',
        body: JSON.stringify({ code }),
      }),

    regenerateRecoveryCodes: () =>
      app.request<{ backupCodes: string[] }>('/auth/mfa/recovery-codes', {
        method: 'POST',
      }),

    registerPasskey: async (name?: string) => {
      const { challengeId, options } = await app.request<{
        challengeId: string;
        options: Parameters<typeof startRegistration>[0]['optionsJSON'];
      }>('/auth/passkeys/register/options', { method: 'POST' });
      const response = await startRegistration({ optionsJSON: options });
      return app.request<{ verified: boolean; passkey: PasskeyCredentialMeta }>(
        '/auth/passkeys/register/verify',
        {
          method: 'POST',
          body: JSON.stringify({ challengeId, response, name }),
        }
      );
    },

    /**
     * Sends the browser to GitHub. Afterwards GitHub returns the user to `redirectUri` (default:
     * this page), whose domain must be in the project's Authorized Domains. Call
     * `completeRedirectSignIn()` on that page to finish.
     */
    signInWithGitHub: (redirectUri?: string) => {
      if (typeof window === 'undefined') throw new Error('signInWithGitHub works in a browser');
      const back = redirectUri || window.location.href.split('#')[0];
      window.location.assign(
        `${app.config.baseUrl}/v1/projects/${encodeURIComponent(app.config.projectId)}/auth/github/start?redirect_uri=${encodeURIComponent(back)}`
      );
    },

    /**
     * Phone sign-in: opens the NexaID-hosted page where the user gets an SMS code (sent by Google
     * Firebase). Afterwards the user returns to `redirectUri`; call `completeRedirectSignIn()` there.
     */
    signInWithPhone: (redirectUri?: string) => {
      if (typeof window === 'undefined') throw new Error('signInWithPhone works in a browser');
      const back = redirectUri || window.location.href.split('#')[0];
      window.location.assign(
        `${app.config.baseUrl}/v1/projects/${encodeURIComponent(app.config.projectId)}/auth/phone?redirect_uri=${encodeURIComponent(back)}`
      );
    },

    /**
     * Sign in with a Nexa account. Opens the Nexa page; afterwards the person returns to `redirectUri` (default: this
     * page), whose domain must be in the project's Authorized Domains. Call `completeNexaSignIn()` there.
     */
    signInWithNexa: (redirectUri?: string) => startOutside(app, 'nexa', redirectUri, false),
    /** Links a Nexa account to the user who is signed in now. Finish with `completeNexaSignIn()` as well. */
    linkWithNexa: (redirectUri?: string) => startOutside(app, 'nexa', redirectUri, true),
    /** Finishes what `signInWithNexa()` started. Null when this page was opened normally. */
    completeNexaSignIn: (): Promise<OutsideResult> => finishOutside(app, 'nexa'),
    /** Sign in with a Google account, in the same three steps as with Nexa. */
    signInWithGoogle: (redirectUri?: string) => startOutside(app, 'google', redirectUri, false),
    /** Links a Google account to the user who is signed in now. Finish with `completeGoogleSignIn()` as well. */
    linkWithGoogle: (redirectUri?: string) => startOutside(app, 'google', redirectUri, true),
    /** Finishes what `signInWithGoogle()` started. Null when this page was opened normally. */
    completeGoogleSignIn: (): Promise<OutsideResult> => finishOutside(app, 'google'),

    /** Reads the session GitHub sign-in left in the URL fragment, stores it, and cleans the URL. */
    completeRedirectSignIn: (): { uid: string; provider: string } | { error: string } | null => {
      if (typeof window === 'undefined' || !window.location.hash) return null;
      const p = new URLSearchParams(window.location.hash.slice(1));
      const clean = () => window.history.replaceState(null, '', window.location.pathname + window.location.search);
      if (p.get('error')) {
        clean();
        return { error: p.get('error') as string };
      }
      const access = p.get('access_token');
      if (!access) return null;
      app.setIdToken(access);
      const refresh = p.get('refresh_token');
      if (refresh) app.setRefreshToken(refresh);
      clean();
      return { uid: p.get('uid') || '', provider: p.get('provider') || 'github' };
    },

    signInAnonymously: async () => {
      const res = await app.request<NexaidAuthResult>('/auth/signin-anonymously', { method: 'POST', body: '{}' });
      if (res.idToken) app.setIdToken(res.idToken);
      if (res.refreshToken) app.setRefreshToken(res.refreshToken);
      return res;
    },

    signInWithPasskey: async (email?: string) => {
      const { challengeId, options } = await app.request<{
        challengeId: string;
        options: Parameters<typeof startAuthentication>[0]['optionsJSON'];
      }>('/auth/passkeys/login/options', {
        method: 'POST',
        body: JSON.stringify({ email }),
      });
      const response = await startAuthentication({ optionsJSON: options });
      const res = await app.request<NexaidAuthResult>('/auth/passkeys/login/verify', {
        method: 'POST',
        body: JSON.stringify({ challengeId, response }),
      });
      if (res.idToken) app.setIdToken(res.idToken);
      if (res.refreshToken) app.setRefreshToken(res.refreshToken);
      return res;
    },

    listPasskeys: () => app.request<{ passkeys: PasskeyCredentialMeta[] }>('/auth/passkeys'),

    deletePasskey: (passkeyId: string) =>
      app.request<{ deleted: boolean }>(`/auth/passkeys/${encodeURIComponent(passkeyId)}`, {
        method: 'DELETE',
      }),

    getSessions: () =>
      app.request<{ sessions: Array<AuthSessionRecord & { isCurrent: boolean }> }>('/auth/sessions'),

    revokeSession: (sessionId: string) =>
      app.request<{ revoked: boolean; sessionId: string }>(
        `/auth/sessions/${encodeURIComponent(sessionId)}`,
        { method: 'DELETE' }
      ),

    trustSession: (sessionId: string, trusted = true) =>
      app.request<{ sessionId: string; trusted: boolean }>(
        `/auth/sessions/${encodeURIComponent(sessionId)}/trust`,
        {
          method: 'PATCH',
          body: JSON.stringify({ trusted }),
        }
      ),

    getSecurityEvents: () =>
      app.request<{ events: AuthSecurityEvent[] }>('/auth/security-events'),

    sendOtp: (phoneNumber: string) =>
      app.request<{ sent: boolean; provider: string; expiresInSeconds: number; previewOtp?: string }>(
        '/auth/send-otp',
        {
          method: 'POST',
          body: JSON.stringify({ phoneNumber }),
        }
      ),

    verifyOtp: async (phoneNumber: string, otp: string, displayName?: string) => {
      const res = await app.request<NexaidAuthResult>('/auth/verify-otp', {
        method: 'POST',
        body: JSON.stringify({ phoneNumber, otp, displayName }),
      });
      if (res.idToken) app.setIdToken(res.idToken);
      if (res.refreshToken) app.setRefreshToken(res.refreshToken);
      return res;
    },
  };
}

function isNetworkFailure(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /Failed to fetch|NetworkError|ECONNREFUSED|ENOTFOUND|fetch failed/i.test(msg);
}

export function getDatabase(app: NexaidAppInstance) {
  const flushPendingWrites = async (
    opts?: { conflictStrategy?: 'server-wins' | 'client-wins' }
  ): Promise<{ flushed: number; conflicts: number; remaining: number }> => {
    const strategy = opts?.conflictStrategy || 'server-wins';
    const queue = await app.offlineStore.listQueuedWrites();
    let flushed = 0;
    let conflicts = 0;
    for (const op of queue) {
      try {
        if (op.kind === 'add') {
          await app.request(`/databases/default/documents/${encodeURIComponent(op.collection)}`, {
            method: 'POST',
            body: JSON.stringify(op.payload || {}),
          });
        } else if (op.kind === 'set' && op.docId) {
          await app.request(
            `/databases/default/documents/${encodeURIComponent(op.collection)}/${encodeURIComponent(op.docId)}${
              op.merge ? '?merge=true' : ''
            }`,
            {
              method: 'PUT',
              body: JSON.stringify(op.payload || {}),
            }
          );
        } else if (op.kind === 'update' && op.docId) {
          if (strategy === 'server-wins' && op.baseUpdateTime) {
            await app.request('/databases/default:commit', {
              method: 'POST',
              body: JSON.stringify({
                writes: [
                  {
                    type: 'update',
                    collection: op.collection,
                    docId: op.docId,
                    data: op.payload || {},
                    precondition: { updateTime: op.baseUpdateTime },
                  },
                ],
              }),
            });
          } else {
            await app.request(
              `/databases/default/documents/${encodeURIComponent(op.collection)}/${encodeURIComponent(op.docId)}`,
              {
                method: 'PATCH',
                body: JSON.stringify(op.payload || {}),
              }
            );
          }
        } else if (op.kind === 'delete' && op.docId) {
          await app.request(
            `/databases/default/documents/${encodeURIComponent(op.collection)}/${encodeURIComponent(op.docId)}`,
            { method: 'DELETE' }
          );
        }
        await app.offlineStore.removeQueuedWrite(op.id);
        flushed += 1;
      } catch (err) {
        if (isNetworkFailure(err)) break;
        const errMsg = err instanceof Error ? err.message : String(err);
        if (/TRANSACTION_CONFLICT|409/.test(errMsg)) {
          conflicts += 1;
        }
        // Permanent server rejection or conflict under server-wins: remove op so queue never deadlocks
        await app.offlineStore.removeQueuedWrite(op.id);
      }
    }
    return { flushed, conflicts, remaining: app.offlineStore.pendingCount() };
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => {
      if (app.isOfflinePersistenceEnabled()) {
        void flushPendingWrites();
      }
    });
  }

  return {
    getDocs: async (collectionOrQuery: string | QuerySpec) => {
      if (typeof collectionOrQuery === 'string') {
        try {
          const res = await app.request<{ documents: DocSnapshot[] }>(
            `/databases/default/documents/${encodeURIComponent(collectionOrQuery)}`
          );
          if (app.isOfflinePersistenceEnabled()) {
            await app.offlineStore.putCollectionCache(collectionOrQuery, res.documents);
          }
          return res;
        } catch (err) {
          if (app.isOfflinePersistenceEnabled() && isNetworkFailure(err)) {
            const cached = await app.offlineStore.getCollectionCache(collectionOrQuery);
            if (cached) return { documents: cached, fromCache: true };
          }
          throw err;
        }
      }
      const res = await app.request<{
        documents: DocSnapshot[];
        nextPageToken: string | null;
        totalMatched: number;
        executionEngine: string;
      }>('/databases/default:runQuery', {
        method: 'POST',
        body: JSON.stringify(collectionOrQuery),
      });
      if (app.isOfflinePersistenceEnabled() && (!collectionOrQuery.where || collectionOrQuery.where.length === 0)) {
        await app.offlineStore.putCollectionCache(collectionOrQuery.collection, res.documents);
      }
      return res;
    },

    getDoc: (collectionId: string, docId: string) =>
      app.request<DocSnapshot>(
        `/databases/default/documents/${encodeURIComponent(collectionId)}/${encodeURIComponent(docId)}`
      ),

    addDoc: async (collectionId: string, payload: Record<string, unknown>) => {
      try {
        return await app.request<DocSnapshot>(
          `/databases/default/documents/${encodeURIComponent(collectionId)}`,
          {
            method: 'POST',
            body: JSON.stringify(payload),
          }
        );
      } catch (err) {
        if (app.isOfflinePersistenceEnabled() && isNetworkFailure(err)) {
          const localId = `offline_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          await app.offlineStore.enqueueWrite({
            id: localId,
            kind: 'add',
            collection: collectionId,
            payload,
            createdAt: new Date().toISOString(),
          });
          const existing = (await app.offlineStore.getCollectionCache(collectionId)) || [];
          const optimistic: DocSnapshot = {
            id: localId,
            fields: {},
            data: payload,
            createTime: new Date().toISOString(),
          };
          await app.offlineStore.putCollectionCache(collectionId, [optimistic, ...existing]);
          return { ...optimistic, queuedOffline: true };
        }
        throw err;
      }
    },

    setDoc: async (
      collectionId: string,
      docId: string,
      payload: Record<string, unknown>,
      opts?: { merge?: boolean }
    ) => {
      try {
        return await app.request<DocSnapshot>(
          `/databases/default/documents/${encodeURIComponent(collectionId)}/${encodeURIComponent(docId)}${
            opts?.merge ? '?merge=true' : ''
          }`,
          {
            method: 'PUT',
            body: JSON.stringify(payload),
          }
        );
      } catch (err) {
        if (app.isOfflinePersistenceEnabled() && isNetworkFailure(err)) {
          await app.offlineStore.enqueueWrite({
            id: `offline_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            kind: 'set',
            collection: collectionId,
            docId,
            payload,
            merge: opts?.merge,
            createdAt: new Date().toISOString(),
          });
          return {
            id: docId,
            fields: {},
            data: payload,
            createTime: new Date().toISOString(),
            queuedOffline: true,
          };
        }
        throw err;
      }
    },

    updateDoc: async (
      collectionId: string,
      docId: string,
      payload: Record<string, unknown>,
      opts?: { baseUpdateTime?: string }
    ) => {
      try {
        return await app.request<DocSnapshot>(
          `/databases/default/documents/${encodeURIComponent(collectionId)}/${encodeURIComponent(docId)}`,
          {
            method: 'PATCH',
            body: JSON.stringify(payload),
          }
        );
      } catch (err) {
        if (app.isOfflinePersistenceEnabled() && isNetworkFailure(err)) {
          await app.offlineStore.enqueueWrite({
            id: `offline_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            kind: 'update',
            collection: collectionId,
            docId,
            payload,
            baseUpdateTime: opts?.baseUpdateTime,
            createdAt: new Date().toISOString(),
          });
          return {
            id: docId,
            fields: {},
            data: payload,
            createTime: new Date().toISOString(),
            queuedOffline: true,
          };
        }
        throw err;
      }
    },

    deleteDoc: async (collectionId: string, docId: string) => {
      try {
        return await app.request<{ deleted: boolean }>(
          `/databases/default/documents/${encodeURIComponent(collectionId)}/${encodeURIComponent(docId)}`,
          { method: 'DELETE' }
        );
      } catch (err) {
        if (app.isOfflinePersistenceEnabled() && isNetworkFailure(err)) {
          await app.offlineStore.enqueueWrite({
            id: `offline_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            kind: 'delete',
            collection: collectionId,
            docId,
            createdAt: new Date().toISOString(),
          });
          return { deleted: true, queuedOffline: true };
        }
        throw err;
      }
    },

    getCountFromServer: async (collectionOrQuery: string | QuerySpec) => {
      const spec =
        typeof collectionOrQuery === 'string'
          ? { collection: collectionOrQuery, where: [] }
          : collectionOrQuery;
      const res = await app.request<{ collection: string; results: { count: number } }>(
        '/databases/default:aggregate',
        {
          method: 'POST',
          body: JSON.stringify({
            collection: spec.collection,
            where: spec.where || [],
            aggregations: [{ alias: 'count', type: 'count' }],
          }),
        }
      );
      return res.results.count;
    },

    aggregate: (
      collection: string,
      aggregations: Array<{ alias: string; type: 'count' | 'sum' | 'avg'; field?: string }>,
      whereClauses?: QueryWhereFilter[]
    ) =>
      app.request<{ collection: string; results: Record<string, number> }>(
        '/databases/default:aggregate',
        {
          method: 'POST',
          body: JSON.stringify({ collection, where: whereClauses || [], aggregations }),
        }
      ),

    writeBatch: () => {
      const writes: Array<{
        type: 'set' | 'create' | 'update' | 'delete';
        collection: string;
        docId?: string;
        data?: Record<string, unknown>;
        merge?: boolean;
        precondition?: { exists?: boolean; updateTime?: string };
      }> = [];
      return {
        set: (
          collection: string,
          docId: string,
          data: Record<string, unknown>,
          opts?: { merge?: boolean; precondition?: { exists?: boolean; updateTime?: string } }
        ) => {
          writes.push({ type: 'set', collection, docId, data, merge: opts?.merge, precondition: opts?.precondition });
          return undefined;
        },
        create: (collection: string, docId: string, data: Record<string, unknown>) => {
          writes.push({ type: 'create', collection, docId, data });
        },
        update: (
          collection: string,
          docId: string,
          data: Record<string, unknown>,
          precondition?: { exists?: boolean; updateTime?: string }
        ) => {
          writes.push({ type: 'update', collection, docId, data, precondition });
        },
        delete: (collection: string, docId: string) => {
          writes.push({ type: 'delete', collection, docId });
        },
        commit: () =>
          app.request<{
            committed: boolean;
            commitTime: string;
            writeResults: Array<{ collection: string; docId: string; type: string; updateTime: string }>;
          }>('/databases/default:commit', {
            method: 'POST',
            body: JSON.stringify({ writes }),
          }),
      };
    },

    /**
     * Firestore-style real-time `onSnapshot()` listener over WebSocket with
     * automatic exponential-backoff reconnect, resync, and optional offline IndexedDB warm start.
     */
    onSnapshot: (
      target: string | QuerySpec | { collection: string; docId: string },
      onNext: (snapshot: CollectionSnapshot) => void,
      onError?: (err: Error) => void
    ) => {
      const spec: QuerySpec & { docId?: string } =
        typeof target === 'string' ? { collection: target } : target;
      const subscriptionId = `sub_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      let closed = false;
      let retryAttempt = 0;
      let lastEventSeq = 0;
      let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
      let activeWs: WebSocket | null = null;

      // Immediately hydrate from IndexedDB cache when offline persistence is enabled
      if (app.isOfflinePersistenceEnabled()) {
        void app.offlineStore.getCollectionCache(spec.collection).then((cached) => {
          if (!closed && cached) {
            onNext({
              collection: spec.collection,
              docs: spec.docId ? cached.filter((d) => d.id === spec.docId) : cached,
              changes: [],
              fromCache: true,
              hasPendingWrites: app.offlineStore.pendingCount() > 0,
              timestamp: new Date().toISOString(),
            });
          }
        });
      }

      const connect = () => {
        void app.ready().catch(() => {}).then(open);
      };
      const open = () => {
        if (closed) return;
        const wsBase = app.config.baseUrl.replace(/^http/, 'ws');
        const tokenQuery = app.getIdToken() ? `&token=${encodeURIComponent(app.getIdToken()!)}` : '';
        const ws = new WebSocket(
          `${wsBase}/v1/projects/${encodeURIComponent(app.config.projectId)}/realtime/ws?key=${encodeURIComponent(
            app.config.apiKey
          )}${tokenQuery}`
        );
        activeWs = ws;

        ws.onopen = () => {
          retryAttempt = 0;
          ws.send(
            JSON.stringify({
              type: 'subscribe_collection',
              subscriptionId,
              collection: spec.collection,
              ...(spec.docId ? { docId: spec.docId } : {}),
              ...(spec.where && spec.where.length > 0 ? { where: spec.where } : {}),
              ...(spec.orderBy && spec.orderBy.length > 0 ? { orderBy: spec.orderBy } : {}),
              ...(spec.limit ? { limit: spec.limit } : {}),
              ...(lastEventSeq > 0 ? { resumeAfterSeq: lastEventSeq } : {}),
            })
          );
          if (app.isOfflinePersistenceEnabled() && app.offlineStore.pendingCount() > 0) {
            void flushPendingWrites();
          }
        };

        ws.onmessage = (ev) => {
          try {
            const msg = JSON.parse(String(ev.data));
            if (msg?.type === 'snapshot' && msg.subscriptionId === subscriptionId) {
              const incomingSeq = typeof msg.eventSeq === 'number' ? msg.eventSeq : 0;
              if (!msg.initial && incomingSeq > 0 && incomingSeq <= lastEventSeq) {
                return; // Deduplicate already-processed event sequence
              }
              if (incomingSeq > lastEventSeq) {
                lastEventSeq = incomingSeq;
              }
              const snap: CollectionSnapshot = {
                collection: msg.collection,
                docs: msg.docs || [],
                changes: msg.changes || [],
                fromCache: false,
                hasPendingWrites: app.offlineStore.pendingCount() > 0,
                timestamp: msg.timestamp || new Date().toISOString(),
              };
              if (app.isOfflinePersistenceEnabled() && !spec.docId && (!spec.where || spec.where.length === 0)) {
                void app.offlineStore.putCollectionCache(spec.collection, snap.docs);
              }
              onNext(snap);
            } else if (msg?.type === 'snapshot_error' && msg.subscriptionId === subscriptionId) {
              onError?.(new Error(msg.message || msg.code || 'SNAPSHOT_ERROR'));
            }
          } catch {
            // ignore malformed frame
          }
        };

        ws.onclose = () => {
          if (closed) return;
          const delayMs = Math.min(15_000, 300 * 2 ** retryAttempt);
          retryAttempt += 1;
          reconnectTimer = setTimeout(connect, delayMs);
        };

        ws.onerror = () => {
          // reconnect handled on close
        };
      };

      connect();

      return () => {
        closed = true;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        if (activeWs) {
          try {
            if (activeWs.readyState === WebSocket.OPEN) {
              activeWs.send(JSON.stringify({ type: 'unsubscribe_collection', subscriptionId }));
            }
            activeWs.close();
          } catch {
            // ignore
          }
        }
      };
    },

    flushPendingWrites,
  };
}

export function getRealtime(app: NexaidAppInstance) {
  return {
    read: () => app.request<{ projectId: string; data: Record<string, unknown> }>('/rtdb'),
    merge: (patch: Record<string, unknown>) =>
      app.request<{ projectId: string; data: Record<string, unknown> }>('/rtdb', {
        method: 'PUT',
        body: JSON.stringify(patch),
      }),
    onValue: (callback: (data: Record<string, unknown>) => void, path = '/') => {
      const tokenQuery = app.getIdToken() ? `&token=${encodeURIComponent(app.getIdToken()!)}` : '';
      const pathQuery = `&path=${encodeURIComponent(path)}`;
      const es = new EventSource(
        `${app.config.baseUrl}/v1/projects/${encodeURIComponent(app.config.projectId)}/rtdb/stream?key=${encodeURIComponent(
          app.config.apiKey
        )}${tokenQuery}${pathQuery}`
      );
      const handler = (ev: MessageEvent) => {
        try {
          const parsed = JSON.parse(ev.data);
          if (parsed?.data !== undefined) callback(parsed.data);
        } catch {
          // ignore malformed stream frame
        }
      };
      es.addEventListener('rtdb_init', handler);
      es.addEventListener('rtdb_update', handler);
      return () => es.close();
    },
    subscribeWs: (
      callback: (event: { type: string; path?: string; data?: unknown }) => void,
      path = '/'
    ) => {
      const wsBase = app.config.baseUrl.replace(/^http/, 'ws');
      const tokenQuery = app.getIdToken() ? `&token=${encodeURIComponent(app.getIdToken()!)}` : '';
      const pathQuery = `&path=${encodeURIComponent(path)}`;
      const ws = new WebSocket(
        `${wsBase}/v1/projects/${encodeURIComponent(app.config.projectId)}/rtdb/ws?key=${encodeURIComponent(
          app.config.apiKey
        )}${tokenQuery}${pathQuery}`
      );
      ws.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(String(ev.data));
          callback(parsed);
        } catch {
          // ignore malformed ws frame
        }
      };
      return () => ws.close();
    },
    joinPresence: (
      room: string,
      meta: Record<string, unknown>,
      onSync: (state: {
        room: string;
        onlineCount: number;
        members: Array<{ connectionId: string; uid: string; meta: Record<string, unknown>; joinedAt: string }>;
      }) => void
    ) => {
      const wsBase = app.config.baseUrl.replace(/^http/, 'ws');
      const tokenQuery = app.getIdToken() ? `&token=${encodeURIComponent(app.getIdToken()!)}` : '';
      const ws = new WebSocket(
        `${wsBase}/v1/projects/${encodeURIComponent(app.config.projectId)}/realtime/ws?key=${encodeURIComponent(
          app.config.apiKey
        )}${tokenQuery}`
      );
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'presence_join', room, meta }));
      };
      ws.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(String(ev.data));
          if (parsed?.type === 'presence_sync' && parsed.room === room) {
            onSync({
              room: parsed.room,
              onlineCount: parsed.onlineCount,
              members: parsed.members || [],
            });
          }
        } catch {
          // ignore
        }
      };
      return {
        updateMeta: (nextMeta: Record<string, unknown>) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'presence_heartbeat', room, meta: nextMeta }));
          }
        },
        leave: () => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'presence_leave', room }));
          }
          ws.close();
        },
      };
    },
  };
}

export function getRemoteConfig(app: NexaidAppInstance) {
  return {
    /** Pass a stable user id so rollout percentages give each user the same answer every time. */
    fetchAndActivate: (userId?: string) =>
      app.request<{ projectId: string; parameters: Record<string, string> }>(
        `/remote-config${userId ? `?userId=${encodeURIComponent(userId)}` : ''}`
      ),
  };
}

/** Crash reporting: send errors (or install the automatic handler for the browser). */
export function getCrashlytics(app: NexaidAppInstance) {
  const installationId = (() => {
    try {
      const k = 'nexaid_installation_id';
      const existing = typeof localStorage !== 'undefined' ? localStorage.getItem(k) : null;
      if (existing) return existing;
      const id = `inst_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
      if (typeof localStorage !== 'undefined') localStorage.setItem(k, id);
      return id;
    } catch {
      return 'inst_unknown';
    }
  })();
  const send = (err: unknown, fatal: boolean, appVersion?: string) => {
    const e = err instanceof Error ? err : new Error(String(err));
    return app
      .request<{ accepted: boolean; issueId?: string }>('/crashes', {
        method: 'POST',
        body: JSON.stringify({ type: e.name, message: e.message, stack: e.stack || '', fatal, platform: 'web', appVersion, installationId }),
      })
      .catch(() => ({ accepted: false }));
  };
  return {
    recordError: (err: unknown, opts?: { fatal?: boolean; appVersion?: string }) => send(err, opts?.fatal ?? false, opts?.appVersion),
    /** Reports uncaught errors and unhandled promise rejections automatically. */
    installHandler: (appVersion?: string) => {
      if (typeof window === 'undefined') return;
      window.addEventListener('error', (ev) => void send(ev.error || ev.message, true, appVersion));
      window.addEventListener('unhandledrejection', (ev) => void send(ev.reason, true, appVersion));
    },
  };
}

/** Performance traces: time something and send it; p50/p95 appear in the console. */
export function getPerformance(app: NexaidAppInstance) {
  return {
    trace: (name: string, type: 'custom' | 'http' | 'screen' | 'app_start' = 'custom') => {
      const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
      return {
        stop: (success = true) => {
          const durationMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
          return app
            .request<{ accepted: number }>('/perf', { method: 'POST', body: JSON.stringify({ name, type, durationMs, success }) })
            .catch(() => ({ accepted: 0 }));
        },
      };
    },
  };
}

/** A stored file. `metadata` holds your own fields. */
export interface StoredFile { id: string; name: string; path: string; sizeBytes: number; contentType: string; previewUrl: string; updatedAt: string; metadata?: Record<string, string> }
/** What `updateMetadata` changes. What you leave out stays; `metadata` takes the place of all your own fields. */
export interface FileChange { metadata?: Record<string, string>; contentType?: string }

/**
 * Folders, `metadata`, `updateMetadata` and `delete` need storage rules made for Firebase (`service firebase.storage`);
 * with other rules the server refuses a change with FIREBASE_STORAGE_RULES_NEEDED.
 */
export function getStorage(app: NexaidAppInstance) {
  return {
    /** The files the user may see, or only those in a folder, such as `user/abc`. */
    list: (folder?: string) => app.request<{ files: StoredFile[] }>(`/storage${folder ? `?prefix=${encodeURIComponent(folder)}` : ''}`),
    uploadText: (name: string, textContent: string, contentType = 'text/plain', metadata?: Record<string, string>) => {
      const bytes = new TextEncoder().encode(textContent);
      let bin = '';
      bytes.forEach((b) => {
        bin += String.fromCharCode(b);
      });
      return app.request<{ file: StoredFile }>('/storage', {
        method: 'POST',
        body: JSON.stringify({
          name,
          contentType,
          contentBase64: btoa(bin),
          metadata,
        }),
      });
    },
    /** A File, a Blob or bytes. */
    upload: async (name: string, content: Blob | ArrayBuffer | Uint8Array<ArrayBuffer>, contentType?: string, metadata?: Record<string, string>) => {
      const blob = content instanceof Blob ? content : new Blob([content]);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return app.request<{ file: StoredFile }>('/storage', {
        method: 'POST',
        body: JSON.stringify({ name, contentType: contentType || blob.type || 'application/octet-stream', contentBase64: btoa(bin), metadata }),
      });
    },
    /** Changes the content type or your own fields of a file. */
    updateMetadata: (fileId: string, change: FileChange) =>
      app.request<{ file: StoredFile }>(`/storage/${encodeURIComponent(fileId)}`, { method: 'PATCH', body: JSON.stringify(change) }),
    delete: (fileId: string) => app.request<{ deleted: boolean }>(`/storage/${encodeURIComponent(fileId)}`, { method: 'DELETE' }),
    /** An address that opens the file for a while, without signing in. */
    getDownloadUrl: (fileId: string, expiresInSec = 900) =>
      app.request<{ signedUrl: string; expiresAt: string }>(`/storage/${encodeURIComponent(fileId)}/signed-url?expiresInSec=${expiresInSec}`),
  };
}

/** What an AI model gets and gives. With tools, put `message` of the answer into the messages, then one result for each call. */
export type AiContent = string | Array<{ type: 'text'; text: string } | { type: 'image'; mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; data: string }>;
export interface AiToolCall { id: string; name: string; arguments: Record<string, unknown> }
export interface AiAssistantMessage { role: 'assistant'; content: string; toolCalls?: AiToolCall[]; state?: string }
export type AiMessage = { role: 'user'; content: AiContent } | AiAssistantMessage | { role: 'tool'; toolCallId: string; content: string; isError?: boolean };
export interface AiInput {
  prompt?: string;
  messages?: AiMessage[];
  system?: string;
  model?: string;
  cache?: boolean;
  tools?: Array<{ name: string; description: string; parameters?: Record<string, unknown> }>;
}
export interface AiAnswer {
  model: string;
  cached: boolean;
  text: string;
  stopReason: string | null;
  usage: { inputTokens: number | null; outputTokens: number | null };
  /** Only with `tools`. Empty when the model needs none. */
  toolCalls?: AiToolCall[];
  message?: AiAssistantMessage;
}

/** Reads an answer that comes piece by piece, up to its last event. */
async function readAiStream(res: Response, onText?: (text: string) => void): Promise<AiAnswer> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let rest = '';
  for (;;) {
    const { done, value } = await reader.read();
    rest += done ? decoder.decode() : decoder.decode(value, { stream: true });
    const lines = rest.split('\n');
    rest = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const { type, ...event } = JSON.parse(line.slice(5));
      if (type === 'text') onText?.(event.text);
      if (type === 'done') return event as AiAnswer;
      if (type === 'error') throw Object.assign(new Error(event.error.message), { status: event.error.code });
    }
    if (done) throw Object.assign(new Error('AI_ANSWER_BROKE_OFF'), { status: 502 });
  }
}

/** Asks an AI model with a key that stays on the server (Console > Credentials > AI provider keys). */
export function getAI(app: NexaidAppInstance) {
  return {
    /** Turns texts into lists of numbers, for example for vector search. */
    embed: (keyName: string, input: string | string[], options: { model?: string; dimensions?: number } = {}) =>
      app.request<{ model: string; cached: boolean; embeddings: number[][]; usage: { inputTokens: number | null } }>(`/ai/${encodeURIComponent(keyName)}/embed`, {
        method: 'POST',
        body: JSON.stringify({ input, ...options }),
      }),
    generate: (keyName: string, input: string | AiInput) =>
      app.request<AiAnswer>(`/ai/${encodeURIComponent(keyName)}/generate`, {
        method: 'POST',
        body: JSON.stringify(typeof input === 'string' ? { prompt: input } : input),
      }),
    /** Preview. Calls onText with each piece of the answer as it comes, and gives the whole answer at the end. */
    generateStream: async (keyName: string, input: string | AiInput, onText?: (text: string) => void) =>
      readAiStream(await app.request<Response>(`/ai/${encodeURIComponent(keyName)}/generate`, {
        method: 'POST',
        raw: true,
        body: JSON.stringify({ ...(typeof input === 'string' ? { prompt: input } : input), stream: true }),
      }), onText),
  };
}

export interface PaymentOrder {
  id: string;
  status: 'created' | 'paid' | 'partially_refunded' | 'refunded';
  /** In paise. */
  amount: number;
  currency: 'INR';
  refunded: number;
  refunds?: Array<{ id: string; amount: number; status: 'pending' | 'processed' | 'failed'; createdAt: string }>;
  items: Array<{ id: string; name: string; amount: number; quantity: number }>;
  provider: 'razorpay' | 'cashfree';
  mode: 'test' | 'live';
  lastError?: string;
  /** Opens the checkout of the provider. Only while the order is not paid. */
  checkoutUrl?: string;
}
export interface SubscriptionPlan { id: string; name: string; /** In paise, for every payment. */ amount: number; period: 'weekly' | 'monthly' | 'yearly'; interval: number; cycles: number }
export interface PaymentSubscription {
  id: string;
  /** Give access while it is `active`. */
  status: 'created' | 'authenticated' | 'active' | 'pending' | 'halted' | 'paused' | 'cancelled' | 'completed' | 'expired';
  plan: SubscriptionPlan;
  amount: number;
  currency: 'INR';
  paidCount: number;
  currentEnd?: string;
  nextChargeAt?: string;
  endsAtPeriodEnd?: boolean;
  mode: 'test' | 'live';
  /** The page of Razorpay. Only while nobody has agreed there. */
  checkoutUrl?: string;
}
export interface OrderInput {
  /** IDs from the price list in Console > Payments. The price always comes from there. */
  items: Array<{ id: string; quantity?: number }>;
  customer?: { phone?: string; email?: string };
  notes?: Record<string, string>;
  provider?: 'razorpay' | 'cashfree';
  returnUrl?: string;
  /** The same requestId never makes a second order. */
  requestId?: string;
}

/** Payments to the developer's own Razorpay or Cashfree account (Console > Payments). */
export function getPayments(app: NexaidAppInstance) {
  const createOrder = (order: OrderInput) => app.request<{ order: PaymentOrder }>('/payments/orders', { method: 'POST', body: JSON.stringify(order) }).then((r) => r.order);
  const confirm = (orderId: string) => app.request<{ order: PaymentOrder }>(`/payments/orders/${encodeURIComponent(orderId)}/confirm`, { method: 'POST', body: '{}' }).then((r) => r.order);
  return {
    getPrices: () => app.request<{ prices: Array<{ id: string; name: string; amount: number }> }>('/payments/prices').then((r) => r.prices),
    createOrder,
    /** Makes an order and opens the checkout. The person comes back to returnUrl (default: this page); call completePayment() there. */
    pay: async (order: OrderInput) => {
      const made = await createOrder({ ...order, returnUrl: order.returnUrl || window.location.href.split('#')[0] });
      window.location.assign(made.checkoutUrl!);
    },
    /** The order somebody came back from, or null. Asks the provider whether it is paid. */
    completePayment: async (): Promise<PaymentOrder | null> => {
      const here = new URL(window.location.href);
      const id = here.searchParams.get('nexa_order');
      if (!id) return null;
      here.searchParams.delete('nexa_order');
      here.searchParams.delete('nexa_payment');
      window.history.replaceState(null, '', here.toString());
      return confirm(id);
    },
    /** Asks the provider whether the order is paid. */
    confirm,
    getOrder: (orderId: string) => app.request<{ order: PaymentOrder }>(`/payments/orders/${encodeURIComponent(orderId)}`).then((r) => r.order),
    listOrders: () => app.request<{ orders: PaymentOrder[]; next: string | null }>('/payments/orders'),
    /** Subscriptions are a preview: Razorpay in test mode only. The plans are in Console > Payments. */
    getPlans: () => app.request<{ plans: SubscriptionPlan[] }>('/payments/plans').then((r) => r.plans),
    /** Preview. Open `checkoutUrl` of the answer. A second call finds the first subscription again. */
    subscribe: (plan: string) => app.request<{ subscription: PaymentSubscription }>('/payments/subscriptions', { method: 'POST', body: JSON.stringify({ plan }) }).then((r) => r.subscription),
    listSubscriptions: () => app.request<{ subscriptions: PaymentSubscription[]; next: string | null }>('/payments/subscriptions'),
    /** Asks Razorpay how it stands. */
    confirmSubscription: (id: string) => app.request<{ subscription: PaymentSubscription }>(`/payments/subscriptions/${encodeURIComponent(id)}/confirm`, { method: 'POST', body: '{}' }).then((r) => r.subscription),
    /** What is paid runs to its end. */
    cancelSubscription: (id: string) => app.request<{ subscription: PaymentSubscription }>(`/payments/subscriptions/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' }).then((r) => r.subscription),
  };
}

/** GST invoices of the signed-in user (Console > Invoices). Your server creates them. */
export function getInvoices(app: NexaidAppInstance) {
  return {
    list: () => app.request<{ invoices: Array<{ id: string; number: string; date: string; status: 'issued' | 'cancelled'; totals: { total: number } }>; next: string | null }>('/invoices'),
    /** An address that opens the PDF for 15 minutes. */
    getPdfUrl: (invoiceId: string) => app.request<{ url: string; expiresAt: string }>(`/invoices/${encodeURIComponent(invoiceId)}/link`),
  };
}

export interface ConsentState { purpose: string; title: string; text: string; version: number; granted: boolean; answered: boolean; at: string | null }

/** Consent, export and erasure for the signed-in user (Console > Privacy). */
export function getPrivacy(app: NexaidAppInstance) {
  type Consents = { consents: ConsentState[]; history: Array<{ purpose: string; version: number; granted: boolean; text: string; at: string }> };
  return {
    /** Grievance contact, privacy policy and what people are asked. Works without signing in. */
    getInfo: () => app.request<{ grievance: { name: string; email: string; phone?: string; address?: string } | null; policyUrl: string | null; purposes: Array<{ id: string; title: string; text: string; version: number }> }>('/privacy'),
    getConsents: () => app.request<Consents>('/privacy/consents'),
    /** `version` is the version of the text the person saw. */
    setConsent: (purpose: string, granted: boolean, version?: number) => app.request<Consents>('/privacy/consents', { method: 'POST', body: JSON.stringify({ purpose, granted, version }) }),
    exportMyData: () => app.request<Record<string, unknown>>('/privacy/export'),
    /** Deletes the account and all data of the user. This cannot be undone. */
    eraseMyData: async () => {
      const done = await app.request<{ erasedAt: string; deleted: Record<string, number>; kept: Record<string, unknown> }>('/privacy/erase', { method: 'POST', body: JSON.stringify({ confirm: 'DELETE' }) });
      app.setIdToken(null);
      app.setRefreshToken(null);
      return done;
    },
  };
}

export function getAnalytics(app: NexaidAppInstance) {
  return {
    logEvent: (name: string) =>
      app.request<{ accepted: boolean; event: string }>('/events', {
        method: 'POST',
        body: JSON.stringify({ name }),
      }),
  };
}

export function getFunctions(app: NexaidAppInstance) {
  return {
    httpsCallable: (fnName: string) => (payload?: Record<string, unknown>) =>
      app.request<{ statusCode: number; durationMs: number; output: unknown; logs: string[] }>(
        `/functions/${encodeURIComponent(fnName)}`,
        {
          method: 'POST',
          body: JSON.stringify({ payload: payload || {} }),
        }
      ),
  };
}

export function getInAppMessaging(app: NexaidAppInstance) {
  return {
    fetchMessages: (event = 'app_open', segment = 'all') =>
      app.request<{
        projectId: string;
        messages: Array<{
          id: string;
          name: string;
          layout: 'banner' | 'modal' | 'card';
          title: string;
          body: string;
          ctaText: string;
          ctaUrl?: string;
          accentColor: string;
          triggerEvent: string;
          targetSegment: string;
        }>;
      }>(
        `/in-app-messages?event=${encodeURIComponent(event)}&segment=${encodeURIComponent(segment)}`
      ),
    track: (msgId: string, action: 'impression' | 'click' = 'impression') =>
      app.request<{ tracked: boolean; impressions: number; clicks: number }>(
        `/in-app-messages/${encodeURIComponent(msgId)}/track`,
        {
          method: 'POST',
          body: JSON.stringify({ action }),
        }
      ),
  };
}

export function getExperiments(app: NexaidAppInstance) {
  return {
    assign: (userId: string) =>
      app.request<{
        projectId: string;
        userId: string;
        assignments: Array<{
          experimentId: string;
          paramKey: string;
          variantId: string;
          variantName: string;
          value: string;
        }>;
      }>(`/experiments/assign?userId=${encodeURIComponent(userId)}`),
    /** Record that this user reached the goal. Use the same userId you passed to assign(). */
    convert: (expId: string, userId: string) =>
      app.request<{ recorded: boolean; experimentId: string; variantId?: string; duplicate?: boolean }>(
        `/experiments/${encodeURIComponent(expId)}/convert`,
        {
          method: 'POST',
          body: JSON.stringify({ userId }),
        }
      ),
  };
}

/**
 * Unified NexaID client SDK interface (`NexaID.init(...)`)
 */
export class NexaID {
  public readonly app: NexaidAppInstance;
  public readonly auth: ReturnType<typeof getAuth>;
  public readonly rtdb: ReturnType<typeof getRealtime>;
  public readonly config: ReturnType<typeof getRemoteConfig>;
  public readonly analytics: ReturnType<typeof getAnalytics>;
  public readonly inAppMessaging: ReturnType<typeof getInAppMessaging>;
  public readonly experiments: ReturnType<typeof getExperiments>;

  private constructor(cfg: NexaidSdkConfig) {
    this.app = initializeApp(cfg);
    this.auth = getAuth(this.app);
    this.rtdb = getRealtime(this.app);
    this.config = getRemoteConfig(this.app);
    this.analytics = getAnalytics(this.app);
    this.inAppMessaging = getInAppMessaging(this.app);
    this.experiments = getExperiments(this.app);
  }

  static init(cfg: NexaidSdkConfig): NexaID {
    return new NexaID(cfg);
  }

  enableOfflinePersistence(enabled = true) {
    this.app.enableOfflinePersistence(enabled);
    return this;
  }

  get db() {
    const db = getDatabase(this.app);
    return {
      query: (spec: QuerySpec) => db.getDocs(spec),
      writeBatch: () => db.writeBatch(),
      flushPendingWrites: () => db.flushPendingWrites(),
      collection: (name: string) => ({
        list: () => db.getDocs(name),
        get: (id: string) => db.getDoc(name, id),
        add: (data: Record<string, unknown>) => db.addDoc(name, data),
        set: (id: string, data: Record<string, unknown>, opts?: { merge?: boolean }) =>
          db.setDoc(name, id, data, opts),
        update: (id: string, data: Record<string, unknown>) => db.updateDoc(name, id, data),
        delete: (id: string) => db.deleteDoc(name, id),
        count: (whereClauses?: QueryWhereFilter[]) =>
          db.getCountFromServer({ collection: name, where: whereClauses }),
        onSnapshot: (
          cb: (snap: CollectionSnapshot) => void,
          opts?: { where?: QueryWhereFilter[]; orderBy?: QueryOrderSpec[]; limit?: number; onError?: (e: Error) => void }
        ) =>
          db.onSnapshot(
            { collection: name, where: opts?.where, orderBy: opts?.orderBy, limit: opts?.limit },
            cb,
            opts?.onError
          ),
      }),
    };
  }

  get storage() {
    const st = getStorage(this.app);
    return {
      bucket: () => ({
        list: (folder?: string) => st.list(folder),
        updateMetadata: st.updateMetadata,
        delete: st.delete,
        uploadText: (name: string, content: string, contentType?: string) =>
          st.uploadText(name, content, contentType),
      }),
    };
  }

  get functions() {
    const fn = getFunctions(this.app);
    return {
      invoke: (name: string, payload?: Record<string, unknown>) => fn.httpsCallable(name)(payload),
    };
  }
}

export const Nexaid = NexaID;
