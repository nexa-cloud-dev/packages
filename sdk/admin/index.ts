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

/** Exactly one of the first five says who gets it. `packageName` narrows it to one of your apps. */
export interface AndroidTarget { uid?: string; uids?: string[]; deviceId?: string; deviceIds?: string[]; topic?: string; packageName?: string }
export interface AndroidMessage {
  to: AndroidTarget;
  title?: string;
  body?: string;
  /** An https address, 1 MB at most. */
  image?: string;
  /** Texts for your app. Without title and body the app gets only the data and shows nothing by itself. */
  data?: Record<string, string>;
  /** https://… or the scheme of your app. It arrives as the extra nexa_link. */
  link?: string;
  channelId?: string;
  /** Of messages with the same key a phone that was offline gets only the newest. */
  collapseKey?: string;
  priority?: 'high' | 'normal';
  /** How long Firebase keeps trying, 0 to 2419200. Without it: 4 weeks. */
  ttlSeconds?: number;
  /** With its time zone, such as 2027-01-15T09:00:00+05:30. Up to 30 days ahead. */
  sendAt?: string;
  /** Your own ID for this message, so that a retry sends nothing twice. */
  requestId?: string;
}
export interface AndroidMessageStatus {
  id: string;
  status: 'scheduled' | 'sending' | 'done' | 'cancelled' | 'failed';
  to: { kind: 'user' | 'device' | 'topic'; count: number; topic?: string; packageName?: string };
  title: string | null;
  devices: number;
  /** Firebase took the message. That does not prove that a person saw it. */
  accepted: number;
  failed: number;
  /** The app was removed or the person signed out. These devices are forgotten. */
  invalidTokens: number;
  waiting: number;
  /** Only what your app reports. */
  opened: number;
  /** The same as `accepted`, for old programs. */
  delivered: number;
  reason?: string;
  sendAt: string;
  createdAt: string;
  finishedAt: string | null;
  createdBy: string;
}
export interface AndroidDeviceResult { deviceId: string; result: 'waiting' | 'accepted' | 'failed' | 'invalid_token'; attempts: number; code?: string; opened: boolean }
export interface AndroidDryRun { dryRun: true; devices: number; firebase: { ok: boolean; code?: string; detail?: string; checkedWith: string } }
export interface AndroidDevice { id: string; uid: string; platform: 'android'; packageName: string; language: string | null; appVersion: string | null; topics: string[]; createdAt: string; lastSeenAt: string }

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

  async function adminRequest<T>(path: string, init?: RequestInit & { raw?: boolean }): Promise<T> {
    const token = await getAccessToken();
    const res = await fetch(`${baseUrl}/v1/admin/projects/${encodeURIComponent(projectId)}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(init?.headers || {}),
      },
    });
    if (init?.raw && res.ok) return res as T;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const error = (data as { error?: { message?: string; detail?: string } })?.error;
      // `message` is the code, as always. `detail` says it in words, where the server does.
      throw Object.assign(new Error(error?.message || `Admin SDK Error (${res.status})`), { status: res.status, ...(error?.detail ? { detail: error.detail } : {}) });
    }
    return data as T;
  }

  function sendToAndroid(message: AndroidMessage & { dryRun: true }): Promise<AndroidDryRun>;
  function sendToAndroid(message: AndroidMessage & { dryRun?: false }): Promise<{ message: AndroidMessageStatus; duplicate: boolean }>;
  function sendToAndroid(message: AndroidMessage & { dryRun?: boolean }): Promise<unknown> {
    return adminRequest('/messaging/messages', { method: 'POST', body: JSON.stringify(message) });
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

    /** Push messages: `send` for browsers, everything else for Android apps. Messages to iOS apps are not available yet. */
    messaging: () => ({
      /** Browsers only. `delivered` counts what the push services accepted. It does not prove that a person saw it. */
      send: (message: { title: string; body: string; topic?: string }) =>
        adminRequest<{ attempted: number; delivered: number }>('/messaging/send', { method: 'POST', body: JSON.stringify(message) }),

      /** Android. With the same `requestId` a message is never sent a second time, however often you try. */
      sendToAndroid: sendToAndroid,
      /** The counts, and the result for each device (the first 1,000). */
      getMessage: (messageId: string) => adminRequest<{ message: AndroidMessageStatus; results: AndroidDeviceResult[] }>(`/messaging/messages/${encodeURIComponent(messageId)}`),
      listMessages: (before?: string) => adminRequest<{ messages: AndroidMessageStatus[]; next: string | null }>(`/messaging/messages${before ? `?before=${encodeURIComponent(before)}` : ''}`),
      /** What was not handed to Firebase yet is not sent. */
      cancelMessage: (messageId: string) => adminRequest<{ message: AndroidMessageStatus }>(`/messaging/messages/${encodeURIComponent(messageId)}/cancel`, { method: 'POST' }),
      /** Devices that failed even after all retries. */
      listFailed: () => adminRequest<{ failed: Array<{ messageId: string; title: string | null; deviceId: string; code: string; attempts: number; at: string; canRetry: boolean }> }>('/messaging/failed'),
      /** Tries the failed devices of a message again. The others get nothing twice. */
      retryMessage: (messageId: string) => adminRequest<{ retried: number; message: AndroidMessageStatus }>(`/messaging/messages/${encodeURIComponent(messageId)}/retry`, { method: 'POST' }),
      /**
       * Apps with NexaID sign-in register themselves. This is for a server that does it for them. For people who do not
       * sign in with NexaID, `uid` is "ext:" and your own ID, such as ext:4711.
       */
      registerDevice: (device: { uid: string; token?: string; installationId?: string; packageName: string; language?: string; appVersion?: string; deviceId?: string }) =>
        adminRequest<{ device: AndroidDevice }>('/messaging/devices', { method: 'POST', body: JSON.stringify(device) }),
      listDevices: (uid: string) => adminRequest<{ devices: AndroidDevice[] }>(`/messaging/devices?uid=${encodeURIComponent(uid)}`),
      removeDevice: (deviceId: string) => adminRequest<{ deleted: boolean }>(`/messaging/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' }),
      /** All devices of a person, for example when you delete the account. */
      removeDevicesOf: (uid: string) => adminRequest<{ deleted: number }>(`/messaging/devices?uid=${encodeURIComponent(uid)}`, { method: 'DELETE' }),
      /** For apps without NexaID sign-in, which tell your server that a person tapped the message. */
      reportOpened: (messageId: string, deviceId: string) =>
        adminRequest<{ counted: boolean }>(`/messaging/messages/${encodeURIComponent(messageId)}/opened`, { method: 'POST', body: JSON.stringify({ deviceId }) }),
      subscribeToTopics: (deviceId: string, topics: string[]) =>
        adminRequest<{ device: AndroidDevice }>(`/messaging/devices/${encodeURIComponent(deviceId)}/topics`, { method: 'POST', body: JSON.stringify({ topics }) }),
      unsubscribeFromTopic: (deviceId: string, topic: string) =>
        adminRequest<{ device: AndroidDevice }>(`/messaging/devices/${encodeURIComponent(deviceId)}/topics/${encodeURIComponent(topic)}`, { method: 'DELETE' }),
      listTopics: () => adminRequest<{ topics: Array<{ topic: string; devices: number }> }>('/messaging/topics'),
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
      generate: (input: string | AiInput) =>
        adminRequest<AiAnswer>(`/ai/${encodeURIComponent(keyName)}/generate`, {
          method: 'POST',
          body: JSON.stringify(typeof input === 'string' ? { prompt: input } : input),
        }),
      /** Preview. Calls onText with each piece of the answer as it comes, and gives the whole answer at the end. */
      generateStream: async (input: string | AiInput, onText?: (text: string) => void) =>
        readAiStream(await adminRequest<Response>(`/ai/${encodeURIComponent(keyName)}/generate`, {
          method: 'POST',
          raw: true,
          body: JSON.stringify({ ...(typeof input === 'string' ? { prompt: input } : input), stream: true }),
        }), onText),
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
      /** Preview. Gives money back, all of it without `amount` (in paise). Test mode only for now. The same requestId never refunds twice. */
      refund: (orderId: string, refund: { requestId: string; amount?: number; reason?: string }) =>
        adminRequest<{ refund: { id: string; amount: number; status: 'pending' | 'processed' | 'failed' }; order: Record<string, unknown> & { id: string; status: string; refunded: number } }>(`/payments/orders/${encodeURIComponent(orderId)}/refunds`, { method: 'POST', body: JSON.stringify(refund) }),
      listOrders: (before?: string) => adminRequest<{ orders: Array<Record<string, unknown>>; next: string | null }>(`/payments/orders${before ? `?before=${encodeURIComponent(before)}` : ''}`),
      /** Subscriptions: a preview, Razorpay in test mode only. The plans are in Console > Payments. */
      subscribe: (uid: string, plan: string) => adminRequest<{ subscription: Record<string, unknown> & { id: string; status: string; checkoutUrl?: string } }>('/payments/subscriptions', { method: 'POST', body: JSON.stringify({ uid, plan }) }),
      getSubscription: (id: string) => adminRequest<{ subscription: Record<string, unknown> & { id: string; status: string } }>(`/payments/subscriptions/${encodeURIComponent(id)}`),
      listSubscriptions: (uid?: string) => adminRequest<{ subscriptions: Array<Record<string, unknown>>; next: string | null }>(`/payments/subscriptions${uid ? `?uid=${encodeURIComponent(uid)}` : ''}`),
      /** At the end of the paid time, or at once with `now`. */
      cancelSubscription: (id: string, now = false) => adminRequest<{ subscription: Record<string, unknown> & { id: string; status: string } }>(`/payments/subscriptions/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: JSON.stringify({ now }) }),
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
