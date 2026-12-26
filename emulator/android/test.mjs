// Plays NexaID and Nexa Push, drives the emulator with adb, and measures. node test.mjs APK
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import * as webpush from 'web-push';
import { WebSocketServer } from 'ws';

const API = Number(process.env.API), APP = 'com.nexatest.push';
const keys = webpush.generateVAPIDKeys();
const random = (n) => crypto.randomBytes(n).toString('base64url');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const adb = (...a) => execFileSync('adb', a, { encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] });
const sh = (c) => { try { return adb('shell', c); } catch (e) { return String(e.stdout || e.message); } };

// --- the server ---
let phone = null, device = null, taps = 0;
const calls = [];
const line = (o) => phone?.open?.write(`${JSON.stringify(o)}\n`);
// Sign-in, database and files for Features.kt, as the real server answers.
const docs = new Map(), files = new Map(), lives = new Map();
let token = null, renewed = 0;
const snapshot = (ws, w) => ws.send(JSON.stringify({ type: 'snapshot', subscriptionId: w.subscriptionId, docs: [...docs].filter(([k]) => k === `${w.collection}/${w.docId}`).map(([k, data]) => ({ id: k.split('/')[1], data })) }));
const changed = () => { for (const [ws, w] of lives) snapshot(ws, w); };
function features(call, req, b) {
  const user = () => { token = `id_${random(12)}`; return [200, { idToken: token, refreshToken: `r_${++renewed}`, user: { uid: 'u1' } }]; };
  if (call === 'POST /auth/signin') return b.password === 'Str0ng!Password' ? user() : [401, { error: 'INVALID_CREDENTIALS' }];
  if (call === 'POST /auth/refresh') return b.refreshToken === `r_${renewed}` ? user() : [401, { error: 'INVALID_REFRESH_TOKEN' }];
  const file = /^GET \/files\/(\w+)$/.exec(call); if (file) return [200, files.get(file[1])];
  if (!/^\w+ \/(auth\/|databases\/|storage)/.test(call)) return null;
  if (!token || req.headers.authorization !== `Bearer ${token}`) return [401, { error: 'UNAUTHENTICATED' }];
  if (call === 'GET /auth/user') return [200, { user: { uid: 'u1' } }];
  if (call === 'POST /auth/signout') { token = null; return [200, { ok: true }]; }
  if (call === 'POST /storage') { const id = random(8).replace(/\W/g, 'x'); files.set(id, Buffer.from(b.contentBase64, 'base64')); return [201, { file: { id } }]; }
  const link = /^GET \/storage\/(\w+)\/signed-url$/.exec(call); if (link) return [200, { signedUrl: `/v1/projects/p/files/${link[1]}` }];
  if (call === 'POST /databases/default:commit') { for (const w of b.writes) docs.set(`${w.collection}/${w.docId}`, w.data); changed(); return [200, {}]; }
  if (call === 'POST /databases/default:runQuery') return [200, { documents: [...docs].filter(([k, d]) => k.startsWith(`${b.collection}/`) && b.where.every((w) => w.op === '>' && d[w.field] > w.value)).slice(0, b.limit).map(([, data]) => ({ data })) }];
  const [, method, key] = /^(\w+) \/databases\/default\/documents\/(\w+\/\w+)$/.exec(call) ?? [];
  if (!key) return [404, { error: 'NOT_FOUND' }];
  if (key.startsWith('closed/')) return [403, { error: { message: 'PERMISSION_DENIED' } }];
  if (method === 'PUT') docs.set(key, b); else if (!docs.has(key)) return [404, { error: 'NOT_FOUND' }]; else if (method === 'PATCH') docs.set(key, { ...docs.get(key), ...b }); else if (method === 'DELETE') docs.delete(key);
  if (key === 'notes/cut') for (const ws of [...lives.keys()]) ws.terminate(); else changed();
  return [200, { data: docs.get(key) ?? null }];
}
const sockets = new WebSocketServer({ noServer: true });
const server = http.createServer(async (req, res) => {
  const parts = []; for await (const c of req) parts.push(c);
  const b = parts.length ? JSON.parse(Buffer.concat(parts).toString() || '{}') : {};
  const answer = (status, body) => { res.writeHead(status, body ? { 'Content-Type': 'application/json' } : {}); res.end(body && JSON.stringify(body)); };
  const call = `${req.method} ${req.url.replace('/v1/projects/p', '')}`;
  calls.push(call);
  const own = features(call, req, b);
  if (own) { if (Buffer.isBuffer(own[1])) { res.writeHead(200); res.end(own[1]); } else answer(...own); return; }
  if (call === 'GET /messaging/nexa-push-key') return answer(200, { publicKey: keys.publicKey });
  if (call === 'POST /messaging/devices') { device = { id: b.deviceId ?? `dev_${random(6)}`, ...b.nexaPush }; return answer(201, { device: { id: device.id } }); }
  if (req.method === 'DELETE' && /\/messaging\/devices\//.test(req.url)) { device = null; return answer(200, { deleted: true }); }
  if (/\/opened$/.test(req.url)) { taps++; return answer(200, { counted: true }); }
  if (call === 'POST /push/v1/phones') { phone = { secret: random(24), waiting: [], open: null }; return answer(201, { phone: phone.secret }); }
  if (!phone || req.headers.authorization !== `Bearer ${phone.secret}`) return answer(401, { error: 'UNKNOWN_PHONE' });
  if (call === 'POST /push/v1/phone/apps') { phone.token = b.token; return answer(200, { endpoint: `http://10.0.2.2:8788/push/p/${random(40)}` }); }
  if (call === 'DELETE /push/v1/phone') { phone.open?.end(); phone = null; return answer(204); }
  if (call === 'POST /push/v1/phone/acks') { for (const m of phone.waiting) if (b.ids.includes(m.id)) m.done(Date.now() - m.sent); phone.waiting = phone.waiting.filter((m) => !b.ids.includes(m.id)); return answer(204); }
  if (call === 'GET /push/v1/phone/messages') {
    const mine = phone;
    phone.open?.end();
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    phone.open = res;
    res.on('close', () => { if (mine.open === res) mine.open = null; });
    line({ t: 'hello', pingSeconds: 240 });
    for (const m of phone.waiting) line(m.line);
    return;
  }
  answer(404, { error: 'NOT_FOUND' });
}).listen(8788, '0.0.0.0');
server.on('upgrade', (req, socket, head) => sockets.handleUpgrade(req, socket, head, (ws) => {
  ws.on('message', (m) => { const w = JSON.parse(String(m)); lives.set(ws, w); snapshot(ws, w); });
  ws.on('close', () => lives.delete(ws)); ws.on('error', () => {});
}));

let n = 0;
/** Encrypted as NexaID does it. Gives a promise with the time until the phone confirmed it. */
function send() {
  const title = `m${++n}`, id = random(16);
  const { body } = webpush.generateRequestDetails({ endpoint: 'https://x.test/p', keys: { p256dh: device.p256dh, auth: device.auth } }, JSON.stringify({ id: `push_${title}`, title, body: 'नमस्ते', link: `https://x.test/${title}`, tag: title, data: {} }), { vapidDetails: { subject: 'https://x.test', ...keys }, contentEncoding: 'aes128gcm' });
  let done; const time = new Promise((r) => { done = r; });
  const m = { id, sent: Date.now(), done, line: { t: 'message', id, app: phone.token, urgency: 'high', at: Date.now(), body: body.toString('base64') } };
  phone.waiting.push(m); line(m.line);
  return { title, time };
}

// --- the phone ---
const log = [];
let reading = null;
function watch() { reading?.kill(); reading = spawn('adb', ['logcat', '-v', 'raw', '-s', 'NEXATEST:I', 'nexaid:I', 'AndroidRuntime:E']); reading.stdout.on('data', (d) => { for (const l of String(d).split(/\r?\n/)) if (l && !l.startsWith('---')) { log.push(l); console.log('   ', l); } }); }
const until = async (f, seconds) => { for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(100)) { const v = f(); if (v) return v; } return f(); };
let bad = 0;
// GitHub keeps only ten notices of a step, so they go together at the end.
const results = [];
const check = (what, ok, more = '') => { if (!ok) bad++; const l = `${ok ? 'PASS' : 'FAIL'} ${what}${more && `: ${more}`}`; results.push(l); console.log(l); };
// Flight mode, as a person would do it: with the two switches alone some Android versions bring the network back by themselves.
const reaches = () => / 0% packet loss/.test(sh('ping -c 1 -W 2 10.0.2.2'));
const network = (on) => {
  if (API >= 30) { sh(`cmd connectivity airplane-mode ${on ? 'disable' : 'enable'}`); return; }
  if (API < 28) { sh(`settings put global airplane_mode_on ${on ? 0 : 1}`); sh(`su 0 am broadcast -a android.intent.action.AIRPLANE_MODE --ez state ${!on}`); return; }
  sh(`svc data ${on ? 'enable' : 'disable'}`); sh(`svc wifi ${on ? 'enable' : 'disable'}`);
};
const start = (what) => sh(`am start -W -n ${APP}/.Main --es do ${what}`);
const shown = (title) => sh('dumpsys notification --noredact').includes(`android.title=String (${title})`);
/** One message must come within these seconds, be shown, and come once. */
async function arrives(what, seconds) {
  const m = send(), ms = await Promise.race([m.time, wait(seconds * 1000).then(() => null)]);
  const seen = ms !== null && await until(() => shown(m.title), 8);
  check(what, seen, ms === null ? `not in ${seconds} s` : `${ms} ms${seen ? '' : ', but it is not shown'}`);
  if (ms === null) phone.waiting = [];
  return m;
}

try {
  adb('install', '-r', process.argv[2]);
  if (API >= 33) sh(`pm grant ${APP} android.permission.POST_NOTIFICATIONS`);
  sh('logcat -c'); watch();
  sh('input keyevent 82');
  // The very first start of the app happens without a network.
  check('test: there is a network after the start of the emulator', await until(reaches, 90));
  network(false); await wait(5000);
  check('test: the network is off', !reaches());
  start('start'); await wait(8000);
  check('first start without a network: it waits, no error', !log.some((l) => l.startsWith('ERROR')) && !phone);
  network(true);
  const began = Date.now(), up = await until(() => phone?.open && device, 90);
  check('starts and connects', up, up ? `${Date.now() - began} ms` : `phone ${Boolean(phone)}, connection ${Boolean(phone?.open)}, device ${Boolean(device)}; calls: ${calls.join(', ') || 'none'}`);
  if (!up) { log.push(...sh('logcat -d -t 400').split(/\r?\n/).filter((l) => /nexatest|nexaid|NexaPush|AndroidRuntime|ActivityManager: (Start|Force|Back)/i.test(l)).slice(-25)); throw new Error('no connection, so nothing more to test'); }
  start('features');
  await until(() => log.includes('features done'), 120);
  const steps = log.filter((l) => l.startsWith('feature '));
  for (const s of steps) check(s.slice(13), s.startsWith('feature PASS'), log.find((l) => l.startsWith(`problem ${s.slice(13)}`)) ?? '');
  check('all parts of the SDK ran', steps.length === 9, `${steps.length} of 9`);
  await arrives('app open', 10);
  sh('input keyevent 3'); await wait(3000);
  await arrives('app in the background', 10);
  // Swiped away from the list of apps.
  const task = /taskId=(\d+): com\.nexatest\.push/.exec(sh('am stack list'))?.[1];
  if (task) { sh(`am ${API >= 31 ? 'stack remove' : 'stack remove'} ${task}`); await wait(5000); }
  await until(() => phone.open, 20);
  await arrives('app swiped away', 20);
  sh('input keyevent 223'); await wait(2000);
  // Long after the app was last seen, as on a phone in a pocket. Right after it Android is more generous.
  await wait(45_000);
  const pid = sh(`pidof ${APP}`).trim();
  sh(`su 0 kill -9 ${pid}`);
  check('Android starts the ended process again', await until(() => phone.open && sh(`pidof ${APP}`).trim() !== pid && sh(`pidof ${APP}`).trim(), 90));
  await arrives('after the process was ended', 20);
  // From Android 12 on the system may refuse the lasting connection now. Then the phone looks for messages from time to time.
  const lasting = () => /isForeground=true/.test(sh(`dumpsys activity services ${APP}`));
  if (!lasting()) {
    check('Android refused the lasting connection: it ends', await until(() => !phone.open, 180));
    const m = send();
    await wait(1000);
    sh(`su 0 am broadcast -n ${APP}/com.nexaid.sdk.NexaPushStart`);
    const ms = await Promise.race([m.time, wait(20_000).then(() => null)]);
    check('the look that comes every 15 minutes brings the message', ms !== null && await until(() => shown(m.title), 8), `${ms} ms`);
    start('start'); await until(() => phone.open && lasting(), 30);
    check('opening the app brings the lasting connection back', Boolean(phone.open) && lasting());
    sh('input keyevent 3'); await wait(1000); sh('input keyevent 223'); await wait(1000);
  } else check('the lasting connection is there again', true);

  sh('dumpsys battery unplug'); sh('dumpsys deviceidle enable'); await wait(1000);
  const doze = sh('dumpsys deviceidle force-idle').trim(); await wait(15_000);
  await arrives(`deep sleep (doze), screen off [${sh('dumpsys deviceidle get deep').trim() || doze}]`, 30);
  sh('dumpsys deviceidle unforce');
  if (API >= 28) { sh('cmd power set-mode 1'); sh(`am set-standby-bucket ${APP} rare`); await wait(5000); await arrives('battery saver on, app rarely used', 30); sh('cmd power set-mode 0'); }
  sh('dumpsys battery reset');

  // No network for a while: everything comes afterwards, in order, once.
  network(false); await wait(20_000);
  check('test: the network stayed off', !reaches());
  const missed = [send(), send(), send()];
  network(true);
  const began3 = Date.now();
  const there = await until(reaches, 120) ? Date.now() : null;
  check('test: the network is back', there, `${Date.now() - began3} ms after flight mode was switched off`);
  const all = await Promise.race([Promise.all(missed.map((m) => m.time)), wait(90_000).then(() => null)]);
  const took = Date.now() - (there ?? began3), names = missed.map((m) => `got ${m.title}`).join();
  // The lines of the app arrive a moment after the confirmation.
  const order = () => log.filter((l) => l.startsWith('got ')).slice(-3).join();
  check('three messages from the time without network, in order', all && await until(() => order() === names, 15) && took < 20_000, all ? `${took} ms after the network was there; ${order()}` : 'not in 90 s');

  // A restart of the phone. The app is not opened.
  phone.open?.destroy(); const before = log.length;
  reading.kill(); adb('reboot'); await wait(15_000);
  await until(() => sh('getprop sys.boot_completed').trim() === '1', 240); watch(); sh('input keyevent 82');
  check('connects by itself after a restart of the phone', await until(() => phone.open, 150));
  await arrives('after a restart, app not opened', 20);

  // The tap opens the app and is counted once.
  sh(`am start -W -n ${APP}/.Main --es nexa_message_id push_m1 --es nexa_link https://x.test/m1`);
  check('a tap is counted, and gives the link', await until(() => taps === 1 && log.slice(before).includes('link https://x.test/m1'), 20));

  start('stop');
  check('stop: nothing is left', await until(() => !phone && !device && !/NexaPushService/.test(sh(`dumpsys activity services ${APP}`)), 20));
  const got = log.filter((l) => l.startsWith('got '));
  check('no message came twice', new Set(got).size === got.length, `${got.length} messages`);
  check('no crash', !log.some((l) => /FATAL EXCEPTION/.test(l)));
} catch (e) { check('the test itself', false, String(e.stack || e).replace(/\s+/g, ' ').slice(0, 300)); }
console.log(`::${bad ? 'error' : 'notice'} title=Android ${API}::${[...results, `RESULT ${bad} failed`, ...(bad ? ['Last lines of the app:', ...log.slice(-40).map((l) => l.slice(0, 220))] : [])].join('%0A')}`);
reading?.kill();
process.exit(bad ? 1 : 0);
