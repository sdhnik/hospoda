import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, cpSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  checkLockfile,
  checkLockfileAt,
  versionFromResolvedTarball,
  checkResolvedSources,
} from '../scripts/check-lockfile.mjs';
import { bumpVersion, isValidVersion } from '../scripts/bump-version.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadProject(dir = root) {
  return {
    pkg: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')),
    lock: JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8')),
  };
}

describe('lockfile', () => {
  it('root version equals package.json', () => {
    const { pkg, lock } = loadProject();
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[''].version).toBe(pkg.version);
  });

  it('every tarball resolved entry has matching version field', () => {
    const { lock } = loadProject();
    for (const [key, entry] of Object.entries(lock.packages)) {
      if (!entry?.resolved || !String(entry.resolved).includes('.tgz')) continue;
      const fromUrl = versionFromResolvedTarball(entry.resolved);
      expect(fromUrl, key).toBeTruthy();
      expect(entry.version, key).toBe(fromUrl);
    }
  });

  it('has no git+ssh references', () => {
    const text = readFileSync(join(root, 'package-lock.json'), 'utf8');
    expect(text).not.toMatch(/git\+ssh:\/\//);
  });

  it('parses archive versions with several +/− segments', () => {
    expect(versionFromResolvedTarball('https://registry.npmjs.org/foo/-/foo-1.0.0-alpha.1+build.5.tgz')).toBe(
      '1.0.0-alpha.1+build.5',
    );
    expect(versionFromResolvedTarball('https://registry.npmjs.org/foo/-/foo-1.0.0+build.5.tgz')).toBe('1.0.0+build.5');
    const lock = {
      packages: {
        'node_modules/foo': {
          version: '1.0.0-alpha.1+build.5',
          resolved: 'https://registry.npmjs.org/foo/-/foo-1.0.0-alpha.1+build.5.tgz',
        },
      },
    };
    const result = checkLockfile({ version: '0.0.0' }, lock);
    expect(result.problems.filter((p) => p.includes('cannot parse') || p.includes('!== archive'))).toEqual([]);
  });

  it('reports unknown resolved sources; accepts link and missing resolved', () => {
    const unknown = checkResolvedSources({
      packages: {
        'node_modules/evil': {
          version: '1.0.0',
          resolved: 'https://example.com/x.zip',
        },
      },
    });
    expect(unknown.some((p) => /unknown source/.test(p))).toBe(true);

    const accepted = checkResolvedSources({
      packages: {
        'node_modules/local': { version: '1.0.0', link: true, resolved: 'https://example.com/ignored.zip' },
        'node_modules/workspace-pkg': { version: '1.0.0' },
        'node_modules/vite': {
          version: '8.4.1',
          resolved: 'https://registry.npmjs.org/vite/-/vite-8.4.1.tgz',
        },
        'node_modules/hospoda-core': {
          version: '1.12.0',
          resolved: 'git+https://github.com/sdhnik/hospoda.git#1.12.0',
        },
      },
    });
    expect(accepted).toEqual([]);
  });

  it('check-lockfile detects wrong version field', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lock-dmg-ver-'));
    try {
      cpSync(join(root, 'package.json'), join(dir, 'package.json'));
      const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
      lock.packages['node_modules/source-map-js'].version = '9.9.9';
      writeFileSync(join(dir, 'package-lock.json'), `${JSON.stringify(lock, null, 2)}\n`);
      const result = checkLockfileAt(dir);
      expect(result.ok).toBe(false);
      expect(result.problems.some((p) => p.includes('source-map-js'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('check-lockfile detects git+ssh reference', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lock-dmg-ssh-'));
    try {
      cpSync(join(root, 'package.json'), join(dir, 'package.json'));
      const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
      lock.packages['node_modules/evil'] = {
        version: '1.0.0',
        resolved: 'git+ssh://git@github.com/sdhnik/hospoda.git#abcdef',
      };
      writeFileSync(join(dir, 'package-lock.json'), `${JSON.stringify(lock, null, 2)}\n`);
      const result = checkLockfileAt(dir);
      expect(result.ok).toBe(false);
      expect(result.problems.some((p) => /git\+ssh/.test(p))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // HOSPODA-ONLY-BEGIN
  it('vite spec is exact in package.json and lock root', () => {
    const { pkg, lock } = loadProject();
    expect(pkg.devDependencies.vite).toBe('8.4.1');
    expect(lock.packages[''].devDependencies.vite).toBe('8.4.1');
    const result = checkLockfile(pkg, lock, { expectedVite: '8.4.1' });
    expect(result.ok).toBe(true);
  });
  // HOSPODA-ONLY-END
});

describe('bump-version', () => {
  it('refuses invalid version strings', () => {
    expect(isValidVersion('1.2')).toBe(false);
    expect(isValidVersion('v1.2.3')).toBe(false);
    expect(isValidVersion('1.2.3-beta')).toBe(false);
    expect(() => bumpVersion(root, 'nope', { dryRun: true })).toThrow(/invalid version/);
  });

  it('dry-run bump on temp copy leaves unrelated lock entries byte-identical', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bump-real-'));
    try {
      cpSync(join(root, 'package.json'), join(dir, 'package.json'));
      cpSync(join(root, 'package-lock.json'), join(dir, 'package-lock.json'));
      const beforeLock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
      const beforeEntries = structuredClone(beforeLock.packages);

      bumpVersion(dir, '1.12.1', { dryRun: false });

      const afterPkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      const afterLock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
      expect(afterPkg.version).toBe('1.12.1');
      expect(afterLock.version).toBe('1.12.1');
      expect(afterLock.packages[''].version).toBe('1.12.1');

      for (const [key, before] of Object.entries(beforeEntries)) {
        if (key === '') continue;
        const after = afterLock.packages[key];
        expect(after, key).toBeTruthy();
        expect(JSON.stringify(after), key).toBe(JSON.stringify(before));
      }
      // root package entry: only version should change among identity fields
      expect(afterLock.packages[''].name).toBe(beforeEntries[''].name);
      expect(afterLock.packages[''].dependencies).toEqual(beforeEntries[''].dependencies);
      expect(afterLock.packages[''].devDependencies).toEqual(beforeEntries[''].devDependencies);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--dry-run works on a temp copy without modifying the real project', () => {
    const beforePkg = readFileSync(join(root, 'package.json'), 'utf8');
    const beforeLock = readFileSync(join(root, 'package-lock.json'), 'utf8');
    bumpVersion(root, '9.9.9', { dryRun: true });
    expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(beforePkg);
    expect(readFileSync(join(root, 'package-lock.json'), 'utf8')).toBe(beforeLock);
  });

  it('does not run package lifecycle scripts (preversion/version/postversion)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bump-lifecycle-'));
    try {
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      pkg.scripts = {
        ...(pkg.scripts || {}),
        preversion: 'node -e "require(\'fs\').writeFileSync(\'preversion.ran\',\'1\')"',
        version: 'node -e "require(\'fs\').writeFileSync(\'version.ran\',\'1\')"',
        postversion: 'node -e "require(\'fs\').writeFileSync(\'postversion.ran\',\'1\')"',
      };
      writeFileSync(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
      cpSync(join(root, 'package-lock.json'), join(dir, 'package-lock.json'));

      bumpVersion(dir, '1.12.2', { dryRun: false });

      expect(existsSync(join(dir, 'preversion.ran'))).toBe(false);
      expect(existsSync(join(dir, 'version.ran'))).toBe(false);
      expect(existsSync(join(dir, 'postversion.ran'))).toBe(false);
      expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version).toBe('1.12.2');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('missing lock leaves package.json and lock untouched', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bump-nolock-'));
    try {
      cpSync(join(root, 'package.json'), join(dir, 'package.json'));
      const beforePkg = readFileSync(join(dir, 'package.json'));
      expect(existsSync(join(dir, 'package-lock.json'))).toBe(false);
      expect(() => bumpVersion(dir, '1.12.3', { dryRun: false })).toThrow(/missing package-lock/);
      expect(Buffer.compare(readFileSync(join(dir, 'package.json')), beforePkg)).toBe(0);
      expect(existsSync(join(dir, 'package-lock.json'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('poisoned lock fails and restores package.json and package-lock.json byte-for-byte', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bump-poison-'));
    try {
      cpSync(join(root, 'package.json'), join(dir, 'package.json'));
      const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
      lock.packages['node_modules/source-map-js'].version = '9.9.9';
      writeFileSync(join(dir, 'package-lock.json'), `${JSON.stringify(lock, null, 2)}\n`);
      const beforePkg = readFileSync(join(dir, 'package.json'));
      const beforeLock = readFileSync(join(dir, 'package-lock.json'));

      expect(() => bumpVersion(dir, '1.12.5', { dryRun: false })).toThrow(/lockfile check failed/);

      expect(Buffer.compare(readFileSync(join(dir, 'package.json')), beforePkg)).toBe(0);
      expect(Buffer.compare(readFileSync(join(dir, 'package-lock.json')), beforeLock)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
