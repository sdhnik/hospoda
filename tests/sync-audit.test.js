// Аудит синхронізації, 25 грудня: кілька застосунків і пристроїв з однією таблицею.
import 'fake-indexeddb/auto';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createHospoda, createSyncLoop, setToken, setAuthServer, TABS } from '../src/index.js';
import { _reset, enqueue, readOutbox } from '../src/store.js';
import { flush } from '../src/outbox.js';
import { sheetsApi } from '../src/sheets.js';
import { fakeGoogle } from './fakeGoogle.js';

let n = 0;
let g;
const T = (h) => `2026-12-25T${h}:00.000Z`;

async function setup() {
  setAuthServer('');
  await _reset(`sync-audit-${n++}`);
  g = fakeGoogle();
  await setToken('t1');
  const h = createHospoda({ app: 'komora', fetchFn: g.fetch });
  await h.init();
  const { id } = await h.connect();
  await h.sync();
  return { h, id };
}
/** Запит іншого пристрою просто в таблицю, повз чергу цього браузера. */
const other = () => sheetsApi('t1', g.fetch);
const seed = (id, tab, rows) => other().append(id, tab, g.header(id, tab), rows);
async function patchRow(id, tab, rowId, fields) {
  const { header, rows } = (await other().read(id, [tab]))[tab];
  const r = rows.find((x) => x.id === rowId);
  await other().update(id, tab, header, [{ row: r._row, obj: { ...r, ...fields } }]);
}
/** Виконати дію іншого пристрою рівно між читанням таблиці й записом у неї. */
function between(id, action) {
  const real = sheetsApi('t1', g.fetch);
  let done = false;
  return { ...real, async read(...a) { const r = await real.read(...a); if (!done) { done = true; await action(); } return r; } };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('кілька застосунків на одному пристрої (FAM-052)', () => {
  it('Комора й Безмін відправляють спільну чергу одночасно: рядок записується один раз', async () => {
    const { h, id } = await setup();
    const bezmin = createHospoda({ app: 'bezmin', fetchFn: g.fetch });
    await bezmin.init();
    await h.append('events', { id: 'e1', date: '2026-12-25', productId: 'milk', type: 'bought', value: '1' });
    await h.append('cooklog', { id: 'c1', recipeId: 'falafel' });
    await Promise.all([h.sync(), bezmin.sync()]);
    expect(g.table(id, 'events')).toHaveLength(1);
    expect(g.table(id, 'cooklog')).toHaveLength(1);
    expect(await readOutbox()).toHaveLength(0);
  });

  it('одночасне видалення не зачіпає сусідніх рядків', async () => {
    const { h, id } = await setup();
    await seed(id, 'steps', [{ recipeId: 'a', text: '1' }, { recipeId: 'b', text: '2' }, { recipeId: 'c', text: '3' }]);
    const second = createHospoda({ app: 'pich', fetchFn: g.fetch });
    await second.init();
    await h.remove('steps', { recipeId: 'a' });
    await Promise.all([h.sync(), second.sync()]);
    expect(g.table(id, 'steps').map((r) => r.recipeId)).toEqual(['b', 'c']);
  });

  it('у браузері черга замикається для всіх вкладок і застосунків (Web Locks)', async () => {
    const { h } = await setup();
    const request = vi.fn((name, fn) => fn());
    vi.stubGlobal('navigator', { locks: { request } });
    await h.append('events', { id: 'e1', productId: 'x', type: 'ranOut' });
    await h.sync();
    expect(request.mock.calls.map((c) => c[0])).toEqual(['hospoda-outbox']);
  });
});

describe('два пристрої змінюють один рядок одночасно (FAM-055)', () => {
  it('Піч перераховує кількість, а Комора в цю мить ставить «Не було»: лишаються обидві зміни', async () => {
    const { id } = await setup();
    await seed(id, 'buyRequests', [{ id: 'w/milk', productId: 'milk', qty: '1', status: 'open', updatedAt: T('08:00') }]);
    await enqueue({ app: 'pich', tab: 'buyRequests', kind: 'upsert', key: 'id', row: { id: 'w/milk', qty: '2', updatedAt: T('09:00') } });
    await flush(between(id, () => patchRow(id, 'buyRequests', 'w/milk', { status: 'missing' })), id, TABS);
    expect(g.table(id, 'buyRequests')[0]).toMatchObject({ qty: '2', status: 'missing' });
  });

  it('зміна, що нічого не міняє в таблиці, нічого й не записує', async () => {
    const { h, id } = await setup();
    await seed(id, 'products', [{ id: 'm', name: 'Молоко', kcal100: '45', updatedAt: T('08:00') }]);
    await h.patch('products', { id: 'm' }, { kcal100: 45 });
    const before = g.writes();
    await h.sync();
    expect(g.writes()).toBe(before);
    expect((await h.status()).pending).toBe(0);
  });
});

describe('давніша зміна з пристрою, що довго був без зв’язку (FAM-001)', () => {
  it('інше поле того самого товару не губиться', async () => {
    const { h, id } = await setup();
    await seed(id, 'products', [{ id: 'm', name: 'Молоко', kcal100: '45', storage: 'fridge', updatedAt: T('11:00') }]);
    await h.upsert('products', { id: 'm', storage: 'freezer', updatedAt: T('10:00') }, { base: { storage: 'fridge' } });
    const r = await h.sync();
    expect(g.table(id, 'products')[0]).toMatchObject({ storage: 'freezer', kcal100: '45', updatedAt: T('11:00') });
    expect(r.skipped).toBe(0);
  });

  it('те саме поле: лишається новіше значення', async () => {
    const { h, id } = await setup();
    await seed(id, 'products', [{ id: 'm', kcal100: '45', storage: 'fridge', updatedAt: T('11:00') }]);
    await h.upsert('products', { id: 'm', kcal100: 113, storage: 'freezer', updatedAt: T('10:00') }, { base: { kcal100: 64, storage: 'fridge' } });
    const r = await h.sync();
    expect(g.table(id, 'products')[0]).toMatchObject({ kcal100: '45', storage: 'freezer', updatedAt: T('11:00') });
    expect(r.skipped).toBe(1);
  });

  it('без base (старі записи черги) усе як раніше: давніший рядок пропускається', async () => {
    const { h, id } = await setup();
    await seed(id, 'products', [{ id: 'm', storage: 'fridge', updatedAt: T('11:00') }]);
    await h.upsert('products', { id: 'm', storage: 'freezer', updatedAt: T('10:00') });
    expect((await h.sync()).skipped).toBe(1);
    expect(g.table(id, 'products')[0].storage).toBe('fridge');
  });
});

describe('обрив зв’язку', () => {
  it('рядок записався, а відповідь не дійшла: повтор не дублює', async () => {
    const { h, id } = await setup();
    await h.append('events', { id: 'e1', productId: 'milk', type: 'bought' });
    const real = g.fetch.getMockImplementation();
    g.fetch.mockImplementation(async (url, o) => {
      const r = await real(url, o);
      if (url.includes(':append')) throw new TypeError('Failed to fetch');
      return r;
    });
    await expect(h.sync()).rejects.toThrow('Немає зв’язку');
    expect((await h.status()).pending).toBe(1);
    g.fetch.mockImplementation(real);
    await h.sync();
    expect(g.table(id, 'events')).toHaveLength(1);
    expect((await h.status()).pending).toBe(0);
  });

  it('обрив між вкладками: уже записане не повторюється, решта доходить', async () => {
    const { h, id } = await setup();
    await h.append('events', { id: 'e1', productId: 'milk' });
    await h.append('cooklog', { id: 'c1', recipeId: 'r' });
    const real = g.fetch.getMockImplementation();
    g.fetch.mockImplementation(async (url, o) => {
      if (url.includes('cooklog') && url.includes(':append')) throw new TypeError('Failed to fetch');
      return real(url, o);
    });
    await expect(h.sync()).rejects.toThrow();
    g.fetch.mockImplementation(real);
    await h.sync();
    expect(g.table(id, 'events')).toHaveLength(1);
    expect(g.table(id, 'cooklog')).toHaveLength(1);
  });

  it('запит, що завис, обривається сам, і синхронізація не стоїть вічно', async () => {
    const signals = [];
    const api = sheetsApi('t1', async (_url, o) => { signals.push(o.signal); throw new DOMException('timeout', 'TimeoutError'); });
    await expect(api.tabNames('x')).rejects.toThrow('Немає зв’язку');
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });
});

describe('черга синхронізацій (syncLoop)', () => {
  it('виклик під час синхронізації не губиться: після неї йде ще одна', async () => {
    let release;
    const run = vi.fn(() => new Promise((ok) => { release = ok; }));
    const loop = createSyncLoop({ run });
    const first = loop.request();
    loop.request();
    loop.request();
    expect(run).toHaveBeenCalledTimes(1);
    release(true);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    release(true);
    await first;
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('після помилки пробує знову сама, щоразу рідше, і спиняється після успіху', async () => {
    vi.useFakeTimers();
    try {
      const results = [false, false, true];
      const run = vi.fn(async () => results.shift());
      const loop = createSyncLoop({ run, retry: [1000, 5000] });
      await loop.request();
      await vi.advanceTimersByTimeAsync(1000);
      expect(run).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(4000);
      expect(run).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1000);
      expect(run).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(600000);
      expect(run).toHaveBeenCalledTimes(3);
    } finally { vi.useRealTimers(); }
  });
});

describe('рядки прибирають, поки інший пристрій пише в ту саму вкладку (FAM-055)', () => {
  const names = (id) => g.table(id, 'ingredients').map((r) => `${r.recipeId}:${r.productId}`);
  const rows = [{ recipeId: 'a', name: 'Сіль' }, { recipeId: 'b', name: 'Піта' }, { recipeId: 'c', name: 'Рис' }];

  it('зв’язок продукту потрапляє у свій рядок, хоч вищий рядок щойно прибрали', async () => {
    const { h, id } = await setup();
    await seed(id, 'ingredients', rows);
    await enqueue({ app: 'pich', tab: 'ingredients', kind: 'patch', where: { name: 'Піта' }, fields: { productId: 'pita' } });
    const queue = await readOutbox();
    // Інший пристрій прибирає рецепт «a» тим самим ядром рівно між нашим читанням і записом.
    await flush(between(id, async () => {
      const { header, rows: now } = (await other().read(id, ['ingredients'])).ingredients;
      await other().clearRows(id, 'ingredients', header, now.filter((r) => r.recipeId === 'a').map((r) => r._row));
    }), id, TABS);
    expect(queue).toHaveLength(1);
    expect(names(id)).toEqual(['b:pita', 'c:']);
    await h.sync();
  });

  it('заміна рецепта (прибрати й дописати) не чіпає сусідніх, порожні рядки ніхто не бачить', async () => {
    const { h, id } = await setup();
    await seed(id, 'ingredients', rows);
    await h.remove('ingredients', { recipeId: 'c' });
    await h.remove('ingredients', { recipeId: 'a' });
    await h.append('ingredients', { recipeId: 'a', name: 'Перець' });
    await h.sync();
    expect((await h.read(['ingredients'])).ingredients.map((r) => r.name)).toEqual(['Піта', 'Перець']);
  });
});

describe('давній patch (FAM-056)', () => {
  const mark = (h, at) => h.patch('buyRequests', { id: 'w/milk' }, { status: 'missing' }, { base: { status: 'open' }, at: T(at) });
  it.each([
    ['Піч відтоді скасувала запит: він лишається скасованим', { status: 'dropped', updatedAt: T('11:00') }, 'dropped'],
    ['Піч відтоді лише перерахувала кількість: позначка доходить', { status: 'open', qty: '2', updatedAt: T('11:00') }, 'missing'],
    ['рядок відтоді не змінювався: позначка доходить', { status: 'open', updatedAt: T('09:00') }, 'missing'],
  ])('%s', async (_, row, want) => {
    const { h, id } = await setup();
    await seed(id, 'buyRequests', [{ id: 'w/milk', productId: 'milk', ...row }]);
    await mark(h, '10:00');
    await h.sync();
    expect(g.table(id, 'buyRequests')[0].status).toBe(want);
  });
});
