// npx @nexa-cloud/emulator start
import { parseArgs } from 'node:util';
import { run } from './run.ts';

const HELP = `The local emulator of Nexa: sign-in, database, rules, files and live updates on your own computer.

  npx @nexa-cloud/emulator start [options]
  npx @nexa-cloud/emulator exec "npm test" [options]   Runs a command with an empty emulator, then ends

  --project <id>        The project ID your app uses (default: projectId in nexaid.config.json, or "demo-app")
  --port <number>       Default 4700
  --config <file>       Default nexaid.config.json. Its database.rules and storage.rules are used, and read again when they change
  --data <folder>       Where users, documents and files are kept (start: .nexa-emulator, exec: nowhere)
  --no-save             Keep nothing after the end
  --from <file>         Begin with this start data. It takes the place of what is in the folder
  --allow-origin <url>  A website besides http://localhost that may use the emulator. Can be given more than once

It listens only on this computer (127.0.0.1), needs no account and no internet, and sends nothing to anybody.
Not in the emulator: functions, messages, payments, hosting, AI, organizations.`;

async function main(): Promise<number> {
  const { values: v, positionals: [what, command] } = parseArgs({
    allowPositionals: true,
    options: {
      project: { type: 'string' }, port: { type: 'string' }, config: { type: 'string' }, data: { type: 'string' }, from: { type: 'string' },
      'no-save': { type: 'boolean' }, 'allow-origin': { type: 'string', multiple: true }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (v.help || !(what === 'start' || (what === 'exec' && command))) { console.log(HELP); return v.help || !what ? 0 : 1; }
  return run({ ...v, port: v.port === undefined ? undefined : Number(v.port), save: v['no-save'] ? false : undefined, origins: v['allow-origin'] }, what === 'exec' ? command : undefined);
}
main().then((code) => process.exit(code), (err: unknown) => {
  const e = err as NodeJS.ErrnoException;
  console.error(e.code === 'EADDRINUSE' ? 'This port is in use. Choose another one with --port.' : e.message);
  process.exit(1);
});
