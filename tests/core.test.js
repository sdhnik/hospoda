import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import { createHospoda, setToken, setAuthServer, AuthNeeded, TABS, colLetter, rowsToObjects } from '../src/index.js';
import { _reset, getMeta, setMeta } from '../src/store.js';
import { sheetsApi } from '../src/sheets.js';
import { fakeGoogle } from './fakeGoogle.js';

let n = 0;
let g;

async function fresh({ token = true } = {}) {
  setAuthServer(''); // тут перевіряємо вхід без сервера; із сервером — auth-server.test.js
  await _reset(`hospoda-test-${n++}`);
  g = fakeGoogle();
  if (token) await setToken('t1');
  const h = createHospoda({ app: 'test', fetchFn: g.fetch });
  await h.init();
  return h;
}

describe('допоміжне', () => {
  it('літери колонок', () => {
    expect([1, 26, 27, 52, 53, 702].map(colLetter)).toEqual(['A', 'Z', 'AA', 'AZ', 'BA', 'ZZ']);
  });

  it('рядки → об’єкти за заголовками, порожні пропускаються', () => {
    const { rows } = rowsToObjects([['id', 'name'], ['1', 'Гречка'], [], ['', ''], [2]]);
    expect(rows).toEqual([{ _row: 2, id: '1', name: 'Гречка' }, { _row: 5, id: '2', name: '' }]);
  });

  it('кожна вкладка має id або є довідником', () => {
    for (const [tab, cols] of Object.entries(TABS)) {
      if (!['ingredients', 'steps'].includes(tab)) expect(cols[0], tab).toBe('id');
      expect(new Set(cols).size, tab).toBe(cols.length);
    }
  });
});

describe('підключення таблиці', () => {
  beforeEach(() => { n++; });

  it('без входу — AuthNeeded', async () => {
    const h = await fresh({ token: false });
    await expect(h.connect()).rejects.toBeInstanceOf(AuthNeeded);
  });

  it('створює таблицю «Господа» з усіма вкладками й запам’ятовує її', async () => {
    const h = await fresh();
    const r = await h.connect();
    expect(r.created).toBe(true);
    expect(g.files).toHaveLength(1);
    expect(g.files[0].title).toBe('Господа');
    expect(g.files[0].appProperties).toEqual({ hospoda: '1' });
    expect(g.files[0].sheets.map((s) => s.title)).toEqual(Object.keys(TABS));
    expect(g.header(r.id, 'products')).toEqual(TABS.products);
    expect((await h.status()).sheetId).toBe(r.id);
    expect((await getMeta('session')).sheetId).toBe(r.id);
  });

  it('знаходить уже створену таблицю, а не створює другу', async () => {
    const h1 = await fresh();
    const { id } = await h1.connect();
    const h2 = createHospoda({ app: 'other', fetchFn: g.fetch });
    await _reset(`hospoda-test-${n++}`); // інший пристрій: порожня база
    await setToken('t1');
    await h2.init();
    const r = await h2.connect();
    expect(r).toMatchObject({ id, created: false, addedTabs: [] });
    expect(g.files).toHaveLength(1);
  });

  it('доповнює стару таблицю: нові вкладки й колонки в кінець, наявні дані не чіпає', async () => {
    const h = await fresh();
    const old = { products: ['id', 'name', 'updatedAt'], events: TABS.events };
    const id = await sheetsApi('t1', g.fetch).create(old);
    await sheetsApi('t1', g.fetch).append(id, 'products', old.products, [{ id: 'p1', name: 'Гречка', updatedAt: '2026-01-01' }]);

    const r = await h.connect();
    expect(r.created).toBe(false);
    expect(r.addedTabs).toContain('weights');
    expect(r.addedCols.products).toContain('kcal100');
    expect(r.addedCols.events).toBeUndefined();
    expect(g.header(id, 'products').slice(0, 3)).toEqual(['id', 'name', 'updatedAt']);
    expect(new Set(g.header(id, 'products'))).toEqual(new Set(TABS.products));
    expect(g.table(id, 'products')[0]).toMatchObject({ id: 'p1', name: 'Гречка', updatedAt: '2026-01-01' });
    expect(g.header(id, 'weights')).toEqual(TABS.weights);

    const again = await h.connect();
    expect(again).toMatchObject({ addedTabs: [], addedCols: {} });
  });

  it('нова версія ядра сама доповнює колонки при першій синхронізації, без повторного входу', async () => {
    await fresh();
    // Таблиця, підключена старою версією ядра: у журналі готування ще немає kcal і protein.
    const old = { ...TABS, cooklog: TABS.cooklog.filter((c) => c !== 'kcal' && c !== 'protein') };
    const id = await sheetsApi('t1', g.fetch).create(old);
    await setMeta('session', { email: 'me@gmail.com', sheetId: id });
    const h2 = createHospoda({ app: 'test', fetchFn: g.fetch });
    await h2.init();
    await h2.append('cooklog', { id: 'c1', at: '2026-12-05T08:00:00Z', recipeId: 'r1', kcal: 620, protein: 45 });
    await h2.sync();
    expect(g.header(id, 'cooklog')).toEqual(expect.arrayContaining(['kcal', 'protein']));
    expect(g.table(id, 'cooklog')[0]).toMatchObject({ id: 'c1', kcal: '620', protein: '45' });
  });

  it('видалену таблицю забуває, і наступне підключення створює нову', async () => {
    const h = await fresh();
    const { id } = await h.connect();
    g.files[0].trashed = true;
    await expect(h.read(['products'])).rejects.toMatchObject({ status: 404 });
    expect((await h.status()).sheetId).toBe('');
    const r = await h.connect();
    expect(r.created).toBe(true);
    expect(r.id).not.toBe(id);
  });

  it('прострочений токен → AuthNeeded і токен забуто', async () => {
    const h = await fresh();
    await h.connect();
    await setToken('stale');
    await expect(h.read(['products'])).rejects.toBeInstanceOf(AuthNeeded);
    expect((await h.status()).signedIn).toBe(false);
  });
});

describe('черга змін', () => {
  it('без зв’язку зміни чекають у черзі, потім відправляються', async () => {
    const h = await fresh();
    const { id } = await h.connect();
    g.offline = true;
    await h.upsert('products', { id: 'p1', name: 'Гречка' });
    await h.append('events', { id: 'e1', date: '2026-12-04', productId: 'p1', type: 'bought', value: '1' });
    await expect(h.sync()).rejects.toThrow('Немає зв’язку');
    expect((await h.status()).pending).toBe(2);

    g.offline = false;
    expect(await h.sync()).toEqual({ sent: 2, skipped: 0 });
    expect((await h.status()).pending).toBe(0);
    expect(g.table(id, 'products')).toEqual([expect.objectContaining({ id: 'p1', name: 'Гречка' })]);
    expect(g.table(id, 'events')[0]).toMatchObject({ id: 'e1', type: 'bought', value: '1' });
  });

  it('upsert оновлює наявний рядок, остання зміна перемагає', async () => {
    const h = await fresh();
    const { id } = await h.connect();
    await h.upsert('products', { id: 'p1', name: 'Гречка', perWeek: '0.5', updatedAt: '2026-12-04T09:00:00Z' });
    await h.sync();
    await h.upsert('products', { id: 'p1', name: 'Гречка ядриця', updatedAt: '2026-12-04T10:00:00Z' });
    await h.upsert('products', { id: 'p1', name: 'Гречка зелена', updatedAt: '2026-12-04T11:00:00Z' });
    expect(await h.sync()).toEqual({ sent: 1, skipped: 0 });
    const rows = g.table(id, 'products');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'p1', name: 'Гречка зелена', perWeek: '0.5' });
  });

  it('не перезаписує новіший рядок з іншого пристрою', async () => {
    const h = await fresh();
    const { id } = await h.connect();
    await h.upsert('settings', { id: 'theme', value: 'light', updatedAt: '2026-12-04T12:00:00Z' });
    await h.sync();
    await h.upsert('settings', { id: 'theme', value: 'dark', updatedAt: '2026-12-04T09:00:00Z' });
    expect(await h.sync()).toEqual({ sent: 0, skipped: 1 });
    expect(g.table(id, 'settings')[0].value).toBe('light');
  });

  it('append не дублює рядок, який уже дійшов до таблиці', async () => {
    const h = await fresh();
    const { id } = await h.connect();
    await h.append('weights', { id: 'w1', date: '2026-12-04', kg: '72.4' });
    await h.sync();
    await h.append('weights', { id: 'w1', date: '2026-12-04', kg: '72.4' });
    await h.append('weights', { id: 'w2', date: '2026-12-05', kg: '72.1' });
    expect(await h.sync()).toEqual({ sent: 1, skipped: 1 });
    expect(g.table(id, 'weights').map((r) => r.id)).toEqual(['w1', 'w2']);
  });

  it('пише за заголовками таблиці, навіть якщо колонки переставлені', async () => {
    const h = await fresh();
    const id = await sheetsApi('t1', g.fetch).create({ ...TABS, settings: ['value', 'id', 'updatedAt'] });
    await h.connect();
    await h.upsert('settings', { id: 'k', value: 'v' });
    await h.sync();
    const s = g.files.find((f) => f.id === id).sheets.find((x) => x.title === 'settings');
    expect(s.rows[1].slice(0, 2)).toEqual(['v', 'k']);
    const { settings } = await h.read(['settings']);
    expect(settings[0]).toMatchObject({ id: 'k', value: 'v', _row: 2 });
  });

  it('patch змінює всі рядки за умовою, і наявні, і ще не відправлені', async () => {
    const h = await fresh();
    const { id } = await h.connect();
    await h.append('ingredients', { recipeId: 'r1', order: '1', name: 'Яйця', qty: '3 шт.' });
    await h.append('ingredients', { recipeId: 'r1', order: '2', name: 'Сіль' });
    await h.sync();
    await h.append('ingredients', { recipeId: 'r2', order: '1', name: ' яйця ', qty: '2 шт.' });
    await h.patch('ingredients', { name: 'Яйця' }, { productId: 'p-egg' });
    expect(await h.sync()).toEqual({ sent: 2, skipped: 0 });
    expect(g.table(id, 'ingredients').map((r) => [r.recipeId, r.productId])).toEqual([['r1', 'p-egg'], ['r1', ''], ['r2', 'p-egg']]);
  });

  it('remove видаляє рядки за умовою, а дописане після нього лишається', async () => {
    const h = await fresh();
    const { id } = await h.connect();
    for (const [r, n] of [['r1', 1], ['r2', 1], ['r1', 2], ['r1', 3]]) await h.append('steps', { recipeId: r, order: String(n), text: `${r}-${n}` });
    await h.sync();
    await h.append('steps', { recipeId: 'r1', order: '9', text: 'стара чернетка' });
    await h.remove('steps', { recipeId: 'r1' });
    await h.append('steps', { recipeId: 'r1', order: '1', text: 'новий крок' });
    await h.sync();
    expect(g.table(id, 'steps').map((r) => r.text)).toEqual(['r2-1', 'новий крок']);
  });

  it('patch і remove без умови — помилка одразу', async () => {
    const h = await fresh();
    expect(() => h.remove('steps', {})).toThrow('умова');
    expect(() => h.patch('steps', null, { text: '' })).toThrow('умова');
  });

  it('невідома вкладка — помилка одразу, а не в таблиці', async () => {
    const h = await fresh();
    expect(() => h.append('nope', { id: 1 })).toThrow('Невідома вкладка');
  });
});

describe('вхід і вихід', () => {
  it('інший акаунт — забуває таблицю попереднього', async () => {
    const h = await fresh();
    await h.connect();
    globalThis.window = {
      google: {
        accounts: {
          oauth2: {
            initTokenClient: ({ callback }) => ({ requestAccessToken: () => callback({ access_token: 't1', expires_in: 3600 }) }),
            hasGrantedAllScopes: () => true,
            revoke: () => {},
          },
        },
      },
    };
    try {
      let s = await h.signIn({ consent: true });
      expect(s).toMatchObject({ email: 'me@gmail.com', signedIn: true });
      expect(s.sheetId).not.toBe('');

      const g2 = fakeGoogle({ email: 'other@gmail.com' });
      const h2 = createHospoda({ fetchFn: g2.fetch });
      await h2.init();
      s = await h2.signIn({ consent: true });
      expect(s).toMatchObject({ email: 'other@gmail.com', sheetId: '' });

      s = await h2.signOut();
      expect(s).toMatchObject({ email: '', signedIn: false });
    } finally {
      delete globalThis.window;
    }
  });

  it('тихе продовження: дотик із простроченим токеном бере новий, із свіжим — нічого', async () => {
    const h = await fresh();
    const listeners = [];
    let asked = [];
    globalThis.window = {
      google: {
        accounts: {
          oauth2: {
            initTokenClient: (o) => ({ requestAccessToken: () => { asked.push(o); o.callback({ access_token: 't2', expires_in: 3600 }); } }),
            hasGrantedAllScopes: () => true,
            revoke: () => {},
          },
        },
      },
    };
    globalThis.document = {
      addEventListener: (type, fn) => listeners.push(fn),
      removeEventListener: (type, fn) => listeners.splice(listeners.indexOf(fn), 1),
    };
    try {
      await h.signIn();
      asked = [];
      let renewed = 0;
      const stop = h.keepSignedIn(() => { renewed++; });
      listeners[0]();
      expect(asked.length).toBe(0); // токен свіжий

      await setToken('old', 300); // лишилось 5 хвилин
      listeners[0]();
      await new Promise((r) => setTimeout(r, 10));
      expect(asked.length).toBe(1);
      expect(asked[0].login_hint).toBe('me@gmail.com');
      expect(renewed).toBe(1);
      expect((await h.status()).signedIn).toBe(true);

      stop();
      expect(listeners.length).toBe(0);
    } finally {
      delete globalThis.window;
      delete globalThis.document;
    }
  });
});
