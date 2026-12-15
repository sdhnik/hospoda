#!/usr/bin/env node
/**
 * Bump package version via `npm version --no-git-tag-version --ignore-scripts <x.y.z>`
 * (argument array, never a shell string), then run the lockfile check.
 * No git operations, no text replacement of version fields.
 *
 * Safety guarantee:
 * - Lifecycle scripts (preversion / version / postversion) do not run (`--ignore-scripts`).
 * - `package.json` and `package-lock.json` are snapshotted before any write. If the lock
 *   is missing, or the bump / later lock check fails for ANY reason, both files are
 *   restored byte-for-byte to the pre-bump snapshots (or left untouched if the lock
 *   was missing and nothing was written yet).
 *
 * Usage:
 *   node scripts/bump-version.mjs <x.y.z>
 *   node scripts/bump-version.mjs <x.y.z> --dry-run
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkLockfileAt } from './check-lockfile.mjs';

const VERSION_RE = /^\d+\.\d+\.\d+$/;

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

/**
 * @param {string} version
 * @returns {boolean}
 */
export function isValidVersion(version) {
  return typeof version === 'string' && VERSION_RE.test(version);
}

/**
 * Run npm version with an argument array (never a shell string).
 * Passes --ignore-scripts so preversion/version/postversion never run.
 * @param {string} cwd
 * @param {string} version
 * @param {{ npmBin?: string }} [opts]
 */
export function runNpmVersion(cwd, version, opts = {}) {
  const npmBin = opts.npmBin || 'npm';
  const args = ['version', '--no-git-tag-version', '--ignore-scripts', version];
  const result = spawnSync(npmBin, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, npm_config_git_tag_version: 'false' },
  });
  if (result.status !== 0) {
    const err = (result.stderr || result.stdout || '').trim() || `npm version exited ${result.status}`;
    throw new Error(err);
  }
  return result;
}

/**
 * @param {string} projectDir
 * @param {string} version
 * @param {{ dryRun?: boolean, npmBin?: string }} [opts]
 */
export function bumpVersion(projectDir, version, opts = {}) {
  if (!isValidVersion(version)) {
    throw new Error(`invalid version string: ${JSON.stringify(version)} (expected x.y.z)`);
  }

  let workDir = resolve(projectDir);
  let cleanup = null;

  if (opts.dryRun) {
    const tmp = mkdtempSync(join(tmpdir(), 'hospoda-bump-'));
    cleanup = () => {
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    };
    // Copy only the files npm version + check need
    for (const name of ['package.json', 'package-lock.json']) {
      const src = join(workDir, name);
      if (!existsSync(src)) throw new Error(`missing ${name} in ${workDir}`);
      cpSync(src, join(tmp, name));
    }
    workDir = tmp;
  }

  const pkgPath = join(workDir, 'package.json');
  const lockPath = join(workDir, 'package-lock.json');

  // Abort before writing if lock is missing (leaves both files untouched).
  if (!existsSync(lockPath)) {
    if (cleanup) cleanup();
    throw new Error(`missing package-lock.json in ${workDir}`);
  }
  if (!existsSync(pkgPath)) {
    if (cleanup) cleanup();
    throw new Error(`missing package.json in ${workDir}`);
  }

  const snapshotPkg = readFileSync(pkgPath);
  const snapshotLock = readFileSync(lockPath);

  const restore = () => {
    writeFileSync(pkgPath, snapshotPkg);
    writeFileSync(lockPath, snapshotLock);
  };

  try {
    runNpmVersion(workDir, version, { npmBin: opts.npmBin });
    const check = checkLockfileAt(workDir);
    if (!check.ok) {
      throw new Error(`lockfile check failed after bump:\n${check.problems.join('\n')}`);
    }
    return { dir: workDir, dryRun: Boolean(opts.dryRun), version, check };
  } catch (err) {
    // Restore byte-for-byte after any bump/check failure (including partial npm writes).
    try {
      restore();
    } catch {
      /* still surface the original error */
    }
    throw err;
  } finally {
    if (cleanup) cleanup();
  }
}

function isMain() {
  const self = fileURLToPath(import.meta.url);
  const invoked = process.argv[1] ? resolve(process.argv[1]) : '';
  return self === invoked;
}

function main() {
  const args = process.argv.slice(2);
  let dryRun = false;
  let version = null;
  for (const a of args) {
    if (a === '--dry-run') dryRun = true;
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node scripts/bump-version.mjs <x.y.z> [--dry-run]');
      process.exit(0);
    } else if (a.startsWith('-')) {
      console.error(`unknown flag: ${a}`);
      process.exit(1);
    } else {
      version = a;
    }
  }
  if (!version) {
    console.error('Usage: node scripts/bump-version.mjs <x.y.z> [--dry-run]');
    process.exit(1);
  }
  try {
    const result = bumpVersion(REPO_ROOT, version, { dryRun });
    console.log(
      dryRun
        ? `dry-run ok: would bump to ${result.version} (temp copy verified, discarded)`
        : `bumped to ${result.version}; lockfile ok`,
    );
  } catch (err) {
    console.error(String(err?.message || err));
    process.exit(1);
  }
}

if (isMain()) main();
