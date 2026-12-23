import crypto from 'node:crypto';
import fs from 'node:fs';

export interface ServiceAccountCredentials {
  type: 'service_account';
  project_id: string;
  private_key_id: string;
  private_key: string;
  client_email: string;
  token_uri?: string;
}

export interface AdminAppConfig {
  /** The JSON key file from Console > Credentials, as an object or as text. Without it, the file named by NEXAID_SERVICE_ACCOUNT is read. */
  credential?: ServiceAccountCredentials | string;
  /** Not needed when NEXAID_EMULATOR_HOST is set, for example to 127.0.0.1:4700. */
  baseUrl?: string;
}

function readCredential(given: ServiceAccountCredentials | string | undefined): ServiceAccountCredentials {
  const file = process.env.NEXAID_SERVICE_ACCOUNT?.trim();
  if (!given && !file) throw new Error('Pass `credential`, or set NEXAID_SERVICE_ACCOUNT to the path of the JSON key file');
  const c = given && typeof given === 'object' ? given : (JSON.parse(given || fs.readFileSync(file!, 'utf-8')) as ServiceAccountCredentials);
  if (!c?.private_key || !c.client_email || !c.project_id) throw new Error('This is not a NexaID service account key');
  return c;
}

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

export function createServiceAccountJwtAssertion(cred: ServiceAccountCredentials, ttlSec = 300): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = b64url(
    JSON.stringify({
      alg: 'EdDSA',
      typ: 'JWT',
      kid: cred.private_key_id,
    })
  );
  const payload = b64url(
    JSON.stringify({
      iss: cred.client_email,
      project_id: cred.project_id,
      iat: nowSec,
      exp: nowSec + ttlSec,
    })
  );
  const signingInput = Buffer.from(`${header}.${payload}`, 'utf-8');
  const signature = crypto.sign(null, signingInput, cred.private_key);
  return `${header}.${payload}.${b64url(signature)}`;
}

/**
 * Official NexaID Server-Side Admin SDK (Node.js / TypeScript).
 * Authenticates cryptographically using Ed25519 Service Account keypairs without
 * transmitting private keys over the wire.
 */
export function initializeAdminApp(config: AdminAppConfig = {}) {
  const credential = readCredential(config.credential);
  const emulator = process.env.NEXAID_EMULATOR_HOST?.trim();
  const baseUrl = (emulator ? `http://${emulator}` : config.baseUrl || 'https://nexaid.nexasoft.co.in').replace(/\/+$/, '');
  const projectId = credential.project_id;
  let cachedToken: { token: string; expiresAtMs: number } | null = null;

  async function getAccessToken(): Promise<string> {
    if (cachedToken && Date.now() < cachedToken.expiresAtMs - 60_000) {
      return cachedToken.token;
    }
    const assertion = createServiceAccountJwtAssertion(credential);
    const res = await fetch(`${baseUrl}/v1/admin/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error?: { message?: string };
    };
    if (!res.ok || !data.access_token) {
      throw new Error(data.error?.message || `Admin token exchange failed (${res.status})`);
    }
    cachedToken = {
      token: data.access_token,
      expiresAtMs: Date.now() + Number(data.expires_in || 3600) * 1000,
    };
    return cachedToken.token;
  }

  async function adminRequest<T>(path: string, init?: RequestInit): Promise<T> {
    const token = await getAccessToken();
    const res = await fetch(`${baseUrl}/v1/admin/projects/${encodeURIComponent(projectId)}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(init?.headers || {}),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(
        (data as { error?: { message?: string } })?.error?.message || `Admin SDK Error (${res.status})`
      );
    }
    return data as T;
  }

  return {
    projectId,
    auth: () => ({
      verifyIdToken: (idToken: string) =>
        adminRequest<{
          valid: boolean;
          uid: string;
          email: string;
          sessionId: string;
          claims: Record<string, unknown>;
          projectId: string;
        }>('/auth/verify-token', {
          method: 'POST',
          body: JSON.stringify({ idToken }),
        }),

      listUsers: (opts: { pageSize?: number; pageToken?: string; email?: string } = {}) =>
        adminRequest<{ users: Array<Record<string, unknown>>; total: number; nextPageToken: string | null }>(
          `/auth/users?${new URLSearchParams(Object.entries(opts).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]))}`
        ),

      createUser: (user: { email: string; password: string; displayName?: string }) =>
        adminRequest<{ user: Record<string, unknown> }>('/auth/users', { method: 'POST', body: JSON.stringify(user) }),

      updateUser: (uid: string, changes: { displayName?: string; disabled?: boolean; emailVerified?: boolean }) =>
        adminRequest<{ user: Record<string, unknown> }>(`/auth/users/${encodeURIComponent(uid)}`, { method: 'PATCH', body: JSON.stringify(changes) }),

      deleteUser: (uid: string) => adminRequest<{ deleted: boolean }>(`/auth/users/${encodeURIComponent(uid)}`, { method: 'DELETE' }),

      getUser: (uid: string) =>
        adminRequest<{ user: Record<string, unknown> }>(`/auth/users/${encodeURIComponent(uid)}`),

      setCustomUserClaims: (uid: string, claims: Record<string, unknown>) =>
        adminRequest<{ uid: string; customClaims: Record<string, unknown> }>(
          `/auth/users/${encodeURIComponent(uid)}/claims`,
          {
            method: 'PATCH',
            body: JSON.stringify({ claims }),
          }
        ),

      createCustomToken: (uid: string, claims?: Record<string, unknown>) =>
        adminRequest<{
          uid: string;
          customToken: string;
          idToken: string;
          refreshToken: string;
          expiresIn: string;
        }>('/auth/custom-token', {
          method: 'POST',
          body: JSON.stringify({ uid, claims }),
        }),

      revokeRefreshTokens: (uid: string) =>
        adminRequest<{ revoked: boolean; revokedSessions: number }>(
          `/auth/users/${encodeURIComponent(uid)}/revoke`,
          { method: 'POST' }
        ),
    }),

    realtime: () => ({
      read: () => adminRequest<{ data: Record<string, unknown> }>('/rtdb'),
      /** Replaces the whole tree. */
      set: (data: Record<string, unknown>) => adminRequest<{ updated: boolean }>('/rtdb', { method: 'PUT', body: JSON.stringify({ data }) }),
    }),

    storage: () => ({
      list: () => adminRequest<{ files: Array<{ id: string; name: string; path: string; contentType: string; sizeBytes: number; metadata?: Record<string, string> }> }>('/storage'),
      upload: (name: string, content: Uint8Array | string, contentType = 'application/octet-stream') =>
        adminRequest<{ file: { id: string; name: string } }>('/storage', {
          method: 'POST',
          body: JSON.stringify({ name, contentType, contentBase64: Buffer.from(content).toString('base64') }),
        }),
      getDownloadUrl: (fileId: string) => adminRequest<{ signedUrl: string; expiresAt: string }>(`/storage/${encodeURIComponent(fileId)}/signed-url`)
        .then((r) => ({ ...r, signedUrl: new URL(r.signedUrl, baseUrl).href })),
      /** What you leave out stays; `metadata` takes the place of all custom fields. */
      updateMetadata: (fileId: string, change: { metadata?: Record<string, string>; contentType?: string }) =>
        adminRequest<{ file: { id: string; name: string; contentType: string; metadata?: Record<string, string> } }>(`/storage/${encodeURIComponent(fileId)}`, { method: 'PATCH', body: JSON.stringify(change) }),
      delete: (fileId: string) => adminRequest<{ deleted: boolean }>(`/storage/${encodeURIComponent(fileId)}`, { method: 'DELETE' }),
    }),

    remoteConfig: () => ({
      get: () => adminRequest<{ parameters: Array<{ key: string; value: string }> }>('/remote-config'),
      set: (key: string, value: string) => adminRequest<{ updated: boolean }>('/remote-config', { method: 'POST', body: JSON.stringify({ key, value }) }),
      delete: (key: string) => adminRequest<{ deleted: boolean }>(`/remote-config/${encodeURIComponent(key)}`, { method: 'DELETE' }),
    }),

    /** Push messages to browsers that subscribed. Messages to Android and iOS apps are not available yet. */
    messaging: () => ({
      send: (message: { title: string; body: string; topic?: string }) =>
        adminRequest<{ attempted: number; delivered: number }>('/messaging/send', { method: 'POST', body: JSON.stringify(message) }),
    }),

    functions: () => ({
      invoke: (name: string, payload: Record<string, unknown> = {}) =>
        adminRequest<{ statusCode: number; output: unknown; logs: string[] }>(`/functions/${encodeURIComponent(name)}/invoke`, { method: 'POST', body: JSON.stringify({ payload }) }),
    }),

    firestore: () => ({
      /** For subcollections, `collection` is a path such as "posts/p1/comments". */
      getDoc: (collection: string, docId: string) =>
        adminRequest<{ id: string; data: Record<string, unknown>; createTime: string; updateTime: string }>(
          `/databases/default/documents/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`
        ),

      runQuery: (query: {
        collection: string;
        where?: Array<{ field: string; op: string; value: unknown }>;
        orderBy?: Array<{ field: string; direction?: 'asc' | 'desc' }>;
        limit?: number;
        offset?: number;
        startAfter?: string;
        select?: string[];
      }) =>
        adminRequest<{
          documents: Array<{ id: string; data: Record<string, unknown>; createTime: string; updateTime: string }>;
          nextPageToken: string | null;
          totalMatched: number;
          executionEngine: string;
        }>('/databases/default:runQuery', {
          method: 'POST',
          body: JSON.stringify(query),
        }),

      batch: () => {
        const writes: Array<Record<string, unknown>> = [];
        return {
          set(
            collection: string,
            docId: string,
            data: Record<string, unknown>,
            opts?: { merge?: boolean; precondition?: { exists?: boolean; updateTime?: string } }
          ) {
            writes.push({ type: 'set', collection, docId, data, merge: opts?.merge, precondition: opts?.precondition });
            return this;
          },
          create(collection: string, docId: string, data: Record<string, unknown>) {
            writes.push({ type: 'create', collection, docId, data });
            return this;
          },
          update(
            collection: string,
            docId: string,
            data: Record<string, unknown>,
            precondition?: { exists?: boolean; updateTime?: string }
          ) {
            writes.push({ type: 'update', collection, docId, data, precondition });
            return this;
          },
          delete(collection: string, docId: string) {
            writes.push({ type: 'delete', collection, docId });
            return this;
          },
          commit: () =>
            adminRequest<{
              committed: boolean;
              commitTime: string;
              writeResults: Array<{ collection: string; docId: string; type: string; updateTime: string }>;
            }>('/databases/default:commit', {
              method: 'POST',
              body: JSON.stringify({ writes }),
            }),
        };
      },
    }),

    hosting: () => ({
      rollback: (releaseId: string) =>
        adminRequest<{ rolledBack: boolean; activeRelease: Record<string, unknown> }>(
          `/hosting/releases/${encodeURIComponent(releaseId)}/rollback`,
          { method: 'POST' }
        ),
    }),

    /** Asks an AI provider with the key saved under this name in the console. */
    ai: (keyName: string) => ({
      generate: (input: string | { prompt?: string; messages?: Array<{ role: 'user' | 'assistant'; content: string }>; system?: string; model?: string; cache?: boolean }) =>
        adminRequest<{ model: string; cached: boolean; text: string; stopReason: string | null; usage: { inputTokens: number | null; outputTokens: number | null } }>(`/ai/${encodeURIComponent(keyName)}/generate`, {
          method: 'POST',
          body: JSON.stringify(typeof input === 'string' ? { prompt: input } : input),
        }),
      /** One list of numbers for each text, for example for vector search. */
      embed: (input: string | string[], options: { model?: string; dimensions?: number; cache?: boolean } = {}) =>
        adminRequest<{ model: string; cached: boolean; embeddings: number[][]; usage: { inputTokens: number | null } }>(`/ai/${encodeURIComponent(keyName)}/embed`, {
          method: 'POST',
          body: JSON.stringify({ input, ...options }),
        }),
    }),

    /** Orders in the developer's own Razorpay or Cashfree account. Amounts are in paise. */
    payments: () => ({
      createOrder: (order: { amount?: number; items?: Array<{ id: string; quantity?: number }>; uid?: string; customer?: { phone?: string; email?: string }; notes?: Record<string, string>; provider?: 'razorpay' | 'cashfree'; returnUrl?: string; requestId?: string }) =>
        adminRequest<{ order: Record<string, unknown> & { id: string; status: string; checkoutUrl?: string } }>('/payments/orders', { method: 'POST', body: JSON.stringify(order) }),
      /** Asks the provider when the order is not paid yet. */
      getOrder: (orderId: string) => adminRequest<{ order: Record<string, unknown> & { id: string; status: string } }>(`/payments/orders/${encodeURIComponent(orderId)}`),
      listOrders: (before?: string) => adminRequest<{ orders: Array<Record<string, unknown>>; next: string | null }>(`/payments/orders${before ? `?before=${encodeURIComponent(before)}` : ''}`),
    }),

    /** SMS and WhatsApp through the developer's own provider and approved templates. */
    messages: () => ({
      send: (message: { channel: 'sms' | 'whatsapp'; to: string; template: string; values?: string[]; language?: string; uid?: string; provider?: 'msg91' | 'twilio' | 'whatsapp'; requestId?: string }) =>
        adminRequest<{ message: { id: string; status: string; error?: string } }>('/messages', { method: 'POST', body: JSON.stringify(message) }),
      get: (messageId: string) => adminRequest<{ message: { id: string; status: string; error?: string } }>(`/messages/${encodeURIComponent(messageId)}`),
      list: (before?: string) => adminRequest<{ messages: Array<Record<string, unknown>>; next: string | null }>(`/messages${before ? `?before=${encodeURIComponent(before)}` : ''}`),
    }),

    /** GST invoices with the developer's own GSTIN. Prices are in paise. */
    invoices: () => ({
      create: (invoice: {
        buyer: { name: string; gstin?: string; address?: string; state?: string; email?: string; phone?: string };
        items: Array<{ description: string; hsn: string; quantity?: number; unit?: string; unitPrice: number; discount?: number; gstRate: number }>;
        priceIncludesTax?: boolean; placeOfSupply?: string; uid?: string; orderId?: string; requestId?: string;
      }) => adminRequest<{ invoice: Record<string, unknown> & { id: string; number: string } }>('/invoices', { method: 'POST', body: JSON.stringify(invoice) }),
      get: (invoiceId: string) => adminRequest<{ invoice: Record<string, unknown> & { id: string; number: string } }>(`/invoices/${encodeURIComponent(invoiceId)}`),
      list: (before?: string) => adminRequest<{ invoices: Array<Record<string, unknown>>; next: string | null }>(`/invoices${before ? `?before=${encodeURIComponent(before)}` : ''}`),
      /** An address that opens the PDF for 15 minutes. */
      getPdfUrl: (invoiceId: string) => adminRequest<{ url: string; expiresAt: string }>(`/invoices/${encodeURIComponent(invoiceId)}/link`),
      /** The number stays used. */
      cancel: (invoiceId: string, reason: string) => adminRequest<{ invoice: Record<string, unknown> }>(`/invoices/${encodeURIComponent(invoiceId)}/cancel`, { method: 'POST', body: JSON.stringify({ reason }) }),
    }),

    /** Requests of end users under the DPDP Act. */
    privacy: () => ({
      exportUser: (uid: string) => adminRequest<Record<string, unknown>>(`/privacy/users/${encodeURIComponent(uid)}/export`),
      getConsents: (uid: string) => adminRequest<{ consents: Array<{ purpose: string; version: number; granted: boolean }>; history: unknown[] }>(`/privacy/users/${encodeURIComponent(uid)}/consents`),
      /** Deletes the account and all data of the user. This cannot be undone. */
      eraseUser: (uid: string) => adminRequest<{ erasedAt: string; deleted: Record<string, number>; kept: Record<string, unknown> }>(`/privacy/users/${encodeURIComponent(uid)}`, { method: 'DELETE' }),
    }),
  };
}
