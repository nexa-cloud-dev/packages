// Builds the command line tool in build/cli. Usage: node scripts/build-cli-package.mjs [folder]. It publishes nothing.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { npmFields } from './npm-package.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(path.resolve(process.argv[2] || path.join(root, 'build')), 'cli');
const files = ['nexaid.mjs', 'sources.mjs', 'firebase.mjs', 'README.md', 'LICENSE'];
fs.mkdirSync(cli, { recursive: true });
for (const f of files) {
  // From npm, the tool talks to the real service unless "nexaid config set baseUrl" says otherwise.
  const text = fs.readFileSync(path.join(root, 'cli', f), 'utf-8');
  fs.writeFileSync(path.join(cli, f), text.replace("const DEFAULT_URL = 'http://127.0.0.1:3000';", "const DEFAULT_URL = 'https://nexaid.nexasoft.co.in';"));
}
fs.writeFileSync(path.join(cli, 'package.json'), `${JSON.stringify({
  ...npmFields('cli', 'cli'), description: 'The nexaid command: put sites online, deploy rules and functions, move from Firebase',
  engines: { node: '>=22' }, bin: { nexaid: 'nexaid.mjs' }, files,
}, null, 2)}\n`);
console.log(`Built ${cli}`);
