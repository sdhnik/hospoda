#!/usr/bin/env node
/**
 * Synthetic rollback dry-run (no network, no real repositories).
 *
 * Creates ONE new, unique folder in the system temp directory (mkdtemp; TMPDIR is honoured),
 * builds synthetic "git" repositories inside it, performs the documented rollback steps
 * (previous core tag in an app's package.json + lock, previous app commit), then verifies
 * with check-lockfile. The script accepts no path from the caller: every path it writes is
 * built from that new folder and fixed names. The folder is not deleted, so it can be inspected;
 * remove it by hand.
 */
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  cpSync,
  rmSync,
  mkdtempSync,
  existsSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkLockfileAt } from './check-lockfile.mjs';

/**
 * Minimal synthetic git: commits are snapshots under .synth/commits/<id>/tree
 * and refs under .synth/refs/{heads,tags}/.
 */
function synthInit(repoDir) {
  mkdirSync(join(repoDir, '.synth', 'commits'), { recursive: true });
  mkdirSync(join(repoDir, 'refs', 'heads'), { recursive: true });
  mkdirSync(join(repoDir, '.synth', 'refs', 'heads'), { recursive: true });
  mkdirSync(join(repoDir, '.synth', 'refs', 'tags'), { recursive: true });
  writeFileSync(join(repoDir, '.synth', 'HEAD'), 'ref: refs/heads/main\n');
}

function copyTree(src, dest) {
  mkdirSync(dest, { recursive: true });
  for (const name of readdirSync(src)) {
    if (name === '.synth') continue;
    const from = join(src, name);
    const to = join(dest, name);
    if (statSync(from).isDirectory()) copyTree(from, to);
    else cpSync(from, to);
  }
}

function synthCommit(repoDir, message) {
  const id = `c${String(readdirSync(join(repoDir, '.synth', 'commits')).length + 1).padStart(3, '0')}`;
  const tree = join(repoDir, '.synth', 'commits', id, 'tree');
  copyTree(repoDir, tree);
  writeFileSync(join(repoDir, '.synth', 'commits', id, 'message'), message);
  writeFileSync(join(repoDir, '.synth', 'refs', 'heads', 'main'), `${id}\n`);
  writeFileSync(join(repoDir, '.synth', 'HEAD'), 'ref: refs/heads/main\n');
  return id;
}

function synthTag(repoDir, tag, commitId) {
  writeFileSync(join(repoDir, '.synth', 'refs', 'tags', tag), `${commitId}\n`);
}

function synthCheckout(repoDir, commitId) {
  const tree = join(repoDir, '.synth', 'commits', commitId, 'tree');
  if (!existsSync(tree)) throw new Error(`unknown commit ${commitId}`);
  // Clear tracked files except .synth
  for (const name of readdirSync(repoDir)) {
    if (name === '.synth') continue;
    rmSync(join(repoDir, name), { recursive: true, force: true });
  }
  copyTree(tree, repoDir);
  writeFileSync(join(repoDir, '.synth', 'HEAD'), `${commitId}\n`);
}

function resolveTag(repoDir, tag) {
  const p = join(repoDir, '.synth', 'refs', 'tags', tag);
  if (!existsSync(p)) throw new Error(`unknown tag ${tag}`);
  return readFileSync(p, 'utf8').trim();
}

function writeJson(path, obj) {
  writeFileSync(path, `${JSON.stringify(obj, null, 2)}\n`);
}

/**
 * Build synthetic core + app repos and perform rollback.
 * No option: the work folder is always a new mkdtemp folder in the system temp directory.
 */
export function runRollbackDryrun() {
  const base = mkdtempSync(join(tmpdir(), 'hospoda-rollback-'));

  const coreDir = join(base, 'hospoda');
  const appDir = join(base, 'komora');
  mkdirSync(coreDir, { recursive: true });
  mkdirSync(appDir, { recursive: true });

  // --- core history: 1.11.0 then 1.12.0 ---
  synthInit(coreDir);
  writeJson(join(coreDir, 'package.json'), {
    name: 'hospoda-core',
    version: '1.11.0',
    private: true,
  });
  writeJson(join(coreDir, 'package-lock.json'), {
    name: 'hospoda-core',
    version: '1.11.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'hospoda-core', version: '1.11.0' },
    },
  });
  writeFileSync(join(coreDir, 'src.txt'), 'core-1.11.0\n');
  const coreOld = synthCommit(coreDir, 'core 1.11.0');
  synthTag(coreDir, '1.11.0', coreOld);

  writeJson(join(coreDir, 'package.json'), {
    name: 'hospoda-core',
    version: '1.12.0',
    private: true,
  });
  writeJson(join(coreDir, 'package-lock.json'), {
    name: 'hospoda-core',
    version: '1.12.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'hospoda-core', version: '1.12.0' },
    },
  });
  writeFileSync(join(coreDir, 'src.txt'), 'core-1.12.0\n');
  const coreNew = synthCommit(coreDir, 'core 1.12.0');
  synthTag(coreDir, '1.12.0', coreNew);

  // --- app: good commit on core 1.11.0, then bad commit on 1.12.0 ---
  synthInit(appDir);
  const coreRefOld = `git+https://github.com/sdhnik/hospoda.git#1.11.0`;
  const coreRefNew = `git+https://github.com/sdhnik/hospoda.git#1.12.0`;

  const appPkgOld = {
    name: 'komora',
    version: '0.1.0',
    private: true,
    dependencies: {
      'hospoda-core': coreRefOld,
    },
    devDependencies: {
      vite: '8.3.8',
    },
  };
  const appLockOld = {
    name: 'komora',
    version: '0.1.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': {
        name: 'komora',
        version: '0.1.0',
        dependencies: { 'hospoda-core': coreRefOld },
        devDependencies: { vite: '8.3.8' },
      },
      'node_modules/hospoda-core': {
        version: '1.11.0',
        resolved: coreRefOld,
      },
      'node_modules/vite': {
        version: '8.3.8',
        resolved: 'https://registry.npmjs.org/vite/-/vite-8.3.8.tgz',
        integrity: 'sha512-SYNTHETIC_INTEGRITY_vite_8_3_8=',
      },
    },
  };
  writeJson(join(appDir, 'package.json'), appPkgOld);
  writeJson(join(appDir, 'package-lock.json'), appLockOld);
  writeFileSync(join(appDir, 'app.txt'), 'app-good\n');
  const appGood = synthCommit(appDir, 'app good on core 1.11.0');

  const appPkgBad = {
    ...appPkgOld,
    dependencies: { 'hospoda-core': coreRefNew },
  };
  const appLockBad = structuredClone(appLockOld);
  appLockBad.packages[''].dependencies['hospoda-core'] = coreRefNew;
  appLockBad.packages['node_modules/hospoda-core'] = {
    version: '1.12.0',
    resolved: coreRefNew,
  };
  writeJson(join(appDir, 'package.json'), appPkgBad);
  writeJson(join(appDir, 'package-lock.json'), appLockBad);
  writeFileSync(join(appDir, 'app.txt'), 'app-bad\n');
  const appBad = synthCommit(appDir, 'app bad on core 1.12.0');

  // Sanity: we are on bad tip
  if (readFileSync(join(appDir, 'app.txt'), 'utf8') !== 'app-bad\n') {
    throw new Error('expected to be on bad app commit before rollback');
  }

  // --- documented rollback steps ---
  // 1) restore previous app commit
  synthCheckout(appDir, appGood);
  // 2) ensure previous core tag in package.json + lock (already true on good commit;
  //    re-apply explicitly as the doc instructs for mixed states)
  const pkg = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8'));
  pkg.dependencies['hospoda-core'] = coreRefOld;
  writeJson(join(appDir, 'package.json'), pkg);
  const lock = JSON.parse(readFileSync(join(appDir, 'package-lock.json'), 'utf8'));
  lock.packages[''].dependencies['hospoda-core'] = coreRefOld;
  lock.packages['node_modules/hospoda-core'] = {
    version: '1.11.0',
    resolved: coreRefOld,
  };
  writeJson(join(appDir, 'package-lock.json'), lock);

  // Also point core worktree at previous tag (simulates using previous core release)
  const prevCoreCommit = resolveTag(coreDir, '1.11.0');
  synthCheckout(coreDir, prevCoreCommit);

  // --- verify ---
  const appCheck = checkLockfileAt(appDir);
  if (!appCheck.ok) {
    throw new Error(`app lockfile check failed after rollback:\n${appCheck.problems.join('\n')}`);
  }
  const coreCheck = checkLockfileAt(coreDir);
  if (!coreCheck.ok) {
    throw new Error(`core lockfile check failed after rollback:\n${coreCheck.problems.join('\n')}`);
  }

  if (readFileSync(join(appDir, 'app.txt'), 'utf8') !== 'app-good\n') {
    throw new Error('app worktree not restored to previous commit');
  }
  if (readFileSync(join(coreDir, 'src.txt'), 'utf8') !== 'core-1.11.0\n') {
    throw new Error('core worktree not restored to previous tag');
  }
  const finalPkg = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8'));
  if (finalPkg.dependencies['hospoda-core'] !== coreRefOld) {
    throw new Error('app package.json does not reference previous core tag');
  }
  // ensure we never used git+ssh
  const lockText = readFileSync(join(appDir, 'package-lock.json'), 'utf8');
  if (lockText.includes('git+ssh://')) {
    throw new Error('rollback introduced git+ssh');
  }

  return {
    baseDir: base,
    coreDir,
    appDir,
    commits: { coreOld, coreNew, appGood, appBad },
    ok: true,
  };
}

function isMain() {
  const self = fileURLToPath(import.meta.url);
  const invoked = process.argv[1] ? resolve(process.argv[1]) : '';
  return self === invoked;
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log('Usage: node scripts/rollback-dryrun.mjs   (no options; creates one new folder in the system temp directory)');
    process.exit(0);
  }
  if (args.length > 0) {
    console.error(`unknown argument: ${args[0]} (this script takes no options; see --help)`);
    process.exit(1);
  }
  try {
    const result = runRollbackDryrun();
    console.log(`rollback dry-run ok (folder=${result.baseDir}; not deleted, remove it by hand)`);
  } catch (err) {
    console.error(String(err?.message || err));
    process.exit(1);
  }
}

if (isMain()) main();
