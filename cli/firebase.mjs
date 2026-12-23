import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

// Moving from Firebase: firebase:export reads a Firebase project into a folder, firebase:import sends the folder to Nexa.
// The folder holds users.json (the format of "firebase auth:export"), hash-config.json and firestore.jsonl.

const fbDocuments = (projectId, database) => `projects/${projectId}/databases/${database}/documents`;

/** Only for tests: an own server on this computer in place of Google. */
function fbHost(name) {
  const own = process.env.NEXAID_TEST_GOOGLE;
  return own && /^http:\/\/127\.0\.0\.1:\d+$/.test(own) ? `${own}/${name}` : `https://${name}.googleapis.com`;
}

async function fbToken(key) {
  const now = Math.floor(Date.now() / 1000);
  const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iss: key.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
  const assertion = `${body}.${crypto.sign('sha256', Buffer.from(body), key.private_key).toString('base64url')}`;
  const res = await fetch(`${fbHost('oauth2')}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || !out.access_token) throw new Error(`Google did not accept the service account key: ${out.error_description || out.error || `HTTP ${res.status}`}`);
  return { value: out.access_token, until: Date.now() + (Number(out.expires_in) || 3600) * 1000 - 300_000 };
}

function fbClient(key) {
  let token;
  return async (host, at, init = {}) => {
    for (let i = 0; ; i++) {
      if (!token || Date.now() > token.until) token = await fbToken(key);
      let res;
      try {
        res = await fetch(`${fbHost(host)}/${at}`, { ...init, headers: { Authorization: `Bearer ${token.value}`, 'Content-Type': 'application/json' } });
      } catch (err) {
        if (i >= 4) throw err;
      }
      if (res?.ok) return res.json();
      if (res && (i >= 4 || (res.status !== 429 && res.status < 500))) {
        const body = await res.json().catch(() => ({}));
        const problem = Array.isArray(body) ? body[0]?.error : body.error;
        throw Object.assign(new Error(problem?.message || `HTTP ${res.status}`), { status: res.status });
      }
      await new Promise((r) => setTimeout(r, 500 * 2 ** i));
    }
  };
}

const plainBase64 = (v) => Buffer.from(String(v || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');

export async function firebaseExport(flags) {
  if (!flags.key || flags.key === true) throw new Error('Pass the key file of a Firebase service account: --key service-account.json\nFirebase console, Project settings, Service accounts, Generate new private key.');
  let key;
  try {
    key = JSON.parse(fs.readFileSync(String(flags.key), 'utf-8'));
  } catch {
    throw new Error(`Cannot read the key file ${flags.key}.`);
  }
  if (key.type !== 'service_account' || !key.private_key || !key.client_email || !key.project_id) throw new Error('This is not the key file of a service account.');
  const out = path.resolve(String(flags.out && flags.out !== true ? flags.out : 'firebase-export'));
  if (fs.existsSync(out) && fs.readdirSync(out).length) throw new Error(`The folder ${out} is not empty. Choose another one with --out.`);
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  fs.chmodSync(out, 0o700);
  const save = (name, text) => fs.writeFileSync(path.join(out, name), text, { mode: 0o600 });
  const google = fbClient(key);
  const project = encodeURIComponent(key.project_id);

  // Users.
  const users = [];
  try {
    for (let next = ''; ;) {
      const page = await google('identitytoolkit', `v1/projects/${project}/accounts:batchGet?maxResults=1000${next ? `&nextPageToken=${encodeURIComponent(next)}` : ''}`);
      for (const { localId, email, emailVerified, passwordHash, salt, displayName, photoUrl, createdAt, lastLoginAt, phoneNumber, providerUserInfo, customAttributes, disabled, mfaInfo } of page.users || []) {
        // Without the right to read them, Google sends the word REDACTED in place of the hashes.
        const hash = plainBase64(passwordHash);
        const known = hash.length >= 32;
        users.push({ localId, email, emailVerified, ...(known ? { passwordHash: hash.toString('base64'), salt: plainBase64(salt).toString('base64') } : {}), displayName, photoUrl, createdAt, lastSignedInAt: lastLoginAt, phoneNumber, providerUserInfo, customAttributes, disabled, ...(mfaInfo?.length ? { mfaInfo: mfaInfo.map(() => ({})) } : {}) });
      }
      next = page.nextPageToken;
      if (!next || !page.users?.length) break;
    }
  } catch (err) {
    if (err.status !== 404 && !/CONFIGURATION_NOT_FOUND/.test(err.message)) throw new Error(`Users: ${err.message}`);
    console.log('This Firebase project does not use Authentication.');
  }
  save('users.json', `${JSON.stringify({ users }, null, 1)}\n`);
  const hashed = users.filter((u) => u.passwordHash).length;
  console.log(`Users: ${users.length}, ${hashed} of them with a password hash.`);
  if (hashed) {
    const config = await google('identitytoolkit', `admin/v2/projects/${project}/config`).then((c) => c.signIn?.hashConfig, () => null);
    if (config?.signerKey) save('hash-config.json', `${JSON.stringify({ algorithm: config.algorithm, base64_signer_key: config.signerKey, base64_salt_separator: config.saltSeparator, rounds: config.rounds, mem_cost: config.memoryCost }, null, 2)}\n`);
    else console.log('Google did not give out the password hash parameters. Copy them from the Firebase console (Authentication, Users, the three dots, "Password hash parameters") into hash-config.json.');
  }
  const noHash = users.filter((u) => !u.passwordHash && u.providerUserInfo?.some((p) => p.providerId === 'password')).length;
  if (noHash) console.log(`${noHash} users have a password but Google did not give out its hash. The service account needs the role "Firebase Authentication Admin".`);

  // Documents, all collections and subcollections in one row.
  const database = String(flags.database && flags.database !== true ? flags.database : '(default)');
  const parent = fbDocuments(key.project_id, database);
  const file = fs.openSync(path.join(out, 'firestore.jsonl'), 'w', 0o600);
  let count = 0;
  try {
    for (let last = ''; ;) {
      const rows = await google('firestore', `v1/${parent}:runQuery`, {
        method: 'POST',
        body: JSON.stringify({ structuredQuery: { from: [{ allDescendants: true }], orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }], limit: 300, ...(last ? { startAt: { values: [{ referenceValue: last }], before: false } } : {}) } }),
      });
      const docs = rows.map((r) => r.document).filter(Boolean);
      for (const doc of docs) fs.writeSync(file, `${JSON.stringify(doc)}\n`);
      count += docs.length;
      if (docs.length < 300) break;
      last = docs[docs.length - 1].name;
      if (count % 3000 === 0) console.log(`Documents: ${count} …`);
    }
  } catch (err) {
    if (err.status !== 404) throw new Error(`Firestore: ${err.message}`);
    console.log('This Firebase project has no Firestore database.');
  } finally {
    fs.closeSync(file);
  }
  console.log(`Documents: ${count}.\n\nSaved in ${out}. Firebase was not changed.\nThe folder holds personal data and password hashes: keep it secret, and delete it after the import.\nNext: nexaid firebase:import ${path.relative(process.cwd(), out) || '.'}`);
}

/** users.json of this program or of "firebase auth:export", and firestore.jsonl. */
function readFolder(folder) {
  const read = (name) => {
    const file = path.join(folder, name);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null;
  };
  const json = (name) => {
    const text = read(name);
    if (text === null) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${name} is not correct JSON.`);
    }
  };
  const users = json('users.json');
  if (users && !Array.isArray(users.users)) throw new Error('users.json has no list "users". Make it with: firebase auth:export users.json --format=json');
  return { users: users?.users || [], hash: json('hash-config.json'), documents: path.join(folder, 'firestore.jsonl') };
}

/** The same steps as on the server, so that a wrong key is noticed before anybody is imported. */
function passwordFits(password, user, c) {
  const key = crypto.scryptSync(password, Buffer.concat([plainBase64(user.salt), plainBase64(c.base64_salt_separator)]), 32, { N: 2 ** c.mem_cost, r: c.rounds, p: 1, maxmem: 64 * 1024 * 1024 });
  const cipher = crypto.createCipheriv('aes-256-ctr', key, Buffer.alloc(16));
  return Buffer.concat([cipher.update(plainBase64(c.base64_signer_key)), cipher.final()]).equals(plainBase64(user.passwordHash));
}

export async function firebaseImport(folderName, flags, { projectId, ask, post }) {
  const folder = path.resolve(folderName || 'firebase-export');
  if (!fs.existsSync(folder)) throw new Error(`There is no folder ${folder}. Make it with "nexaid firebase:export", or pass another one.`);
  const only = flags.only && flags.only !== true ? String(flags.only).split(',').map((s) => s.trim()) : ['users', 'documents'];
  if (only.some((o) => !['users', 'documents'].includes(o))) throw new Error('--only takes users, documents');
  const { users, hash, documents } = readFolder(folder);
  if (users.some((u) => u.passwordHash) && !hash && (only.includes('users') || flags.check)) {
    throw new Error('hash-config.json is missing. Copy the "Password hash parameters" from the Firebase console (Authentication, Users, the three dots) into it:\n{ "algorithm": "SCRYPT", "base64_signer_key": "...", "base64_salt_separator": "...", "rounds": 8, "mem_cost": 14 }');
  }
  if (flags.check) {
    const user = users.find((u) => u.email?.toLowerCase() === String(flags.check).toLowerCase());
    if (!user?.passwordHash) throw new Error(`There is no user ${flags.check} with a password in users.json.`);
    if (!passwordFits(await ask(`Password of ${user.email}: `, true), user, hash)) throw new Error('This password does not fit. Either it is wrong, or hash-config.json belongs to another project. Nothing was imported.');
    console.log('The password fits: the people can go on with their old passwords.');
    if (!projectId) return;
  }

  const skipped = new Map();
  const note = (list) => {
    for (const s of list || []) skipped.set(s.reason, [...(skipped.get(s.reason) || []), s.id]);
  };
  const say = () => {
    for (const [reason, ids] of skipped) console.log(`Left out, because ${reason}: ${ids.length} (${ids.slice(0, 5).join(', ')}${ids.length > 5 ? ', …' : ''})`);
    skipped.clear();
  };
  if (only.includes('users') && users.length) {
    const sum = { imported: 0, withPassword: 0, secondStep: 0 };
    for (let i = 0; i < users.length; i += 500) {
      const r = await post('users', { users: users.slice(i, i + 500), ...(hash ? { hash } : {}) });
      for (const k of Object.keys(sum)) sum[k] += r[k];
      note(r.skipped);
    }
    console.log(`Users: ${sum.imported} imported, ${sum.withPassword} of them with their password.`);
    say();
    const none = sum.imported - sum.withPassword;
    if (none) console.log(`${none} users have no password: they can sign in with a code by phone, or choose a password with "Forgot password".`);
    if (sum.secondStep) console.log(`${sum.secondStep} users had a second step in Firebase. It cannot be moved; they have to set it up again.`);
  }
  if (only.includes('documents') && fs.existsSync(documents)) {
    let [imported, renamed, part, bytes, line] = [0, 0, [], 0, 0];
    const send = async () => {
      if (!part.length) return;
      const r = await post('documents', { documents: part, overwrite: flags.overwrite === true });
      imported += r.imported;
      renamed += r.renamed;
      note(r.skipped);
      [part, bytes] = [[], 0];
    };
    let rest = '';
    const take = async (text) => {
      line += 1;
      if (!text.trim()) return;
      let doc;
      try {
        doc = JSON.parse(text);
      } catch {
        throw new Error(`firestore.jsonl: line ${line} is not correct. ${imported} documents were imported before it.`);
      }
      // A request may have 15 MB and 500 documents.
      if (part.length >= 500 || bytes + text.length > 4_000_000) await send();
      part.push(doc);
      bytes += text.length;
    };
    for await (const chunk of fs.createReadStream(documents, { encoding: 'utf-8' })) {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop();
      for (const l of lines) await take(l);
    }
    await take(rest);
    await send();
    console.log(`Documents: ${imported} imported.`);
    say();
    if (renamed) console.log(`${renamed} documents have a new path here, because their old ID has characters that are not possible. The old path is in the field "firestorePath".`);
  }
  console.log(`Done. You can run the import again: what is there already stays as it is. Now delete the folder ${folder}, it holds password hashes.`);
}
