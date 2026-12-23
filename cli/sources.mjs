import fs from 'node:fs';
import path from 'node:path';

/** Rules and functions of the folder, in the shape the server imports. */
export function readSources(root, cfg) {
  const bundle = {};
  const files = [];
  const read = (rel, what) => {
    const full = path.resolve(root, rel);
    files.push(full);
    if (!fs.existsSync(full)) throw new Error(`${what}: the file ${rel} from nexaid.config.json does not exist`);
    return fs.readFileSync(full, 'utf-8');
  };
  if (cfg.database?.rules) bundle.nexadb = { rules: read(cfg.database.rules, 'database.rules') };
  if (cfg.storage?.rules) bundle.storageRules = read(cfg.storage.rules, 'storage.rules');
  const source = cfg.functions?.source || 'functions';
  const dir = path.resolve(root, source);
  files.push(dir);
  const found = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^[A-Za-z0-9_-]+\.js$/.test(f)).sort() : [];
  const items = cfg.functions?.items || {};
  for (const name of Object.keys(items)) {
    if (!found.includes(`${name}.js`)) throw new Error(`functions.items: there is no file ${source}/${name}.js`);
  }
  if (found.length) bundle.functions = found.map((f) => ({ trigger: 'HTTPS', ...(items[f.slice(0, -3)] || {}), name: f.slice(0, -3), code: read(path.join(source, f), 'functions') }));
  return { bundle, files };
}
