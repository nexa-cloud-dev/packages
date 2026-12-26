// Starts the emulator for a folder with nexaid.config.json, and runs a command with it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { RulesKind } from '../../rules/src/index.ts';
import { startEmulator } from './server.ts';

export interface RunOptions { project?: string; port?: number; config?: string; data?: string; save?: boolean; from?: string; origins?: string[] }
interface Config { projectId?: string; private_key?: unknown; database?: { rules?: string }; storage?: { rules?: string }; emulator?: { port?: number } }
const KINDS = ['database', 'storage'] as const;

/** The emulator is for made-up data. Somebody who gives it a real key has mixed something up. */
function noRealKeys(): void {
  for (const name of ['NEXAID_SERVICE_ACCOUNT', 'NEXAID_TOKEN', 'NEXAID_DEPLOY_KEY']) {
    if (process.env[name]) throw new Error(`${name} is set. The emulator never needs a real key. Start it again without it: env -u ${name} npx @nexa-cloud/emulator start`);
  }
}


/** With a command: runs it while the emulator is there, and gives its exit code. Without: until Ctrl+C. */
export async function run(o: RunOptions, command?: string): Promise<number> {
  noRealKeys();
  const configFile = path.resolve(o.config ?? 'nexaid.config.json');
  if (o.config && !fs.existsSync(configFile)) throw new Error(`There is no file ${configFile}`);
  const config = (fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : {}) as Config;
  if (config.private_key) throw new Error(`${configFile} is a real key. The emulator never needs one.`);
  const port = o.port ?? config.emulator?.port ?? 4700;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('--port must be a number such as 4700');
  const files: Partial<Record<RulesKind, string>> = {};
  for (const kind of KINDS) if (config[kind]?.rules) files[kind] = path.resolve(path.dirname(configFile), config[kind].rules);
  const read = (kind: RulesKind): string => fs.readFileSync(files[kind]!, 'utf8');

  // A command begins with nothing every time, unless a folder is named.
  const save = o.save ?? (Boolean(o.data) || !command);
  const project = o.project ?? config.projectId ?? 'demo-app';
  const emulator = await startEmulator({
    project, port, folder: save ? path.resolve(o.data ?? '.nexa-emulator') : null, origins: o.origins ?? [],
    rules: Object.fromEntries(KINDS.filter((k) => files[k]).map((k) => [k, read(k)])),
    say: command ? () => {} : (line) => console.log(line),
  });
  if (o.from) emulator.store.import(JSON.parse(fs.readFileSync(o.from, 'utf8')));

  if (command) {
    const child = spawn(command, { shell: true, stdio: 'inherit', env: { ...process.env, NEXAID_EMULATOR_HOST: emulator.url.slice(7), NEXAID_PROJECT_ID: project, NEXAID_API_KEY: 'emulator-api-key' } });
    const code = await new Promise<number>((done) => { child.once('error', () => done(1)); child.once('exit', (c) => done(c ?? 1)); });
    await emulator.stop();
    return code;
  }
  for (const kind of KINDS) {
    if (!files[kind]) { console.log(`${kind} rules: signed-in people may do everything, as in a new project`); continue; }
    fs.watchFile(files[kind], { interval: 500 }, () => {
      try { emulator.setRules(kind, read(kind)); console.log(`${kind} rules: read again`); } catch (err) { console.error(`${(err as Error).message}\nThe rules before stay in use.`); }
    });
  }
  console.log(`\nNexa emulator for "${project}": ${emulator.url}\nIn your app: connectEmulator(app, '${emulator.url}')\nThis is not the real service, and nothing leaves this computer. End it with Ctrl+C.\n`);
  await new Promise<void>((done) => { for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => done()); });
  for (const f of Object.values(files)) fs.unwatchFile(f);
  await emulator.stop();
  return 0;
}

/** What `nexaid emulators:start` and `nexaid emulators:exec` of @nexa-cloud/cli call. */
export function runEmulatorCommand(command: string | undefined, flags: Record<string, unknown>): Promise<number> {
  const text = (k: string): string | undefined => (typeof flags[k] === 'string' ? flags[k] : undefined);
  if (text('host') && text('host') !== '127.0.0.1') throw new Error('The emulator listens only on this computer (127.0.0.1).');
  return run({ project: text('project'), data: text('data'), config: text('config'), ...(flags.port === undefined ? {} : { port: Number(flags.port) }) }, command);
}
