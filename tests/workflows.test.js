import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRollbackDryrun } from '../scripts/rollback-dryrun.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workflowsDir = join(root, '.github', 'workflows');

const SHA_RE = /^[0-9a-f]{40}$/;
const USES_RE = /uses:\s*([^\s#]+)\s*(?:#\s*(\S+))?/g;
const USES_SHA_COMMENT_RE = /uses:\s*[^\s#]+@[0-9a-f]{40}\s+#\s*v\d+/;

describe('workflows', () => {
  const files = readdirSync(workflowsDir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'));

  it('has workflow files', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it('every uses: is a 40-hex commit SHA', () => {
    for (const file of files) {
      const text = readFileSync(join(workflowsDir, file), 'utf8');
      const uses = [...text.matchAll(USES_RE)];
      expect(uses.length, file).toBeGreaterThan(0);
      for (const m of uses) {
        const ref = m[1];
        const at = ref.lastIndexOf('@');
        expect(at, `${file} ${ref}`).toBeGreaterThan(0);
        const sha = ref.slice(at + 1);
        expect(sha, `${file} ${ref}`).toMatch(SHA_RE);
      }
    }
  });

  it('every uses: has a trailing # vN comment', () => {
    for (const file of files) {
      const text = readFileSync(join(workflowsDir, file), 'utf8');
      const lines = text.split('\n').filter((l) => /^\s*uses:\s*/.test(l));
      expect(lines.length, file).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line, `${file}: ${line}`).toMatch(USES_SHA_COMMENT_RE);
      }
    }
  });

  it('permissions are declared at top level', () => {
    for (const file of files) {
      const text = readFileSync(join(workflowsDir, file), 'utf8');
      // Top-level permissions: key at beginning of a line (not nested under jobs)
      expect(text, file).toMatch(/^permissions:\s*$/m);
      const beforeJobs = text.split(/^jobs:\s*$/m)[0];
      expect(beforeJobs, file).toMatch(/^permissions:\s*$/m);
    }
  });

  it('.nvmrc and engines are present', () => {
    const nvm = readFileSync(join(root, '.nvmrc'), 'utf8').trim();
    expect(nvm).toBe('22');
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    expect(pkg.engines?.node).toBe('>=22 <23');
  });

  it('pins match the approved action SHAs', () => {
    const expected = {
      'actions/checkout': '3d3c42e5aac5ba805825da76410c181273ba90b1',
      'actions/setup-node': '8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce',
      'actions/upload-pages-artifact': 'fc324d3547104276b827a68afc52ff2a11cc49c9',
      'actions/deploy-pages': '368f82528645a54fb793d4d04e342629a3f51346',
      'cloudflare/wrangler-action': '953926a2e2182532811c01a25e53647d93bf07c0',
    };
    for (const file of files) {
      const text = readFileSync(join(workflowsDir, file), 'utf8');
      for (const m of text.matchAll(USES_RE)) {
        const ref = m[1];
        const at = ref.lastIndexOf('@');
        const action = ref.slice(0, at);
        const sha = ref.slice(at + 1);
        if (expected[action]) expect(sha, `${file} ${action}`).toBe(expected[action]);
      }
    }
  });

  // HOSPODA-ONLY-BEGIN
  it('pages.yml uses node-version-file: .nvmrc', () => {
    const text = readFileSync(join(workflowsDir, 'pages.yml'), 'utf8');
    expect(text).toMatch(/node-version-file:\s*\.nvmrc/);
    expect(text).not.toMatch(/node-version:\s*22\b/);
  });

  it('auth.yml fails with ::error:: naming secret NAMES when missing', () => {
    const text = readFileSync(join(workflowsDir, 'auth.yml'), 'utf8');
    expect(text).toMatch(/::error::/);
    expect(text).toMatch(/exit 1/);
    expect(text).toMatch(/CLOUDFLARE_API_TOKEN/);
    expect(text).toMatch(/CLOUDFLARE_ACCOUNT_ID/);
    expect(text).toMatch(/GOOGLE_CLIENT_SECRET/);
    expect(text).not.toMatch(/::warning::.*немає секретів/);
    // must not echo secret values
    expect(text).not.toMatch(/\$\{\{\s*secrets\.[A-Z0-9_]+\s*\}\}.*echo/);
  });
  // HOSPODA-ONLY-END
});

// HOSPODA-ONLY-BEGIN
describe('rollback dry-run', () => {
  const script = join(root, 'scripts', 'rollback-dryrun.mjs');
  /** Run the script as a separate process with its own, initially empty, TMPDIR. */
  function runCli(args = []) {
    const iso = mkdtempSync(join(tmpdir(), 'rollback-test-iso-'));
    const r = spawnSync(process.execPath, [script, ...args], { env: { ...process.env, TMPDIR: iso }, encoding: 'utf8' });
    return { ...r, iso, created: readdirSync(iso) };
  }

  it('takes no options', () => {
    expect(runRollbackDryrun.length).toBe(0);
  });

  it('creates exactly one new unique folder in the temp directory and nothing else', () => {
    const topBefore = readdirSync(root).sort();
    const r = runCli();
    try {
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/rollback dry-run ok/);
      expect(r.created).toHaveLength(1);
      expect(r.created[0]).toMatch(/^hospoda-rollback-[A-Za-z0-9]{6}$/);
      expect(readdirSync(join(r.iso, r.created[0])).sort()).toEqual(['hospoda', 'komora']);
      expect(existsSync(join(r.iso, r.created[0], 'komora', 'package-lock.json'))).toBe(true);
      expect(readdirSync(root).sort()).toEqual(topBefore);
    } finally {
      rmSync(r.iso, { recursive: true, force: true });
    }
  });

  it('honours TMPDIR (the new folder is created inside it)', () => {
    const r = runCli();
    try {
      expect(r.stdout).toContain(r.iso);
    } finally {
      rmSync(r.iso, { recursive: true, force: true });
    }
  });

  it('two runs use two different folders', () => {
    const a = runRollbackDryrun();
    const b = runRollbackDryrun();
    try {
      expect(a.ok && b.ok).toBe(true);
      expect(a.baseDir).not.toBe(b.baseDir);
      expect(a.baseDir.startsWith(tmpdir())).toBe(true);
    } finally {
      rmSync(a.baseDir, { recursive: true, force: true });
      rmSync(b.baseDir, { recursive: true, force: true });
    }
  });

  it('rejects any option, including the removed --dir, and creates nothing', () => {
    for (const args of [['--dir', '/tmp/x'], ['--dir'], ['/tmp/x'], ['--help', '--dir', '/tmp/x']]) {
      const r = runCli(args);
      try {
        expect(r.status, args.join(' ')).toBe(1);
        expect(r.stderr).toMatch(/unknown argument/);
        expect(r.created).toEqual([]);
      } finally {
        rmSync(r.iso, { recursive: true, force: true });
      }
    }
  });

  it('--help prints usage and creates nothing', () => {
    const r = runCli(['--help']);
    try {
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/Usage/);
      expect(r.created).toEqual([]);
    } finally {
      rmSync(r.iso, { recursive: true, force: true });
    }
  });
});
// HOSPODA-ONLY-END
