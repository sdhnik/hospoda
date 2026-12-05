import { describe, it, expect } from 'vitest';
import worker, { seal, open } from '../auth/worker.js';

const env = { GOOGLE_CLIENT_SECRET: 'sekret' };
const ORIGIN = 'https://sdhnik.github.io';
const idToken = (email) => `x.${btoa(JSON.stringify({ email })).replace(/=+$/, '')}.y`;

function google(handler) {
  const calls = [];
  const fn = async (url, init) => {
    const p = Object.fromEntries(new URLSearchParams(init.body));
    calls.push(p);
    const [status, body] = handler(p);
    return new Response(JSON.stringify(body), { status });
  };
  fn.calls = calls;
  return fn;
}

const post = (path, body, headers = {}) => new Request(`https://hospoda-auth.x.workers.dev${path}`, {
  method: 'POST',
  headers: { Origin: ORIGIN, 'X-Requested-With': 'XmlHttpRequest', 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

describe('сервер входу', () => {
  it('шифрування туди й назад; чужий секрет не відкриває', async () => {
    const blob = await seal('a', 'refresh-1');
    expect(blob.startsWith('v1.')).toBe(true);
    expect(await open('a', blob)).toBe('refresh-1');
    await expect(open('b', blob)).rejects.toThrow();
  });

  it('обмін коду: токен, пошта й зашифрований ключ', async () => {
    const g = google((p) => [200, { access_token: 'at', expires_in: 3599, scope: 'drive.file', refresh_token: 'rt-1', id_token: idToken('me@gmail.com') }]);
    const res = await worker.fetch(post('/exchange', { code: 'c1' }), env, {}, g);
    const r = await res.json();
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
    expect(r).toMatchObject({ access_token: 'at', expires_in: 3599, email: 'me@gmail.com' });
    expect(await open('sekret', r.rt)).toBe('rt-1');
    expect(g.calls[0]).toMatchObject({ grant_type: 'authorization_code', code: 'c1', redirect_uri: 'postmessage', client_secret: 'sekret' });
  });

  it('redirect_uri_mismatch → пробує origin', async () => {
    const g = google((p) => (p.redirect_uri === 'postmessage' ? [400, { error: 'redirect_uri_mismatch' }] : [200, { access_token: 'at', expires_in: 3600 }]));
    const r = await (await worker.fetch(post('/exchange', { code: 'c' }), env, {}, g)).json();
    expect(r.access_token).toBe('at');
    expect(r.rt).toBe(null);
    expect(g.calls[1].redirect_uri).toBe(ORIGIN);
  });

  it('оновлення токена; відкликаний ключ → 401', async () => {
    const rt = await seal('sekret', 'rt-1');
    let ok = true;
    const g = google((p) => (ok ? [200, { access_token: 'at2', expires_in: 3600 }] : [400, { error: 'invalid_grant' }]));
    const res = await worker.fetch(post('/refresh', { rt }), env, {}, g);
    expect(await res.json()).toMatchObject({ access_token: 'at2' });
    expect(g.calls[0]).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'rt-1' });
    ok = false;
    expect((await worker.fetch(post('/refresh', { rt }), env, {}, g)).status).toBe(401);
    expect((await worker.fetch(post('/refresh', { rt: 'v1.zz.zz' }), env, {}, g)).status).toBe(401);
  });

  it('чужий сайт і запит без X-Requested-With — відмова', async () => {
    const g = google(() => [200, {}]);
    expect((await worker.fetch(post('/refresh', { rt: 'x' }, { Origin: 'https://evil.example' }), env, {}, g)).status).toBe(403);
    const r = post('/refresh', { rt: 'x' });
    const noHdr = new Request(r.url, { method: 'POST', headers: { Origin: ORIGIN }, body: '{}' });
    expect((await worker.fetch(noHdr, env, {}, g)).status).toBe(400);
    expect(g.calls.length).toBe(0);
  });
});
