// PK-04: сумісність черги й бази між ядром 1.13 і замороженою копією ядра 1.12.0 (tests/legacy/core-1.12).
// Обидва ядра працюють з однією базою IndexedDB, як Комора, Піч і Безмін на одному телефоні.
// Дані синтетичні.
import 'fake-indexeddb/auto';
import { describe, it, expect } from 'vitest';
import { openDB } from 'idb';
import {
  createHospoda, setToken, setAuthServer, TABS, UpdateRequired, openDbSafe, onStorageEvent,
  OP_FORMAT_WRITE, VERSION, MIN_WRITER_KEY, assertCanWrite, whyHeld,
} from '../src/index.js';
import { _reset, readOutbox, enqueue } from '../src/store.js';
import { sheetsApi } from '../src/sheets.js';
import { fakeGoogle } from './fakeGoogle.js';
import * as legacyStore from './legacy/core-1.12/store.js';
import { flush as legacyFlush } from './legacy/core-1.12/outbox.js';

let n = 0;

async function setup() {
  setAuthServer('');
  const name = `compat-${n++}`;
  await _reset(name);
  await legacyStore._reset(name);
  const g = fakeGoogle();
  await setToken('t1');
  const h = createHospoda({ app: 'test', fetchFn: g.fetch });
  await h.init();
  const { id } = await h.connect();
  // Ядро 1.12.0 викликає removeRows навіть без видалень; у 1.17 цього методу вже немає.
  return { h, g, id, name, api: { ...sheetsApi('t1', g.fetch), removeRows: async () => {} } };
}

const until = async (cond) => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  if (!cond()) throw new Error('не дочекались');
};

const weight = (id) => ({ app: 'bezmin', tab: 'weights', kind: 'append', row: { id, date: '2026-12-01', kg: '80.0' } });

describe('стара й нова версії ядра на одній черзі', () => {
  it('записи без версії, поставлені ядром 1.12.0, нове ядро виконує як формат 1', async () => {
    const { h, g, id } = await setup();
    // Безмін ще на 1.12.0 записав вагу без зв'язку, Комора — товар; потім застосунок оновився до 1.13.
    await legacyStore.enqueue(weight('w1'));
    await legacyStore.enqueue({ app: 'komora', tab: 'products', kind: 'upsert', key: 'id', row: { id: 'p1', name: 'Гречка', updatedAt: '2026-12-01T10:00:00Z' } });
    await legacyStore.enqueue({ app: 'recipes', tab: 'ingredients', kind: 'append', row: { recipeId: 'r1', order: '1', name: 'Яйця' } });
    await legacyStore.enqueue({ app: 'recipes', tab: 'ingredients', kind: 'patch', where: { name: 'Яйця' }, fields: { productId: 'p-egg' } });
    expect((await readOutbox()).every((o) => o.v === undefined)).toBe(true);

    expect((await h.status()).held).toBe(0);
    expect(await h.sync()).toEqual({ sent: 3, skipped: 0 });
    expect(g.table(id, 'weights').map((r) => r.id)).toEqual(['w1']);
    expect(g.table(id, 'products')[0].name).toBe('Гречка');
    expect(g.table(id, 'ingredients')[0].productId).toBe('p-egg');
    expect(await readOutbox()).toEqual([]);
  });

  it('нові записи позначені v і writer, а ядро 1.12.0 виконує їх як раніше (відкат)', async () => {
    const { h, g, id, api } = await setup();
    await h.append('weights', { id: 'w2', date: '2026-12-02', kg: '79.8' });
    await h.upsert('products', { id: 'p2', name: 'Рис' });
    const q = await readOutbox();
    expect(q.map((o) => [o.v, o.writer])).toEqual([[OP_FORMAT_WRITE, VERSION], [OP_FORMAT_WRITE, VERSION]]);
    expect(OP_FORMAT_WRITE).toBe(1);
    // Застосунок відкотили на 1.12.0: він відправляє ту саму чергу.
    expect(await legacyFlush(api, id)).toEqual({ sent: 2, skipped: 0 });
    expect(g.table(id, 'weights')[0]).toMatchObject({ id: 'w2', kg: '79.8' });
    expect(g.table(id, 'products')[0].name).toBe('Рис');
    // У таблицю не потрапили службові поля черги.
    expect(g.header(id, 'products')).not.toContain('v');
    expect(g.header(id, 'products')).not.toContain('writer');
  });
});

describe('невідомі записи не зникають (FAM-082)', () => {
  const unknown = [
    ['новіший формат', { app: 'komora', tab: 'products', kind: 'upsert', key: 'id', row: { id: 'p9', name: 'Х' }, v: 2 }, 'newer-format'],
    ['невідомий вид', { app: 'komora', tab: 'products', kind: 'move', row: { id: 'p9' } }, 'unknown-kind'],
    ['невідома вкладка', { app: 'komora', tab: 'future', kind: 'append', row: { id: 'f1' } }, 'unknown-tab'],
    ['remove без умови', { app: 'recipes', tab: 'steps', kind: 'remove', where: {} }, 'bad-shape'],
    ['формат не число', { app: 'komora', tab: 'products', kind: 'upsert', row: { id: 'p9' }, v: 'x' }, 'newer-format'],
  ];

  for (const [title, op, reason] of unknown) {
    it(`${title}: лишається в черзі, таблиця не змінюється`, async () => {
      const { h, g } = await setup();
      await legacyStore.enqueue(op);
      const before = g.calls.length;
      expect(await h.sync()).toEqual({ sent: 0, skipped: 0, held: 1, heldReason: reason });
      // Жодного запиту до таблиці, крім читання позначки мінімальної версії.
      expect(g.calls.slice(before).every((c) => c.method === 'GET')).toBe(true);
      expect(await readOutbox()).toHaveLength(1);
      expect(await h.status()).toMatchObject({ pending: 1, held: 1, heldReason: reason });
    });
  }

  it('ядро 1.12.0 той самий незнайомий запис мовчки викидає — відтворення FAM-082', async () => {
    const { id, api } = await setup();
    await legacyStore.enqueue({ app: 'komora', tab: 'products', kind: 'move', row: { id: 'p9' } });
    expect(await legacyFlush(api, id)).toEqual({ sent: 0, skipped: 0 });
    expect(await readOutbox()).toEqual([]); // зміни немає ні в черзі, ні в таблиці
  });
});

describe('змішана черга', () => {
  it('відправляється лише початок до першого незнайомого запису; решта чекає в тому ж порядку, навіть у інших вкладках', async () => {
    const { h, g, id } = await setup();
    await h.append('weights', { id: 'w1', date: '2026-12-03', kg: '80.1' });                         // відома
    await legacyStore.enqueue({ app: 'komora', tab: 'products', kind: 'upsert', row: { id: 'p5', name: 'Новий' }, v: 2 }); // незнайома
    await h.append('events', { id: 'e1', productId: 'p5', type: 'bought', date: '2026-12-03' });   // залежить від p5
    await h.append('weights', { id: 'w2', date: '2026-12-04', kg: '80.0' });                         // інша вкладка
    const seqs = (await readOutbox()).map((o) => o.seq);

    expect(await h.sync()).toEqual({ sent: 1, skipped: 0, held: 3, heldReason: 'newer-format' });
    expect(g.table(id, 'weights').map((r) => r.id)).toEqual(['w1']);
    expect(g.table(id, 'events')).toEqual([]); // подія не випередила свій товар
    expect((await readOutbox()).map((o) => o.seq)).toEqual(seqs.slice(1));
    // Повторна відправка нічого не змінює й не дублює.
    expect(await h.sync()).toEqual({ sent: 0, skipped: 0, held: 3, heldReason: 'newer-format' });
    expect(g.table(id, 'weights')).toHaveLength(1);
  });

  it('незнайомий запис в кінці не заважає відправити все, що перед ним', async () => {
    const { h, g, id } = await setup();
    await h.append('weights', { id: 'w1', date: '2026-12-03', kg: '80.1' });
    await h.upsert('products', { id: 'p1', name: 'Гречка' });
    await legacyStore.enqueue({ app: 'komora', tab: 'future', kind: 'append', row: { id: 'x' } });
    expect(await h.sync()).toEqual({ sent: 2, skipped: 0, held: 1, heldReason: 'unknown-tab' });
    expect(g.table(id, 'products')).toHaveLength(1);
  });

  it('whyHeld: вкладка застосунку, додана до схеми, вважається відомою', () => {
    expect(whyHeld({ kind: 'append', tab: 'extra', row: {} }, TABS)).toBe('unknown-tab');
    expect(whyHeld({ kind: 'append', tab: 'extra', row: {} }, { ...TABS, extra: ['id'] })).toBe('');
  });
});

describe('мінімальна версія ядра для запису (метадані таблиці)', () => {
  it('таблиця без позначки: запис як раніше', async () => {
    const { h, g, id } = await setup();
    expect(g.meta(id)).toEqual([]);
    await h.append('weights', { id: 'w1', date: '2026-12-01', kg: '80' });
    expect(await h.sync()).toEqual({ sent: 1, skipped: 0 });
    expect((await h.status()).writeBlockedBy).toBe('');
  });

  it('позначка не новіша за це ядро: запис дозволено', async () => {
    const { h, g, id } = await setup();
    g.setMeta(id, MIN_WRITER_KEY, '1.12.0');
    await h.append('weights', { id: 'w1', date: '2026-12-01', kg: '80' });
    expect(await h.sync()).toEqual({ sent: 1, skipped: 0 });
    g.setMeta(id, MIN_WRITER_KEY, VERSION);
    await h.append('weights', { id: 'w2', date: '2026-12-02', kg: '80' });
    expect(await h.sync()).toEqual({ sent: 1, skipped: 0 });
  });

  it('позначка новіша: нічого не пишемо, локальні зміни лишаються, зрозуміле повідомлення, офлайн-запис працює', async () => {
    const { h, g, id } = await setup();
    g.setMeta(id, MIN_WRITER_KEY, '9.0.0');
    await h.append('weights', { id: 'w1', date: '2026-12-01', kg: '80' }); // дотик без мережі й без дозволу — працює
    const writes = g.writes();
    const err = await h.sync().catch((e) => e);
    expect(err).toBeInstanceOf(UpdateRequired);
    expect(err.reason).toBe('sheet-min-writer');
    expect(err.need).toBe('9.0.0');
    expect(err.message).toMatch(/Оновіть застосунок/);
    expect(err.message).toMatch(/збережено/);
    expect(g.writes()).toBe(writes);
    expect(g.table(id, 'weights')).toEqual([]);
    expect(await readOutbox()).toHaveLength(1);
    // Читання з таблиці працює, навіть коли новіша схема вимагала б доповнити колонки.
    const h2 = createHospoda({ app: 'test', tabs: { ...TABS, weights: [...TABS.weights, 'newCol'] }, fetchFn: g.fetch });
    await h2.init();
    expect(await h2.read(['weights'])).toEqual({ weights: [] });
    expect(g.header(id, 'weights')).not.toContain('newCol');
    expect((await h.status()).writeBlockedBy).toBe('9.0.0');
    // Читати можна.
    expect(await h.read(['weights'])).toEqual({ weights: [] });
    // Після того як позначку знято (або застосунок оновлено), черга йде як завжди.
    g.setMeta(id, MIN_WRITER_KEY, '1.13.0');
    expect(await h.sync()).toEqual({ sent: 1, skipped: 0 });
    expect((await h.status()).writeBlockedBy).toBe('');
  });

  it('позначка новіша: read і connect не доповнюють вкладки й колонки', async () => {
    const { g, id } = await setup();
    g.setMeta(id, MIN_WRITER_KEY, '9.0.0');
    const tabs = { ...TABS, products: [...TABS.products, 'newCol'], extraTab: ['id'] };
    const h2 = createHospoda({ app: 'test', tabs, fetchFn: g.fetch });
    await h2.init();
    await h2.read(['products']);
    expect(g.header(id, 'products')).not.toContain('newCol');
    const c = await h2.connect();
    expect(c).toMatchObject({ id, created: false, addedTabs: [], writeBlockedBy: '9.0.0' });
    expect(g.files[0].sheets.map((s) => s.title)).not.toContain('extraTab');
    g.setMeta(id, MIN_WRITER_KEY, '1.0.0');
    await h2.read(['products']);
    expect(g.header(id, 'products')).toContain('newCol');
  });

  it('незрозуміла позначка забороняє запис', async () => {
    const { h, g, id } = await setup();
    g.setMeta(id, MIN_WRITER_KEY, 'найновіша');
    await h.append('weights', { id: 'w1', date: '2026-12-01', kg: '80' });
    await expect(h.sync()).rejects.toBeInstanceOf(UpdateRequired);
    expect(await readOutbox()).toHaveLength(1);
  });

  it('requireWriterVersion: не новіша за власну версію; ставить і оновлює позначку', async () => {
    const { h, g, id } = await setup();
    await expect(h.requireWriterVersion('9.0.0')).rejects.toThrow(/не може вимагати/);
    await expect(h.requireWriterVersion('latest')).rejects.toThrow(/1\.13\.0/);
    await h.requireWriterVersion('1.12.0');
    await h.requireWriterVersion(VERSION);
    expect(g.meta(id)).toEqual([expect.objectContaining({ metadataKey: MIN_WRITER_KEY, metadataValue: VERSION, visibility: 'DOCUMENT' })]);
  });

  it('шлях запису без черги (автоменю через sheetsApi) теж перевіряє позначку', async () => {
    const { g, id, api } = await setup();
    await expect(assertCanWrite(api, id)).resolves.toEqual({ allowed: true, need: '' });
    g.setMeta(id, MIN_WRITER_KEY, '9.0.0');
    await expect(assertCanWrite(api, id)).rejects.toBeInstanceOf(UpdateRequired);
  });

  it('ядро 1.12.0 позначки не знає — залишковий ризик, який закриває лише оновлення', async () => {
    const { g, id, api } = await setup();
    g.setMeta(id, MIN_WRITER_KEY, '9.0.0');
    await legacyStore.enqueue(weight('w1'));
    expect(await legacyFlush(api, id)).toEqual({ sent: 1, skipped: 0 });
  });
});

describe('IndexedDB (FAM-083)', () => {
  const STORES = { meta: { keyPath: null }, outbox: { keyPath: 'seq', autoIncrement: true } };
  const v1 = (db, old) => {
    if (old < 1) { db.createObjectStore('meta'); db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true }); }
  };
  // «Майбутня» версія коду: база v2 з новим сховищем, позначка сумісності рівня level.
  const future = (name, level = 1) => openDbSafe({
    name, version: 2, level, stores: { ...STORES, extra: { keyPath: 'id' } },
    upgrade(db, old) { v1(db, old); if (old < 2) db.createObjectStore('extra', { keyPath: 'id' }); },
  });

  it('нова база й база від ядра 1.12.0 (без позначки) — повний доступ', async () => {
    const { h, name } = await setup();
    expect((await h.status()).storage).toEqual({ access: 'full', reason: '', version: 1 });
    const db = await openDB(name);
    expect(await db.get('meta', '__compat')).toEqual({ version: 1, level: 1 });
    db.close();

    const other = `legacy-made-${n++}`;
    await legacyStore._reset(other);
    await legacyStore.enqueue(weight('w1')); // базу створило старе ядро
    await _reset(other);
    expect(await readOutbox()).toHaveLength(1);
    await enqueue(weight('w2'));
    expect(await readOutbox()).toHaveLength(2);
  });

  it('оновлення бази v1 → v2 зберігає дані й позначає сумісність', async () => {
    const { h, name } = await setup();
    await h.append('weights', { id: 'w1', date: '2026-12-01', kg: '80' });
    await _reset(name); // застосунок закрито
    const r = await future(name);
    expect(r.access).toBe('full');
    expect(await r.db.count('outbox')).toBe(1);
    expect(await r.db.get('meta', '__compat')).toEqual({ version: 2, level: 1 });
    r.db.close();
  });

  it('стара відкрита вкладка з 1.13 сама поступається оновленню бази й повідомляє застосунок', async () => {
    const { h, name } = await setup();
    const events = [];
    const off = onStorageEvent((e) => events.push(e.type));
    await h.status(); // з'єднання відкрите
    const r = await future(name); // не зависає: 1.13 закриває з'єднання
    expect(events).toContain('versionchange');
    r.db.close();
    // Наступний виклик відкриває вже новішу базу: позначка дозволяє, отже, і писати можна.
    expect((await h.status()).storage).toEqual({ access: 'full', reason: '', version: 2 });
    await h.append('weights', { id: 'w9', date: '2026-12-09', kg: '79' });
    expect(await readOutbox()).toHaveLength(1);
    off();
  });

  it('оновлення бази при відкритому ядрі 1.12.0: подія blocked замість мовчазного зависання', async () => {
    const { name } = await setup();
    await _reset(`elsewhere-${n++}`);
    await legacyStore.openCore(); // стара вкладка тримає v1 і не вміє закриватись
    const events = [];
    const p = openDbSafe({
      name, version: 2, stores: STORES,
      upgrade(db, old) { v1(db, old); },
      onEvent: (t) => events.push(t),
    });
    await until(() => events.includes('blocked'));
    await legacyStore._reset(name); // людина закрила стару вкладку
    const r = await p;
    expect(r.access).toBe('full');
    r.db.close();
  });

  it('ядро 1.12.0 на новішій базі падає з VersionError — відтворення FAM-083', async () => {
    const { name } = await setup();
    await _reset(`elsewhere-${n++}`);
    (await future(name)).db.close();
    // Окремий екземпляр старого ядра: після VersionError його з'єднання вже не скинути (так і в браузері).
    const stale = await import('./legacy/core-1.12/store.js?fam083');
    await stale._reset(name);
    await expect(stale.openCore()).rejects.toMatchObject({ name: 'VersionError' });
  });

  it('новіша база без позначки: читати можна, писати ні, зрозуміла помилка', async () => {
    const { h, g, id, name } = await setup();
    await h.append('weights', { id: 'w1', date: '2026-12-01', kg: '80' });
    await _reset(`elsewhere-${n++}`);
    const raw = await openDB(name, 2, { upgrade(db) { db.createObjectStore('extra'); } }); // чужий код без позначки
    raw.close();
    await _reset(name);
    const st = await h.status();
    expect(st.storage).toEqual({ access: 'read', reason: 'not-guaranteed', version: 2 });
    expect(st.pending).toBe(1);
    expect(await readOutbox()).toHaveLength(1); // чергу видно
    const err = await h.append('weights', { id: 'w2', date: '2026-12-02', kg: '80' }).catch((e) => e);
    expect(err).toBeInstanceOf(UpdateRequired);
    expect(err.message).toMatch(/Оновіть застосунок/);
    const writes = g.writes();
    await expect(h.sync()).rejects.toBeInstanceOf(UpdateRequired); // нічого не відправляє й не видаляє
    expect(g.writes()).toBe(writes);
    expect(g.table(id, 'weights')).toEqual([]);
    expect(await readOutbox()).toHaveLength(1);
    // Читання з таблиці працює, навіть коли новіша схема вимагала б доповнити колонки.
    const h2 = createHospoda({ app: 'test', tabs: { ...TABS, weights: [...TABS.weights, 'newCol'] }, fetchFn: g.fetch });
    await h2.init();
    expect(await h2.read(['weights'])).toEqual({ weights: [] });
    expect(g.header(id, 'weights')).not.toContain('newCol');
  });

  it('новіша база з вищим рівнем сумісності: лише читання', async () => {
    const { name } = await setup();
    await _reset(`elsewhere-${n++}`);
    (await future(name, 2)).db.close();
    await _reset(name);
    await expect(enqueue(weight('w1'))).rejects.toMatchObject({ name: 'UpdateRequired', reason: 'db-newer-level' });
  });

  it('новіша база з іншою будовою черги: ні читати, ні писати', async () => {
    const { h, name } = await setup();
    await _reset(`elsewhere-${n++}`);
    const raw = await openDB(name, 2, {
      upgrade(db, old, nv, tx) {
        db.deleteObjectStore('outbox');
        db.createObjectStore('outbox', { keyPath: 'id' });
        tx.objectStore('meta').put({ version: 2, level: 1 }, '__compat'); // позначка є, але будова інша
      },
    });
    raw.close();
    await _reset(name);
    expect((await h.status()).storage).toMatchObject({ access: 'none', reason: 'structure' });
    await expect(readOutbox()).rejects.toBeInstanceOf(UpdateRequired);
  });
});

describe('сценарії аудиту PK-04 (T12, B4–B8), нові прогони на імітаціях Google та IndexedDB', () => {
  it('T12: відомий append у cooklog доходить один раз, невідома зміна того ж запису чекає й не губиться при повторах', async () => {
    const { h, g, id } = await setup();
    await h.append('cooklog', { id: 'c1', at: '2026-12-05T18:00:00Z', recipeId: 'r1', portion: '1' });
    await legacyStore.enqueue({ app: 'recipes', tab: 'cooklog', kind: 'future-increment', where: { id: 'c1' }, fields: { portion: 1 } });
    const [, fut] = await readOutbox();

    expect(await h.sync()).toEqual({ sent: 1, skipped: 0, held: 1, heldReason: 'unknown-kind' });
    expect(await h.sync()).toEqual({ sent: 0, skipped: 0, held: 1, heldReason: 'unknown-kind' });
    expect(g.table(id, 'cooklog').map((r) => r.id)).toEqual(['c1']);
    expect(await readOutbox()).toEqual([fut]); // збережено без змін, той самий seq
    expect(await h.status()).toMatchObject({ pending: 1, held: 1, heldReason: 'unknown-kind' });
  });

  it('B4: поле без колонки в таблиці — колонку додано, значення в таблиці; з колонкою — пишеться як є', async () => {
    const { h, g, id } = await setup();
    // Варіант 1: колонки testNote ще немає.
    await h.upsert('products', { id: 'p1', name: 'Гречка', testNote: 'примітка' });
    expect(g.header(id, 'products')).not.toContain('testNote');
    expect(await h.sync()).toEqual({ sent: 1, skipped: 0 });
    expect(g.header(id, 'products')).toContain('testNote');
    expect(g.table(id, 'products')[0]).toMatchObject({ id: 'p1', testNote: 'примітка' });
    // Варіант 2: колонка вже є (її додала новіша версія) — нічого не додаємо, значення пишеться.
    const cols = g.header(id, 'products').length;
    await h.patch('products', { id: 'p1' }, { testNote: 'друга' });
    expect(await h.sync()).toEqual({ sent: 1, skipped: 0 });
    expect(g.header(id, 'products')).toHaveLength(cols);
    expect(g.table(id, 'products')[0].testNote).toBe('друга');
    // Порожні значення колонок не створюють.
    await h.upsert('products', { id: 'p2', name: 'Рис', emptyField: '' });
    await h.sync();
    expect(g.header(id, 'products')).not.toContain('emptyField');
  });

  it('B4 для старого ядра: 1.12.0 губить поле без колонки — відтворення для порівняння', async () => {
    const { g, id, api } = await setup();
    await legacyStore.enqueue({ app: 'komora', tab: 'products', kind: 'upsert', row: { id: 'p1', name: 'Гречка', testNote: 'примітка' } });
    await legacyFlush(api, id);
    expect(g.header(id, 'products')).not.toContain('testNote');
    expect(await readOutbox()).toEqual([]);
  });

  it('зміни, що з’явились під час відправки, не видаляються разом із відправленими', async () => {
    const { h, g, id } = await setup();
    await h.append('weights', { id: 'w1', date: '2026-12-01', kg: '80' });
    const fetch0 = g.fetch.getMockImplementation();
    let once = false;
    g.fetch.mockImplementation(async (url, opts) => {
      if (!once && String(url).includes(':append')) { once = true; await enqueue(weight('w2')); } // дотик посеред відправки
      return fetch0(url, opts);
    });
    expect(await h.sync()).toEqual({ sent: 1, skipped: 0 });
    expect((await readOutbox()).map((o) => o.row.id)).toEqual(['w2']);
    expect(await h.sync()).toEqual({ sent: 1, skipped: 0 });
    expect(g.table(id, 'weights').map((r) => r.id)).toEqual(['w1', 'w2']);
  });

  it('B5–B7: інший застосунок на 1.12.0 і відкат із незавершеною зміною — формат 1 сумісний в обидва боки', async () => {
    const { h, g, id, api } = await setup();
    await legacyStore.enqueue(weight('w1'));                  // Безмін ще на 1.12.0
    await h.upsert('products', { id: 'p1', name: 'Гречка' });  // Комора вже на 1.13
    expect(await legacyFlush(api, id)).toEqual({ sent: 2, skipped: 0 }); // відправив старий
    await h.append('weights', { id: 'w2', date: '2026-12-02', kg: '79.9' }); // незавершена зміна перед відкатом
    expect(await legacyFlush(api, id)).toEqual({ sent: 1, skipped: 0 });  // відкат на 1.12.0 її не губить
    await legacyStore.enqueue(weight('w3'));
    expect(await h.sync()).toEqual({ sent: 1, skipped: 0 });            // і назад
    expect(g.table(id, 'weights').map((r) => r.id)).toEqual(['w1', 'w2', 'w3']);
  });

  it('B8: стара вкладка блокує перехід на v2, після закриття — відновлення, seq збережено, далі нумерація продовжується', async () => {
    const { h, name } = await setup();
    await h.append('weights', { id: 'w1', date: '2026-12-01', kg: '80' });
    await h.append('weights', { id: 'w2', date: '2026-12-02', kg: '80' });
    const seqs = (await readOutbox()).map((o) => o.seq);
    await _reset(`elsewhere-${n++}`);
    await legacyStore.openCore(); // стара вкладка на 1.12.0
    const events = [];
    const p = openDbSafe({
      name, version: 2, stores: { meta: { keyPath: null }, outbox: { keyPath: 'seq', autoIncrement: true } },
      upgrade(db, old) { if (old < 1) { db.createObjectStore('meta'); db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true }); } },
      onEvent: (t) => events.push(t),
    });
    await until(() => events.includes('blocked'));
    await legacyStore._reset(`legacy-elsewhere-${n++}`); // стару вкладку закрито
    (await p).db.close();
    await _reset(name); // ядро 1.13 відкриває v2: без порожнього екрана
    expect((await h.status()).storage).toEqual({ access: 'full', reason: '', version: 2 });
    expect((await readOutbox()).map((o) => o.seq)).toEqual(seqs);
    await h.append('weights', { id: 'w3', date: '2026-12-03', kg: '80' });
    const after = (await readOutbox()).map((o) => o.seq);
    expect(after.slice(0, 2)).toEqual(seqs);
    expect(after[2]).toBeGreaterThan(seqs[1]);
  });
});

describe('рев’ю патча 1.13.0: умови where, позначка бази, дублікати позначки таблиці', () => {
  it('remove з умовою за колонкою, якої немає в таблиці: не виконується, рядки цілі, наступні зміни чекають', async () => {
    const { h, g, id } = await setup();
    await h.append('steps', { recipeId: 'r1', stage: '1', order: '1', text: 'Крок' });
    await h.sync();
    await h.remove('steps', { futureField: 'x' });                             // колонки немає — умову не перевірити
    await h.append('weights', { id: 'w1', date: '2026-12-01', kg: '80' });      // інша вкладка, після неї
    expect(await h.sync()).toEqual({ sent: 0, skipped: 0, held: 2, heldReason: 'where-column' });
    expect(g.table(id, 'steps')).toHaveLength(1);
    expect(g.table(id, 'weights')).toEqual([]);
    expect(g.header(id, 'steps')).not.toContain('futureField');
    expect(await readOutbox()).toHaveLength(2);
  });

  it('patch з умовою за відсутньою колонкою: не виконується; зміни перед ним відправлено', async () => {
    const { h, g, id } = await setup();
    await h.upsert('products', { id: 'p1', name: 'Гречка' });
    await h.patch('products', { futureField: 'x' }, { name: 'Х' });
    expect(await h.sync()).toEqual({ sent: 1, skipped: 0, held: 1, heldReason: 'where-column' });
    expect(g.table(id, 'products').map((r) => r.name)).toEqual(['Гречка']);
  });

  it('колонку для умови where не створюємо, навіть якщо її додає поле даних у тому ж наборі (B4 лишається)', async () => {
    const { h, g, id } = await setup();
    await h.upsert('products', { id: 'p1', name: 'Гречка', testNote: 'так' });
    await h.remove('products', { testNote: 'ні' });
    expect(await h.sync()).toEqual({ sent: 1, skipped: 0, held: 1, heldReason: 'where-column' });
    expect(g.table(id, 'products')).toEqual([expect.objectContaining({ id: 'p1', testNote: 'так' })]);
  });

  const IDB_STORES = { meta: { keyPath: null }, outbox: { keyPath: 'seq', autoIncrement: true } };
  const badMarkers = [['null', null], ['порожня', ''], ['без level', { version: 2 }], ['level 0', { version: 2, level: 0 }],
    ['level текстом', { version: 2, level: 'x' }], ['level дробовий', { version: 2, level: 1.5 }], ['level порожній', { version: 2, level: '' }],
    ['level null', { version: 2, level: null }], ['version текстом', { version: 'два', level: 1 }]];
  for (const [title, marker] of badMarkers) {
    it(`новіша база з некоректною позначкою (${title}): лише читання`, async () => {
      const { name } = await setup();
      await _reset(`elsewhere-${n++}`);
      const raw = await openDB(name, 2, { upgrade(db, o, nv, tx) { tx.objectStore('meta').put(marker, '__compat'); } });
      raw.close();
      const r = await openDbSafe({ name, version: 1, stores: IDB_STORES });
      expect([r.access, r.reason]).toEqual(['read', 'not-guaranteed']);
      r.db.close();
    });
  }

  it('база v1 без позначки (від 1.12.0) лишається з повним доступом', async () => {
    const name = `v1-plain-${n++}`;
    const raw = await openDB(name, 1, { upgrade(db) { db.createObjectStore('meta'); db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true }); } });
    raw.close();
    const r = await openDbSafe({ name, version: 1, stores: IDB_STORES });
    expect(r.access).toBe('full');
    r.db.close();
  });

  it('connect() і requireWriterVersion() нічого не пишуть, коли база на пристрої лише для читання', async () => {
    const { h, g, name } = await setup();
    await _reset(`elsewhere-${n++}`);
    (await openDB(name, 2, { upgrade(db) { db.createObjectStore('extra'); } })).close();
    await _reset(name);
    const writes = g.writes();
    const files = g.files.length;
    await expect(h.connect()).rejects.toBeInstanceOf(UpdateRequired);
    await expect(h.requireWriterVersion('1.0.0')).rejects.toBeInstanceOf(UpdateRequired);
    expect(g.writes()).toBe(writes);
    expect(g.files).toHaveLength(files);
    expect(g.meta(g.files[0].id)).toEqual([]);
  });

  const dupCases = [
    ['дві однакові допустимі', ['1.12.0', '1.12.0'], true],
    ['дві різні', ['1.12.0', '1.13.0'], false],
    ['одна порожня', [''], false],
    ['допустима й порожня', ['1.12.0', ''], false],
    ['допустима й некоректна', ['1.12.0', 'abc'], false],
    ['пробіли навколо', [' 1.12.0 '], true],
  ];
  for (const [title, values, allowed] of dupCases) {
    it(`позначка таблиці: ${title} → запис ${allowed ? 'дозволено' : 'заборонено'}`, async () => {
      const { h, g, id, api } = await setup();
      g.files[0].meta = values.map((v, i) => ({ metadataId: i + 1, metadataKey: MIN_WRITER_KEY, metadataValue: v, location: { spreadsheet: true }, visibility: 'DOCUMENT' }));
      await h.append('weights', { id: 'w1', date: '2026-12-01', kg: '80' });
      if (allowed) {
        expect(await h.sync()).toEqual({ sent: 1, skipped: 0 });
        await expect(assertCanWrite(api, id)).resolves.toMatchObject({ allowed: true });
      } else {
        await expect(h.sync()).rejects.toBeInstanceOf(UpdateRequired);
        await expect(assertCanWrite(api, id)).rejects.toBeInstanceOf(UpdateRequired);
        expect(await readOutbox()).toHaveLength(1);
      }
    });
  }

  it('setMinWriter: з дублікатами оновлює всі, і позначка стає однозначною', async () => {
    const { g, id, api } = await setup();
    g.files[0].meta = [
      { metadataId: 1, metadataKey: MIN_WRITER_KEY, metadataValue: '1.12.0' },
      { metadataId: 2, metadataKey: 'other.key', metadataValue: 'x' },
      { metadataId: 3, metadataKey: MIN_WRITER_KEY, metadataValue: 'bad' },
    ];
    await api.setMinWriter(id, '1.13.0');
    expect(g.meta(id).filter((m) => m.metadataKey === MIN_WRITER_KEY).map((m) => m.metadataValue)).toEqual(['1.13.0', '1.13.0']);
    expect(g.meta(id).find((m) => m.metadataKey === 'other.key').metadataValue).toBe('x');
    await expect(assertCanWrite(api, id)).resolves.toMatchObject({ allowed: true, need: '1.13.0' });
    await expect(api.setMinWriter(id, 'нова')).rejects.toThrow(/1\.13\.0/);
  });
});

describe('повторне рев’ю: узгодженість утримання й B4 з умовою за порожнім значенням', () => {
  it('status() після sync з where-column показує те саме утримання — і після повторної синхронізації, і після перезапуску', async () => {
    const { h, g, name } = await setup();
    await h.remove('steps', { futureField: 'x' });
    await h.append('weights', { id: 'w1', date: '2026-12-01', kg: '80' });
    expect(await h.sync()).toEqual({ sent: 0, skipped: 0, held: 2, heldReason: 'where-column' });
    const calls = g.calls.length;
    expect(await h.status()).toMatchObject({ pending: 2, held: 2, heldReason: 'where-column' });
    expect(g.calls.length).toBe(calls); // status() без мережі
    expect(await h.sync()).toEqual({ sent: 0, skipped: 0, held: 2, heldReason: 'where-column' });
    expect(await h.status()).toMatchObject({ pending: 2, held: 2, heldReason: 'where-column' });
    // Перезапуск застосунку: нове з'єднання з базою й новий екземпляр ядра.
    await _reset(name);
    const h2 = createHospoda({ app: 'test', fetchFn: g.fetch });
    await h2.init();
    expect(await h2.status()).toMatchObject({ pending: 2, held: 2, heldReason: 'where-column' });
  });

  it('утримання where-column зникає зі статусу, щойно ці зміни відправлено (колонка з’явилась)', async () => {
    const { h, g, id } = await setup();
    await h.remove('steps', { futureField: 'x' });
    await h.sync();
    g.files[0].sheets.find((s) => s.title === 'steps').rows[0].push('futureField'); // колонку додала новіша версія
    g.files[0].sheets.find((s) => s.title === 'steps').cols += 1;
    expect(await h.sync()).toEqual({ sent: 0, skipped: 0 });
    expect(await h.status()).toMatchObject({ pending: 0, held: 0, heldReason: '' });
    expect(g.header(id, 'steps')).toContain('futureField');
  });

  it('B4 + remove({ testNote: \'\' }): дві й більше синхронізацій не видаляють старі товари', async () => {
    const { h, g, id } = await setup();
    await h.upsert('products', { id: 'p1', name: 'Гречка' });
    await h.upsert('products', { id: 'p2', name: 'Рис' });
    await h.sync();
    await h.upsert('products', { id: 'p3', name: 'Пшоно', testNote: 'так' });
    await h.remove('products', { testNote: '' });
    await h.sync();
    await h.sync();
    await h.sync();
    expect(g.table(id, 'products').map((r) => r.id)).toEqual(['p1', 'p2', 'p3']);
    expect(g.table(id, 'products')[2].testNote).toBe('так');
    expect(await h.status()).toMatchObject({ pending: 1, held: 1, heldReason: 'empty-where' });
  });

  it('умова з порожнім значенням чекає навіть тоді, коли колонка є ({ futureField: \'\' }, null)', async () => {
    const { h, g, id } = await setup();
    await h.upsert('products', { id: 'p1', name: 'Гречка' });
    await h.sync();
    await h.remove('products', { name: '' });
    await legacyStore.enqueue({ app: 'test', tab: 'products', kind: 'patch', where: { name: null }, fields: { icon: 'x' } });
    expect(await h.sync()).toEqual({ sent: 0, skipped: 0, held: 2, heldReason: 'empty-where' });
    expect(g.table(id, 'products')).toHaveLength(1);
  });

  it('штатні умови видалення й зміни працюють як раніше (за id, за recipeId, за name)', async () => {
    const { h, g, id } = await setup();
    await h.append('steps', { recipeId: 'r1', stage: '1', order: '1', text: 'А' });
    await h.append('steps', { recipeId: 'r2', stage: '1', order: '1', text: 'Б' });
    await h.append('ingredients', { recipeId: 'r1', order: '1', name: 'Яйця' });
    await h.upsert('trainingOverrides', { id: '2026-12-01', date: '2026-12-01', load: 'gym' });
    await h.sync();
    await h.remove('steps', { recipeId: 'r1' });
    await h.patch('ingredients', { name: 'Яйця' }, { productId: 'p-egg' });
    await h.remove('trainingOverrides', { id: '2026-12-01' });
    expect(await h.sync()).toEqual({ sent: 3, skipped: 0 });
    expect(g.table(id, 'steps').map((r) => r.recipeId)).toEqual(['r2']);
    expect(g.table(id, 'ingredients')[0].productId).toBe('p-egg');
    expect(g.table(id, 'trainingOverrides')).toEqual([]);
  });
});
