// Builds @nexa-cloud/emulator: the open local emulator of sdk/emulator, which has no server code in it.
// Usage: node scripts/build-local-emulator.mjs [folder]. It publishes nothing.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { npmFields, PREVIEW_VERSION } from './npm-package.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const to = path.join(path.resolve(process.argv[2] || path.join(root, 'build', 'sdk')), 'emulator');
const src = path.join(root, 'sdk/emulator/src');
fs.mkdirSync(to, { recursive: true });
/** The rules engine is a package of its own, and the command uses the same file as programs do. */
const separate = {
  name: 'separate',
  setup(b) {
    b.onResolve({ filter: /rules\/src\/index\.ts$/ }, () => ({ path: '@nexa-cloud/rules', external: true }));
    b.onResolve({ filter: /^\.\/run\.ts$/ }, ({ importer }) => (importer.endsWith('cli.ts') ? { path: './index.mjs', external: true } : undefined));
  },
};
const { metafile } = await build({
  entryPoints: { index: path.join(src, 'index.ts'), cli: path.join(src, 'cli.ts') }, outdir: to, outExtension: { '.js': '.mjs' },
  bundle: true, platform: 'node', format: 'esm', target: 'node20', packages: 'external', plugins: [separate], logLevel: 'error', metafile: true, absWorkingDir: root,
});
const foreign = Object.keys(metafile.inputs).filter((f) => !f.startsWith('sdk/emulator/src/'));
if (foreign.length) throw new Error(`These files do not belong into the package: ${foreign.join(', ')}`);
fs.writeFileSync(path.join(to, 'cli.mjs'), `#!/usr/bin/env node\n${fs.readFileSync(path.join(to, 'cli.mjs'), 'utf8')}`, { mode: 0o755 });
fs.copyFileSync(path.join(root, 'sdk/emulator/README.md'), path.join(to, 'README.md'));
fs.copyFileSync(path.join(root, 'sdk/LICENSE'), path.join(to, 'LICENSE'));
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'node_modules/ws/package.json'), 'utf8'));
fs.writeFileSync(path.join(to, 'package.json'), `${JSON.stringify({
  ...npmFields('emulator', 'sdk/emulator'), description: 'Preview. Try your Nexa app on your own computer: sign-in, database, rules, files and live updates',
  keywords: ['nexa', 'emulator', 'testing', 'security-rules'], engines: { node: '>=20.12' },
  exports: './index.mjs', bin: { 'nexa-emulator': 'cli.mjs' }, files: ['index.mjs', 'cli.mjs', 'README.md', 'LICENSE'],
  dependencies: { '@nexa-cloud/rules': PREVIEW_VERSION, ws: `^${version}` },
}, null, 2)}\n`);
console.log(`Built ${to}`);
