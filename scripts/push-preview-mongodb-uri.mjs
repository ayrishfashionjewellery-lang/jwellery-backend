#!/usr/bin/env node
/**
 * Push MONGODB_URI from a local file into Vercel Preview (no stdout of secrets).
 *
 * Usage:
 *   node scripts/push-preview-mongodb-uri.mjs
 *
 * Reads (first match):
 *   backend/.env.staging.local
 *   backend/.env.staging
 *
 * Required keys in that file:
 *   MONGODB_URI=...
 * Optional:
 *   MONGODB_DB_NAME=ayra_paylater_staging  (default)
 *
 * Refuses production DB names and refuses if URI path is ayra_production.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const candidates = [join(root, '.env.staging.local'), join(root, '.env.staging')];
const STAGING_DB = 'ayra_paylater_staging';
const FORBIDDEN_DBS = new Set(['ayra_production', 'jewellery_dev']);

function parseEnv(path) {
  const out = {};
  for (const line of readFileSync(path, 'utf8').split(/\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i < 0) continue;
    let v = t.slice(i + 1).trim();
    if (
      (v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'"))
    ) {
      v = v.slice(1, -1);
    }
    out[t.slice(0, i).trim()] = v;
  }
  return out;
}

function uriDbName(uri) {
  try {
    const u = new URL(uri.replace(/^mongodb(\+srv)?:\/\//, 'http://'));
    return (u.pathname || '').replace(/^\//, '').split('?')[0] || '';
  } catch {
    return '';
  }
}

function uriHost(uri) {
  try {
    return new URL(uri.replace(/^mongodb(\+srv)?:\/\//, 'http://')).hostname;
  } catch {
    return '';
  }
}

const file = candidates.find((p) => existsSync(p));
if (!file) {
  console.error('Missing staging env file. Create backend/.env.staging.local with MONGODB_URI.');
  process.exit(1);
}

const env = parseEnv(file);
const uri = env.MONGODB_URI;
const dbName = env.MONGODB_DB_NAME || STAGING_DB;
if (!uri) {
  console.error('MONGODB_URI missing in', file);
  process.exit(1);
}
if (FORBIDDEN_DBS.has(dbName) || FORBIDDEN_DBS.has(uriDbName(uri))) {
  console.error('Refusing production/dev database names. Use', STAGING_DB);
  process.exit(1);
}
if (dbName !== STAGING_DB) {
  console.error('MONGODB_DB_NAME must be', STAGING_DB, '(got', dbName + ')');
  process.exit(1);
}

const host = uriHost(uri);
console.log('Source file:', file.replace(root + '/', ''));
console.log('Host suffix:', host.split('.').slice(-3).join('.') || '(unknown)');
console.log('Target DB:', dbName);
console.log('Pushing MONGODB_URI + MONGODB_DB_NAME to Vercel Preview…');

function vercel(args, input) {
  const r = spawnSync('npx', ['vercel', ...args], {
    cwd: root,
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (r.status !== 0) {
    console.error((r.stderr || r.stdout || 'vercel failed').slice(0, 800));
    process.exit(r.status || 1);
  }
  return r.stdout || '';
}

// Remove existing Preview MONGODB_URI if present (ignore failure)
spawnSync(
  'npx',
  ['vercel', 'env', 'rm', 'MONGODB_URI', 'preview', '--yes'],
  { cwd: root, encoding: 'utf8', stdio: 'ignore' },
);

vercel(
  ['env', 'add', 'MONGODB_URI', '--environment', 'preview', '--value', uri, '--yes', '--sensitive'],
);
vercel([
  'env',
  'add',
  'MONGODB_DB_NAME',
  '--environment',
  'preview',
  '--value',
  dbName,
  '--force',
  '--yes',
  '--no-sensitive',
]);

console.log('Done. Redeploy Preview next: npx vercel deploy --prebuilt is optional;');
console.log('  prefer: npx vercel --prod=false  OR dashboard Redeploy of feat/pay-later-orders.');
console.log('Never paste the URI into chat.');
