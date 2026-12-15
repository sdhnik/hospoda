#!/usr/bin/env node
/**
 * Lockfile integrity checks (no dependencies).
 * Importable functions + CLI. Exit non-zero when a problem is found.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const GIT_SSH_RE = /git\+ssh:\/\//;
const REGISTRY_TGZ_RE = /^https:\/\/registry\.npmjs\.org\/.+\/-\/.+\.tgz(?:\?.*)?$/;
const GIT_HTTPS_RE = /^git\+https:\/\/github\.com\//;

/**
 * Extract version embedded in a registry tarball URL archive name.
 * Allows several +/- semver segments (e.g. 1.0.0-alpha.1+build.5).
 * @param {string} resolved
 * @returns {string|null}
 */
export function versionFromResolvedTarball(resolved) {
  if (typeof resolved !== 'string' || !resolved.includes('.tgz')) return null;
  // Prefer the last path segment: <name>-<version>.tgz
  const base = resolved.split('?')[0].split('/').pop() || '';
  const m = base.match(/^(.+)-(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)*)\.tgz$/);
  return m ? m[2] : null;
}

/**
 * @param {object} pkgJson
 * @param {object} lock
 * @returns {string[]} list of problem messages
 */
export function checkRootVersion(pkgJson, lock) {
  const problems = [];
  const expected = pkgJson.version;
  if (lock.version !== expected) {
    problems.push(`lock root version ${JSON.stringify(lock.version)} !== package.json ${JSON.stringify(expected)}`);
  }
  const rootPkg = lock.packages?.[''];
  if (rootPkg && rootPkg.version !== expected) {
    problems.push(`packages[""].version ${JSON.stringify(rootPkg.version)} !== package.json ${JSON.stringify(expected)}`);
  }
  return problems;
}

/**
 * Every lock entry with a tarball `resolved` must have matching `version`.
 * @param {object} lock
 * @returns {string[]}
 */
export function checkTarballVersions(lock) {
  const problems = [];
  const packages = lock.packages || {};
  for (const [key, entry] of Object.entries(packages)) {
    if (!entry || typeof entry !== 'object') continue;
    const resolved = entry.resolved;
    if (typeof resolved !== 'string' || !resolved.includes('.tgz')) continue;
    const fromUrl = versionFromResolvedTarball(resolved);
    if (!fromUrl) {
      problems.push(`${key || '(root)'}: cannot parse version from resolved ${JSON.stringify(resolved)}`);
      continue;
    }
    if (entry.version !== fromUrl) {
      problems.push(
        `${key || '(root)'}: version field ${JSON.stringify(entry.version)} !== archive ${JSON.stringify(fromUrl)} (${resolved})`,
      );
    }
  }
  return problems;
}

/**
 * Flag `resolved` values that are neither a registry tarball
 * (`https://registry.npmjs.org/...tgz`) nor `git+https://github.com/...`.
 * Accepts: `link: true` entries, and entries without `resolved` (workspace links).
 * @param {object} lock
 * @returns {string[]}
 */
export function checkResolvedSources(lock) {
  const problems = [];
  const packages = lock.packages || {};
  for (const [key, entry] of Object.entries(packages)) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.link === true) continue;
    const resolved = entry.resolved;
    if (resolved == null || resolved === '') continue;
    if (typeof resolved !== 'string') {
      problems.push(`${key || '(root)'}: resolved has unknown source (non-string)`);
      continue;
    }
    if (REGISTRY_TGZ_RE.test(resolved) || GIT_HTTPS_RE.test(resolved)) continue;
    problems.push(`${key || '(root)'}: resolved has unknown source: ${resolved}`);
  }
  return problems;
}

/**
 * @param {object} lock
 * @returns {string[]}
 */
export function checkNoGitSsh(lock) {
  const problems = [];
  const blob = JSON.stringify(lock);
  if (GIT_SSH_RE.test(blob)) {
    problems.push('lockfile contains git+ssh references (use git+https)');
  }
  const packages = lock.packages || {};
  for (const [key, entry] of Object.entries(packages)) {
    const resolved = entry?.resolved;
    if (typeof resolved === 'string' && GIT_SSH_RE.test(resolved)) {
      problems.push(`${key || '(root)'}: resolved uses git+ssh: ${resolved}`);
    }
  }
  return problems;
}

/**
 * Root lock / package.json must pin vite to an exact version (no range prefix).
 * @param {object} pkgJson
 * @param {object} lock
 * @param {string} [expectedExact] if provided, also require this exact string
 * @returns {string[]}
 */
export function checkViteExact(pkgJson, lock, expectedExact) {
  const problems = [];
  const pkgVite = pkgJson.devDependencies?.vite ?? pkgJson.dependencies?.vite;
  // Repos without vite skip this pin check (synthetic fixtures / non-frontend packages).
  if (pkgVite == null && expectedExact == null) return problems;
  if (pkgVite == null) {
    problems.push('package.json has no vite dependency to check');
    return problems;
  }
  if (/^[~^<>*=]|^\s*$/.test(pkgVite) || pkgVite.includes(' ') || pkgVite.includes('||')) {
    problems.push(`package.json vite must be an exact version, got ${JSON.stringify(pkgVite)}`);
  } else if (expectedExact != null && pkgVite !== expectedExact) {
    problems.push(`package.json vite ${JSON.stringify(pkgVite)} !== expected ${JSON.stringify(expectedExact)}`);
  }

  const rootPkg = lock.packages?.[''];
  const lockVite = rootPkg?.devDependencies?.vite ?? rootPkg?.dependencies?.vite;
  if (lockVite == null) {
    problems.push('lock packages[""] has no vite spec to check');
  } else if (lockVite !== pkgVite) {
    problems.push(
      `lock packages[""] vite ${JSON.stringify(lockVite)} !== package.json ${JSON.stringify(pkgVite)}`,
    );
  } else if (/^[~^<>*=]/.test(lockVite) || lockVite.includes('||')) {
    problems.push(`lock packages[""] vite must be an exact version, got ${JSON.stringify(lockVite)}`);
  }
  return problems;
}

/**
 * Run all checks against package.json + package-lock.json contents.
 * @param {object} pkgJson
 * @param {object} lock
 * @param {{ expectedVite?: string }} [opts]
 * @returns {{ ok: boolean, problems: string[] }}
 */
export function checkLockfile(pkgJson, lock, opts = {}) {
  const problems = [
    ...checkRootVersion(pkgJson, lock),
    ...checkTarballVersions(lock),
    ...checkResolvedSources(lock),
    ...checkNoGitSsh(lock),
    ...checkViteExact(pkgJson, lock, opts.expectedVite),
  ];
  return { ok: problems.length === 0, problems };
}

/**
 * Load and check a project directory.
 * @param {string} projectDir
 * @param {{ expectedVite?: string }} [opts]
 */
export function checkLockfileAt(projectDir, opts = {}) {
  const dir = resolve(projectDir);
  const pkgJson = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
  return checkLockfile(pkgJson, lock, opts);
}

function isMain() {
  const self = fileURLToPath(import.meta.url);
  const invoked = process.argv[1] ? resolve(process.argv[1]) : '';
  return self === invoked;
}

function main() {
  const args = process.argv.slice(2);
  let dir = process.cwd();
  let expectedVite;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dir' && args[i + 1]) {
      dir = args[++i];
    } else if (args[i] === '--vite' && args[i + 1]) {
      expectedVite = args[++i];
    } else if (args[i] === '--help' || args[i] === '-h') {
      console.log('Usage: node scripts/check-lockfile.mjs [--dir <path>] [--vite <exact>]');
      process.exit(0);
    }
  }
  // Default expected vite from package.json when checking this repo's known pin
  if (expectedVite === undefined) {
    try {
      const pkg = JSON.parse(readFileSync(join(resolve(dir), 'package.json'), 'utf8'));
      const v = pkg.devDependencies?.vite ?? pkg.dependencies?.vite;
      if (v && !/^[~^<>*=]/.test(v) && !v.includes('||')) expectedVite = v;
    } catch {
      /* ignore */
    }
  }
  const result = checkLockfileAt(dir, { expectedVite });
  if (!result.ok) {
    for (const p of result.problems) console.error(`::error::${p}`);
    process.exit(1);
  }
  console.log('lockfile ok');
}

if (isMain()) main();
