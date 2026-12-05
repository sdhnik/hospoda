// Ядро + сервер входу разом: вхід кодом, тихе оновлення, відкликаний ключ.
import 'fake-indexeddb/auto';
import { describe, it, expect, afterEach } from 'vitest';
import { createHospoda, setAuthServer, setToken, AuthNeeded } from '../src/index.js';
import { _reset, getMeta } from '../src/store.js';
import worker from '../auth/worker.js';
import { fakeGoogle } from './fakeGoogle.js';

const SERVER = 'https://hospoda-auth.test.workers.dev';
let n = 0;

function setup() {
  const g = fakeGoogle();
  const st = { refreshOk: true, exchanges: 0, refreshes: 0, prompts: [] };
  const googleToken = async (url, init) => {
    const p = Object.fromEntries(new URLSearchParams(init.body));
    if (p.grant_type === 'authorization_code') {
      st.exchanges++;
      return new Response(JSON.stringify({ access_token: 't1', expires_in: 3600, refresh_token: 'R', id_token: 'x.e30.y' }));
    }
    st.refreshes++;
    if (!st.refreshOk || p.refresh_token !== 'R') return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    return new Response(JSON.stringify({ access_token: 't1', expires_in: 3600 }));
  };
  const fetchFn = async (url, init = {}) => {
    if (String(url).startsWith(SERVER)) {
      const req = new Request(url, { ...init, headers: { ...init.headers, Origin: 'https://sdhnik.github.io' } });
      return worker.fetch(req, { GOOGLE_CLIENT_SECRET: 's' }, {}, googleToken);
    }
    return g.fetch(url, init);
  };
  globalThis.window = {
    google: {
      accounts: {
        oauth2: {
          initCodeClient: (o) => ({ requestAccessToken: () => { st.prompts.push(o.prompt); o.callback({ code: 'C', scope: o.scope }); } }),
          hasGrantedAllScopes: () => true,
          revoke: () => {},
        },
      },
    },
  };
  return { g, st, fetchFn };
}

describe('постійний вхід через сервер', () => {
  afterEach(() => { setAuthServer(''); delete globalThis.window; });

  it('вхід кодом зберігає ключ; прострочений токен оновлюється без вікна', async () => {
    await _reset(`hospoda-srv-${n++}`);
    setAuthServer(SERVER);
    const { st, fetchFn } = setup();
    const h = createHospoda({ app: 'test', fetchFn });
    await h.init();
    let s = await h.signIn();
    expect(st.prompts).toEqual(['consent']); // ключа ще не було — Google питає згоду
    expect(s).toMatchObject({ email: 'me@gmail.com', signedIn: true });
    expect(String(await getMeta('grt'))).toMatch(/^v1\./);
    await h.connect();

    await setToken('old', 0); // токен сплив
    s = await h.status();
    expect(s.signedIn).toBe(true); // ключ є — вхід не потрібен
    await h.append('events', { id: 'e1', date: '2026-12-05' });
    await h.sync();
    expect(st.refreshes).toBe(1);

    // Новий запуск застосунку: ключ піднімається з бази.
    await setToken('old', 0);
    const h2 = createHospoda({ app: 'test', fetchFn });
    expect((await h2.init()).signedIn).toBe(true);
    await h2.read(['events']);
    expect(st.refreshes).toBe(2);

    // Повторний вхід — уже без екрана згоди.
    await setToken('old', 0);
    await h2.signIn();
    expect(st.prompts).toEqual(['consent', '']);
  });

  it('ключ відкликали — забуваємо його й просимо увійти', async () => {
    await _reset(`hospoda-srv-${n++}`);
    setAuthServer(SERVER);
    const { st, fetchFn } = setup();
    const h = createHospoda({ app: 'test', fetchFn });
    await h.init();
    await h.signIn();
    await h.connect();
    st.refreshOk = false;
    await setToken('old', 0);
    await expect(h.read(['events'])).rejects.toBeInstanceOf(AuthNeeded);
    expect(await getMeta('grt')).toBeFalsy();
    expect((await h.status()).signedIn).toBe(false);
  });

  it('вихід забуває ключ', async () => {
    await _reset(`hospoda-srv-${n++}`);
    setAuthServer(SERVER);
    const { fetchFn } = setup();
    const h = createHospoda({ app: 'test', fetchFn });
    await h.init();
    await h.signIn();
    await h.signOut();
    expect(await getMeta('grt')).toBeFalsy();
    expect((await h.status()).signedIn).toBe(false);
  });
});
