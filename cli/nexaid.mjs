#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import http from 'http';
import readline from 'readline';
import { execFileSync, spawn } from 'child_process';
import { createRequire } from 'module';
import { fileURLToPath, pathToFileURL } from 'url';
import { readSources } from './sources.mjs';
import { firebaseExport, firebaseImport } from './firebase.mjs';

const DEFAULT_URL = 'http://127.0.0.1:3000';
const RC_PATH = path.join(os.homedir(), '.nexaidrc.json');
const LOCAL_CONFIG = path.join(process.cwd(), 'nexaid.config.json');

function loadRc() {
  try {
    if (fs.existsSync(RC_PATH)) return JSON.parse(fs.readFileSync(RC_PATH, 'utf-8'));
  } catch {
    // ignore corrupt rc
  }
  return { baseUrl: process.env.NEXAID_URL || DEFAULT_URL };
}

function saveRc(data) {
  fs.writeFileSync(RC_PATH, JSON.stringify(data, null, 2), { mode: 0o600 });
}

function loadLocalCfg() {
  try {
    if (fs.existsSync(LOCAL_CONFIG)) return JSON.parse(fs.readFileSync(LOCAL_CONFIG, 'utf-8'));
  } catch {
    // ignore
  }
  return {};
}

function saveLocalCfg(cfg) {
  fs.writeFileSync(LOCAL_CONFIG, JSON.stringify(cfg, null, 2), 'utf-8');
}

/** The emulator is a package of its own: in the project, next to this program, or in the NexaID source code. */
async function loadEmulator() {
  for (const from of [path.join(process.cwd(), 'package.json'), fileURLToPath(import.meta.url)]) {
    let file;
    try {
      file = createRequire(from).resolve('@nexa-cloud/emulator');
    } catch {
      continue;
    }
    return import(pathToFileURL(file).href);
  }
  const source = new URL('./emulator.mjs', import.meta.url);
  if (fs.existsSync(source)) return import(source.href);
  throw new Error('The local emulator is not installed. It is a separate, optional package (@nexa-cloud/emulator) and is not available for download yet.');
}

async function apiFetch(pathname, init = {}) {
  const rc = loadRc();
  const base = baseOf(rc);
  const headers = {
    'Content-Type': 'application/json',
    ...(rc.token ? { Authorization: `Bearer ${rc.token}` } : {}),
    ...(init.headers || {}),
  };
  const res = await fetch(`${base}${pathname}`, { ...init, headers });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && !rc.token) throw new Error('You are not signed in. Run "nexaid login" first.');
    if (res.status === 401) throw new Error('Your sign-in has ended. Run "nexaid login" again.');
    throw new Error(body?.error?.detail || body?.error?.message || body?.error || `HTTP ${res.status}`);
  }
  return body;
}
const baseOf = (rc) => (rc.baseUrl || DEFAULT_URL).replace(/\/+$/, '');

/** Asks in the terminal. Nothing is shown while a password is typed. */
function ask(question, hidden = false) {
  if (!process.stdin.isTTY) throw new Error(`${question.replace(/[:?]\s*$/, '')} is missing, and there is no terminal to ask in. See "nexaid --help".`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  if (hidden) rl._writeToOutput = (text) => { if (text.startsWith(question)) process.stdout.write(question); };
  return new Promise((done) => rl.question(question, (answer) => { rl.close(); if (hidden) console.log(); done(answer.trim()); }));
}

/** On a build server: the key file of a service account with the scope "hosting", instead of a sign-in. */
async function serviceAccount() {
  const from = process.env.NEXAID_SERVICE_ACCOUNT;
  if (!from) return null;
  const key = JSON.parse(from.trim().startsWith('{') ? from : fs.readFileSync(from, 'utf-8'));
  const base = (process.env.NEXAID_URL || DEFAULT_URL).replace(/\/+$/, '');
  const now = Math.floor(Date.now() / 1000);
  const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = `${part({ alg: 'EdDSA', typ: 'JWT', kid: key.private_key_id })}.${part({ iss: key.client_email, project_id: key.project_id, iat: now, exp: now + 300 })}`;
  const assertion = `${head}.${crypto.sign(null, Buffer.from(head), key.private_key).toString('base64url')}`;
  const post = async (url, body, token) => {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.detail || data?.error?.message || `HTTP ${res.status}`);
    return data;
  };
  const { access_token: token } = await post(`${base}/v1/admin/token`, { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion });
  return { projectId: key.project_id, base, post: (at, body) => post(`${base}/v1/admin/projects/${encodeURIComponent(key.project_id)}${at}`, body, token) };
}

const git = (...args) => {
  try {
    return execFileSync('git', args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
};

/** Every file in every subfolder, as base64 so that pictures and fonts arrive unchanged. */
function readSite(dir) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`Folder not found: ${dir}. Build your site first or pass --dir <folder>. Nothing was deployed.`);
  }
  const files = fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath || e.path, e.name))
    .map((full) => ({ path: path.relative(dir, full).split(path.sep).join('/'), content: fs.readFileSync(full).toString('base64'), encoding: 'base64' }));
  if (!files.some((f) => f.path === 'index.html')) throw new Error(`There is no index.html in ${dir}. Nothing was deployed.`);
  const secret = files.find((f) => /(^|\/)(\.env(\..*)?|\.git\/.*|.*service-account.*\.json)$/.test(f.path));
  if (secret) throw new Error(`${secret.path} does not belong on a public website. Take it out of ${dir}. Nothing was deployed.`);
  return files;
}

async function init(flags) {
  let projectId = flags.project || loadLocalCfg().projectId;
  let project;
  if (flags.create) {
    if (flags.create === true) throw new Error('Usage: nexaid init --create "<name of the new project>" [--template shop|chat|blog]');
    project = (await apiFetch('/api/projects', { method: 'POST', body: JSON.stringify({ name: String(flags.create) }) })).project;
    projectId = project.id;
    console.log(`Created project ${project.name} (${project.id})`);
  } else if (!projectId) {
    const { projects = [] } = await apiFetch('/api/projects');
    if (!projects.length) throw new Error('You have no project yet. Make one with: nexaid init --create "<name>"');
    projects.forEach((p, i) => console.log(`  ${i + 1}  ${p.name} (${p.id})`));
    const pick = projects.length === 1 ? '1' : await ask('Number of the project: ');
    if (!projects[Number(pick) - 1]) throw new Error('There is no project with this number.');
    projectId = projects[Number(pick) - 1].id;
  }
  const cfg = { ...loadLocalCfg(), projectId };
  if (flags.template) {
    const known = ['shop', 'chat', 'blog'];
    if (!known.includes(flags.template)) throw new Error(`Templates: ${known.join(', ')}`);
    const { template } = await apiFetch(`/api/public/templates/${flags.template}`);
    project ||= (await apiFetch(`/api/projects/${encodeURIComponent(projectId)}`)).project;
    const html = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    const owner = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$/.test(loadRc().email || '') ? loadRc().email.toLowerCase() : 'nobody';
    const dir = String(flags.dir || 'public');
    const files = [
      ...template.files.map((f) => [path.join(dir, path.basename(f.path)), f.path.endsWith('.html') ? f.content.replaceAll('{{name}}', () => html(project.name)) : f.content]),
      ['database.rules', template.rules.replaceAll('{{ownerEmail}}', owner)],
    ];
    const there = files.filter(([f]) => fs.existsSync(f)).map(([f]) => f);
    if (there.length && !flags.force) throw new Error(`These files exist already: ${there.join(', ')}. Use an empty folder, or --force to replace them.`);
    fs.mkdirSync(dir, { recursive: true });
    for (const [f, content] of files) fs.writeFileSync(f, content);
    Object.assign(cfg, { hosting: { ...cfg.hosting, public: dir }, database: { ...cfg.database, rules: 'database.rules' } });
    if (template.prices) {
      const at = `/api/projects/${encodeURIComponent(projectId)}/payments`;
      if (!(await apiFetch(at)).prices.length) {
        await apiFetch(`${at}/prices`, { method: 'PUT', body: JSON.stringify({ prices: template.prices }) });
        console.log(`Added ${template.prices.length} sample products to the price list of the project.`);
      }
    }
    console.log(`Wrote ${files.length} files. ${template.next}`);
  } else {
    cfg.hosting = { ...cfg.hosting, public: String(flags.dir || cfg.hosting?.public || (fs.existsSync('package.json') ? 'dist' : 'public')) };
  }
  cfg.functions ||= { source: 'functions' };
  saveLocalCfg(cfg);
  console.log(`Initialized nexaid.config.json for project "${projectId}". Next: "nexaid serve" to look at it here, "nexaid deploy" to put it online.`);
}

/** The site on this computer, with the settings of the project as Nexa Hosting gives them. */
async function serve(projectId, flags) {
  const dir = path.resolve(String(flags.dir || loadLocalCfg().hosting?.public || 'dist'));
  readSite(dir);
  const { project } = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}`);
  const init = JSON.stringify({ projectId: project.id, apiKey: project.webApiKey, baseUrl: baseOf(loadRc()) });
  const types = { html: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', ico: 'image/x-icon', woff2: 'font/woff2', wasm: 'application/wasm' };
  const port = Number(flags.port || 3000);
  const server = http.createServer((req, res) => {
    let rel;
    try {
      rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).slice(1);
    } catch {
      return void res.writeHead(400).end();
    }
    if (rel === '__/nexaid/init.json') return void res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(init);
    let file = path.resolve(dir, rel);
    if (file !== dir && !file.startsWith(dir + path.sep)) return void res.writeHead(400).end();
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      const inside = path.join(file, 'index.html');
      if (fs.existsSync(inside)) file = inside;
      else if (/\.[a-z0-9]{1,12}$/i.test(rel)) return void res.writeHead(404).end('File not found');
      else file = path.join(dir, 'index.html');
    }
    const type = types[path.extname(file).slice(1).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': /^text|json/.test(type) ? `${type}; charset=utf-8` : type, 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((done, fail) => server.once('error', fail).listen(port, '127.0.0.1', done));
  console.log(`Serving ${dir} on http://localhost:${port} with the data of project "${project.id}". Stop with Ctrl+C.`);
  if (project.appCheck?.allowLocalhost === false && !(project.appCheck.allowedOrigins || []).some((o) => o === '*' || o === `http://localhost:${port}`)) console.log(`Turn on localhost or add http://localhost:${port} under App Check in the console, or this page may not call the project.`);
}

async function deploy(flags) {
  const cfg = loadLocalCfg();
  const only = flags.only ? String(flags.only).split(',').map((s) => s.trim()) : null;
  const known = ['hosting', 'rules', 'functions'];
  if (only?.some((o) => !known.includes(o))) throw new Error(`--only takes ${known.join(', ')}`);
  const branch = flags.preview === true ? git('rev-parse', '--abbrev-ref', 'HEAD') : flags.preview;
  if (flags.preview && (!branch || branch === 'HEAD')) throw new Error('Name the preview: nexaid deploy --preview <branch>');
  const wants = (what) => (only ? only.includes(what) : what === 'hosting' || !flags.preview);
  if (flags.preview && only?.some((o) => o !== 'hosting')) throw new Error('A preview is a copy of the site only. Rules and functions belong to the live project.');

  // Everything is read before anything is changed.
  const { bundle } = wants('rules') || wants('functions') ? readSources(process.cwd(), cfg) : { bundle: {} };
  const dir = path.resolve(String(flags.dir || cfg.hosting?.public || 'dist'));
  const files = wants('hosting') ? readSite(dir) : null;
  const commit = git('rev-parse', 'HEAD');
  const site = { files, ...(flags.site ? { siteId: String(flags.site) } : {}), ...(commit ? { commit } : {}) };
  const message = String(flags.message && flags.message !== true ? flags.message : (commit && git('log', '-1', '--format=%s')) || 'CLI deployment');

  const robot = await serviceAccount();
  const projectId = flags.project || robot?.projectId || cfg.projectId;
  if (!projectId) throw new Error('No linked project. Run "nexaid init" or pass --project <id>.');
  if (robot && projectId !== robot.projectId) throw new Error(`The service account belongs to ${robot.projectId}, not to ${projectId}.`);
  const at = `/api/projects/${encodeURIComponent(projectId)}`;
  const post = (to, body) => (robot ? robot.post(to, body) : apiFetch(`${at}${to}`, { method: 'POST', body: JSON.stringify(body) }));

  if (flags.preview) {
    const { preview } = await post('/hosting/previews', { ...site, branch, message });
    console.log(`Preview of ${preview.branch}: ${preview.url}\nIt is deleted on ${preview.expiresAt.slice(0, 10)}. The live site has not changed.`);
    return;
  }
  const more = {
    ...(wants('rules') && bundle.nexadb ? { nexadb: bundle.nexadb } : {}),
    ...(wants('rules') && bundle.storageRules !== undefined ? { storageRules: bundle.storageRules } : {}),
    ...(wants('functions') && bundle.functions ? { functions: bundle.functions } : {}),
  };
  if (Object.keys(more).length) {
    if (robot) console.log('Rules and functions are left as they are: a service account can deploy the site only.');
    else {
      const res = await apiFetch(`${at}/import`, { method: 'POST', body: JSON.stringify({ bundle: more }) });
      console.log(`Published: ${res.applied.join(', ')}`);
      for (const s of res.skipped || []) console.log(`Left out: ${s}`);
    }
  }
  if (files) {
    const res = await post('/hosting/deploy', { ...site, message });
    const base = robot ? robot.base : baseOf(loadRc());
    console.log(`Deployed release ${res.release?.version || 'latest'} (${files.length} files).\n${res.url || `${base}/${flags.site ? `sites-multi/${projectId}/${flags.site}` : `sites/${projectId}`}/`}`);
  }
}

function printHelp() {
  console.log(`NEXAID Developer CLI v2.0

Usage:
  nexaid login [--email <email>] [--code <2-step code>] [--url <address of the server>]
  nexaid logout
  nexaid init [--project <projectId> | --create "<name>"] [--template shop|chat|blog] [--dir <folder>]
      makes nexaid.config.json, and with --template a working site
  nexaid serve [--port 3000]
      shows the site on this computer
  nexaid deploy [--dir <folder>] [--message <text>] [--site <siteId>] [--only hosting,rules,functions]
      puts the site, the rules and the functions of this folder online
  nexaid deploy --preview [branch]
      puts a copy of the site at an address of its own; the live site does not change
  nexaid previews [delete <id>]
  nexaid projects
  nexaid link <projectId>
  nexaid dev
  nexaid emulators:start [--port 4700] [--project <id>] [--data <folder>] [--host 127.0.0.1]
  nexaid emulators:exec "<command>" [same options]
      (the emulators need the separate package @nexa-cloud/emulator)
  nexaid rules deploy
  nexaid functions list
  nexaid functions deploy --name <fnName> --file <handler.js> [--trigger HTTPS|NexaDB|Scheduled]
  nexaid logs [--limit 20]
  nexaid config [get|set] [key] [value]
  nexaid database migrate [--apply]
  nexaid firebase:export --key <service account file of Firebase> [--out firebase-export]
      reads the users with their password hashes and all Firestore documents; Firebase is not changed
  nexaid firebase:import [folder] [--project <id>] [--only users,documents] [--overwrite] [--check <email>]
      puts them into this project; --check tries the password of one user first

On a build server set NEXAID_SERVICE_ACCOUNT to the key file (or its text) of a service account with the
scope "hosting". Then "nexaid deploy" needs no sign-in, and deploys the site only.
`);
}

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        flags[k] = true;
      } else {
        flags[k] = next;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

async function main() {
  const [, , ...rawArgs] = process.argv;
  if (rawArgs.length === 0 || rawArgs[0] === '--help' || rawArgs[0] === '-h') {
    printHelp();
    return;
  }

  const cmd = rawArgs[0];
  const sub = rawArgs[1];
  const { flags, positional } = parseFlags(rawArgs.slice(1));

  if (cmd === 'login') {
    const rc = loadRc();
    if (flags.url) rc.baseUrl = String(flags.url);
    const email = flags.email || (await ask('E-mail: '));
    // A password on the command line stays in the history of the terminal, so it is better typed here.
    const password = flags.password || (await ask('Password: ', true));
    saveRc(rc);
    const res = await apiFetch('/api/platform/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password, ...(flags.code ? { totpCode: String(flags.code) } : {}) }),
    });
    saveRc({ baseUrl: rc.baseUrl, token: res.token, email: res.user?.email });
    console.log(`Authenticated as ${res.user?.email} (${res.user?.role})`);
    return;
  }

  if (cmd === 'logout') {
    const rc = loadRc();
    delete rc.token;
    delete rc.email;
    saveRc(rc);
    console.log('Signed out of NEXAID CLI.');
    return;
  }

  if (cmd === 'config') {
    const rc = loadRc();
    if (sub === 'set' && positional[1] && positional[2]) {
      rc[positional[1]] = positional[2];
      saveRc(rc);
      console.log(`Set ${positional[1]}=${positional[2]}`);
      return;
    }
    console.log(JSON.stringify({ ...rc, token: rc.token ? '[REDACTED]' : undefined }, null, 2));
    return;
  }

  if (cmd === 'init') {
    await init(flags);
    return;
  }

  if (cmd === 'projects') {
    const data = await apiFetch('/api/projects');
    const rows = (data.projects || []).map((p) => ({
      id: p.id,
      name: p.name,
      plan: p.plan,
      region: p.region,
      users: p.authUsers?.length || 0,
    }));
    console.table(rows);
    return;
  }

  if (cmd === 'link') {
    const projectId = positional[0];
    if (!projectId) throw new Error('Usage: nexaid link <projectId>');
    const data = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}`);
    const cfg = { ...loadLocalCfg(), projectId: data.project.id };
    saveLocalCfg(cfg);
    console.log(`Linked directory to project ${data.project.name} (${data.project.id})`);
    return;
  }

  if (cmd === 'emulators:start' || cmd === 'emulators:exec') {
    const command = cmd === 'emulators:exec' ? positional[0] : undefined;
    if (cmd === 'emulators:exec' && !command) throw new Error('Usage: nexaid emulators:exec "<command>"');
    process.exitCode = await (await loadEmulator()).runEmulatorCommand(command, flags, loadLocalCfg());
    return;
  }

  if (cmd === 'deploy') return void (await deploy(flags));

  if (cmd === 'dev') {
    console.log('Starting local NEXAID development server...');
    const child = spawn('npm', ['run', 'dev'], { stdio: 'inherit', shell: false });
    child.on('exit', (code) => process.exit(code ?? 0));
    return;
  }

  if (cmd === 'firebase:export') return firebaseExport(flags);
  if (cmd === 'firebase:import') {
    const projectId = flags.project && flags.project !== true ? String(flags.project) : loadLocalCfg().projectId;
    if (!projectId && !flags.check) throw new Error('No linked project. Run "nexaid init" or pass --project <id>.');
    return firebaseImport(positional[0], flags, {
      projectId, ask,
      post: (what, body) => apiFetch(`/api/projects/${encodeURIComponent(projectId)}/import/${what}`, { method: 'POST', body: JSON.stringify(body) }),
    });
  }

  const projectId = flags.project || loadLocalCfg().projectId;
  if (!projectId && !['database'].includes(cmd)) {
    throw new Error('No linked project. Run "nexaid init" or pass --project <id>.');
  }

  if (cmd === 'serve') return void (await serve(projectId, flags));

  if (cmd === 'previews') {
    const at = `/api/projects/${encodeURIComponent(projectId)}/hosting/previews`;
    if (sub === 'delete') {
      if (!positional[1]) throw new Error('Usage: nexaid previews delete <id>');
      await apiFetch(`${at}/${encodeURIComponent(positional[1])}`, { method: 'DELETE' });
      console.log('Deleted.');
      return;
    }
    const { previews, testProjectId } = await apiFetch(at);
    for (const p of previews) console.log(`${p.id}  ${p.branch}  until ${p.expiresAt.slice(0, 10)}\n  ${p.url}`);
    if (!previews.length) console.log('No previews. Make one with: nexaid deploy --preview');
    if (!testProjectId) console.log('No test project is chosen, so previews get no data. Choose one in the console under Hosting.');
    return;
  }

  if (cmd === 'rules' && sub === 'deploy') {
    const { nexadb, storageRules } = readSources(process.cwd(), loadLocalCfg()).bundle;
    if (!nexadb && storageRules === undefined) throw new Error('nexaid.config.json names no rules. Add "database": { "rules": "database.rules" } or "storage": { "rules": "storage.rules" }.');
    const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/import`, {
      method: 'POST',
      body: JSON.stringify({ bundle: { ...(nexadb ? { nexadb } : {}), ...(storageRules !== undefined ? { storageRules } : {}) } }),
    });
    console.log(`Published in ${projectId}: ${res.applied.join(', ')}`);
    return;
  }

  if (cmd === 'functions' && sub === 'list') {
    const data = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}`);
    console.table(
      (data.project?.functions || []).map((f) => ({
        id: f.id,
        name: f.name,
        trigger: f.trigger,
        invocations24h: f.invocations24h,
        avgLatencyMs: f.avgLatencyMs,
      }))
    );
    return;
  }

  if (cmd === 'functions' && sub === 'deploy') {
    const fnName = flags.name;
    const filePath = flags.file;
    if (!fnName || !filePath) {
      throw new Error('Usage: nexaid functions deploy --name <fnName> --file <path.js>');
    }
    const code = fs.readFileSync(path.resolve(String(filePath)), 'utf-8');
    const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/functions`, {
      method: 'POST',
      body: JSON.stringify({
        name: fnName,
        trigger: flags.trigger || 'HTTPS',
        code,
      }),
    });
    console.log(`Deployed function "${res.fn?.name}" (${res.fn?.trigger})`);
    return;
  }

  if (cmd === 'logs') {
    const data = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}`);
    const limit = Number(flags.limit || 20);
    const logs = (data.project?.functionLogs || []).slice(0, limit);
    for (const l of logs) {
      console.log(`[${l.timestamp}] [${l.severity}] ${l.functionName} (${l.durationMs}ms): ${l.message}`);
    }
    return;
  }

  if (cmd === 'database' && sub === 'migrate') {
    const apply = Boolean(flags.apply);
    const res = await apiFetch('/api/admin/migrations/run', {
      method: 'POST',
      body: JSON.stringify({ dryRun: !apply }),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  printHelp();
  throw new Error(`Unknown command: ${rawArgs.join(' ')}`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
