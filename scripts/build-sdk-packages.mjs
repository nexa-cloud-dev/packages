// Builds the npm packages of the SDKs in build/sdk. Usage: node scripts/build-sdk-packages.mjs [folder]. It publishes nothing.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { npmFields } from './npm-package.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.resolve(process.argv[2] || path.join(root, 'build', 'sdk'));
const tsc = path.join(root, 'node_modules', '.bin', 'tsc');
const PACKAGES = [
  { name: 'sdk', dir: 'web', entry: 'src/lib/nexaidSdk.ts', types: 'lib/nexaidSdk.d.ts', rootDir: 'src', description: 'Nexa for the web: sign-in, database, storage, functions and AI', platform: 'browser', more: { dependencies: { '@simplewebauthn/browser': '^14.0.0' }, sideEffects: false } },
  { name: 'admin', dir: 'admin', entry: 'sdk/admin/index.ts', types: 'index.d.ts', rootDir: 'sdk/admin', description: 'Nexa for your own server (Node.js)', platform: 'node', also: ['drive'], more: { engines: { node: '>=20' } } },
  // The security rules engine: only sdk/rules.
  { name: 'rules', dir: 'rules', entry: 'sdk/rules/src/index.ts', types: 'index.d.ts', rootDir: 'sdk/rules/src', description: 'Preview. The security rules engine of Nexa: reads rules files and decides requests', platform: 'node', more: { engines: { node: '>=20' }, keywords: ['nexa', 'security-rules', 'firestore-rules', 'authorization'] } },
  { name: 'react-native', dir: 'react-native', entry: 'sdk/react-native/index.ts', types: 'index.d.ts', rootDir: 'sdk/react-native', description: 'Nexa for React Native', platform: 'neutral', more: { peerDependencies: { 'react-native': '>=0.72.0' } } },
];
// Not every package is in the public repository yet: build-npm-repository.mjs says which.
await Promise.all(PACKAGES.filter((p) => fs.existsSync(path.join(root, p.entry))).map(async (p) => {
  const to = path.join(out, p.name);
  fs.mkdirSync(to, { recursive: true });
  // `also`: more files of the same package, imported as @nexa-cloud/<name>/<file>.
  const also = p.also || [];
  const source = (name) => path.join(root, p.rootDir, `${name}.ts`);
  const common = { bundle: true, packages: 'external', platform: p.platform, target: 'es2021', logLevel: 'error' };
  await Promise.all([['index', path.join(root, p.entry)], ...also.map((n) => [n, source(n)])].flatMap(([name, entry]) =>
    [['esm', 'mjs'], ['cjs', 'cjs']].map(([format, ending]) => build({ ...common, entryPoints: [entry], format, outfile: path.join(to, `${name}.${ending}`) }))));
  execFileSync(tsc, ['--ignoreConfig', '--declaration', '--emitDeclarationOnly', '--skipLibCheck', '--target', 'es2022', '--module', 'esnext', '--moduleResolution', 'bundler', '--allowImportingTsExtensions', '--lib', 'es2022,dom,dom.iterable', '--types', p.platform === 'node' ? 'node' : '', '--rootDir', path.join(root, p.rootDir), '--outDir', path.join(to, 'types'), path.join(root, p.entry), ...also.map(source)].filter((x, i, a) => !(x === '' || (x === '--types' && a[i + 1] === ''))), { stdio: 'inherit' });
  // The types are for users without our sources: './parser.ts' becomes './parser.js', which finds parser.d.ts.
  for (const f of fs.readdirSync(path.join(to, 'types'), { recursive: true }).map(String).filter((x) => x.endsWith('.d.ts'))) {
    const file = path.join(to, 'types', f);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/((?:from|import\()\s*['"]\.[^'"]*)\.ts(['"])/g, '$1.js$2'));
  }
  fs.copyFileSync(path.join(root, 'sdk', p.dir, 'README.md'), path.join(to, 'README.md'));
  fs.copyFileSync(path.join(root, 'sdk', 'LICENSE'), path.join(to, 'LICENSE'));
  fs.writeFileSync(path.join(to, 'package.json'), `${JSON.stringify({
    ...npmFields(p.name, `sdk/${p.dir}`), description: p.description,
    main: './index.cjs', module: './index.mjs', types: `./types/${p.types}`,
    exports: {
      '.': { types: `./types/${p.types}`, import: './index.mjs', require: './index.cjs' },
      ...Object.fromEntries(also.map((n) => [`./${n}`, { types: `./types/${n}.d.ts`, import: `./${n}.mjs`, require: `./${n}.cjs` }])),
    },
    files: ['index.mjs', 'index.cjs', ...also.flatMap((n) => [`${n}.mjs`, `${n}.cjs`]), 'types', 'README.md', 'LICENSE'], ...p.more,
  }, null, 2)}\n`);
}));
console.log(`Built ${out}`);
