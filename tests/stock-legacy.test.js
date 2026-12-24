// Перенесення обліку запасів у ядро (1.14): без packs результат такий самий, як у Комори 0.34.0 і Печі 0.24.0.
// Дані синтетичні. Заморожені копії — tests/legacy/stock-1.13.
import { describe, it, expect } from 'vitest';
import journal from './fixtures/stock-journal.json';
import * as core from '../src/stock.js';
import * as komora from './legacy/stock-1.13/komora-model.js';
import * as komoraLog from './legacy/stock-1.13/cooklog.js';
import * as pich from './legacy/stock-1.13/pich-stock.js';

const rng = (s) => () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const shuffled = (list, R) => list.map((x) => [R(), x]).sort((a, b) => a[0] - b[0]).map(([, x]) => x);
const bySeq = (events) => [...events].sort((a, b) => Number(a.seq) - Number(b.seq));
const { products, events, cooklog, freezer } = journal;
const inRecipes = new Set(journal.inRecipes);

/** Товар і стан так, як їх рахує стара Комора: числа з рядків, події за seq. */
function komoraState(rows, evs, log, frz, date) {
  const list = rows.map(core.parseProduct);
  const sorted = bySeq(evs).map((e) => ({ ...e, seq: Number(e.seq), value: e.value === '' ? null : e.value }));
  const usage = komoraLog.cookUsage(log.map(komoraLog.parseCooklog), list, frz.filter((f) => f.status === 'frozen').map((f) => ({ ...f, grams: Number(f.grams) })));
  return new Map(list.map((p) => [p.id, komora.replay(p, sorted, date,
    usage.start && usage.byProduct.has(p.id) ? { start: usage.start, items: usage.byProduct.get(p.id) } : null, komoraLog.deductMode(p, inRecipes))]));
}

function sameState(a, b, where) {
  const near = (x, y) => x === y || Math.abs(x - y) < 1e-6;
  for (const k of ['stock', 'rate', 'frozen']) if (!near(a[k], b[k])) throw new Error(`${where}: ${k} ${a[k]} ≠ ${b[k]}`);
  const lots = (x) => (x.lots || []).map((l) => `${l.u.toFixed(6)}/${l.exp}/${!!l.frozen}`).sort().join();
  if (lots(a) !== lots(b)) throw new Error(`${where}: партії ${lots(a)} ≠ ${lots(b)}`);
}

describe('спільний журнал', () => {
  it.each(Object.keys(journal.expected))('на %s — як у Комори, за будь-якого порядку рядків', (date) => {
    const upTo = events.filter((e) => e.date <= date);
    const log = cooklog.filter((r) => r.at.slice(0, 10) <= date);
    for (const seed of [0, 1, 2, 3]) {
      const st = core.stockState(products, seed ? shuffled(upTo, rng(seed)) : upTo, date, { cooklog: log, freezer: freezer.filter((f) => f.date <= date), inRecipes });
      for (const [id, want] of Object.entries(journal.expected[date])) {
        const got = st.get(id);
        if (want.stock === null) expect(got.stock).toBe(null); else expect(got.stock, `${id} ${date}`).toBeCloseTo(want.stock, 5);
        expect(got.rate, `${id} ${date}`).toBeCloseTo(want.rate, 5);
        expect(got.frozen).toBeCloseTo(want.frozen, 5);
      }
    }
  });

  it('FAM-061: «закінчилось» уранці й покупка ввечері, рядки в порядку відправки', () => {
    const opts = { cooklog, freezer, inRecipes };
    // стара Піч брала порядок рядків: покупка, потім «закінчилось» → нуль
    expect(pich.stockState(products, events, '2026-12-16', opts).get('bulgur').stock).toBe(0);
    expect(core.stockState(products, events, '2026-12-16', opts).get('bulgur').stock).toBe(500);
    expect(core.stockState(products, bySeq(events), '2026-12-16', opts).get('bulgur').stock).toBe(500);
  });

  it('«Немає вдома», якого Комора ще не записала, дає той самий залишок, що й після запису', () => {
    const before = events.filter((e) => e.id !== 'cook-c6-tuna');
    const opts = { cooklog, freezer, inRecipes };
    expect(core.missingEvents(cooklog, before).map((e) => e.id)).toEqual(['cook-c6-tuna']);
    expect(core.missingEvents(cooklog, events)).toEqual([]);
    expect(core.stockState(products, before, '2026-12-24', opts).get('tuna').stock)
      .toBe(core.stockState(products, events, '2026-12-24', opts).get('tuna').stock);
  });
});

/** Випадковий журнал: покупки (і скасовані), перевірки, готування, морозилка на місяць. */
function randomJournal(seed) {
  const R = rng(seed); const pick = (list) => list[Math.floor(R() * list.length)];
  const day = (i) => new Date(Date.UTC(2026, 11, 1 + i)).toISOString().slice(0, 10);
  const evs = []; const log = []; const frz = [];
  let seq = 1;
  for (let d = 0; d < 40; d++) {
    for (const p of products) {
      if (R() < 0.16) {
        const type = pick(['bought', 'bought', 'bought', 'checked', 'ranOut', 'added']);
        const value = type === 'bought' ? pick(['1', '2', `1@${Number(p.packSize) / 2}`]) : type === 'checked' ? pick(['none', 'week', 'twoWeeks', 'more', 'unknown']) : '';
        const e = { id: `r${seq}`, date: day(d), productId: p.id, type, value, createdAt: `2026-12-01T00:00:${String(seq % 60).padStart(2, '0')}Z`, seq: String(seq++) };
        evs.push(e);
        if (R() < 0.12) evs.push({ ...e, id: `r${seq}`, type: 'undone', value: e.id, seq: String(seq++) });
      }
      if (R() < 0.03) frz.push({ id: `f${d}${p.id}`, productId: p.id, grams: String(20 + Math.floor(R() * 200)), date: day(d), status: pick(['frozen', 'frozen', 'thrown']) });
    }
    if (R() < 0.7) log.push({ id: `c${d}`, at: `${day(d)}T09:00:00`, recipeId: `d${d}`, missing: '', used: products.filter(() => R() < 0.35).map((p) => `${p.id}=${10 + Math.floor(R() * 300)}`).join(';') });
  }
  // старі копії враховували й події після дати розрахунку — це виправлено, тож порівнюється журнал до неї
  const date = day(12 + Math.floor(R() * 27));
  return { evs: evs.filter((e) => e.date <= date), later: evs.filter((e) => e.date > date), log, frz, date };
}

describe('звірка з замороженими копіями на випадкових журналах', () => {
  it('300 журналів: залишок, швидкість і партії збігаються з Коморою й Піччю', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const { evs, later, log, frz, date } = randomJournal(seed);
      const opts = { cooklog: log, freezer: frz, inRecipes };
      const now = core.stockState(products, shuffled(evs.concat(later), rng(seed)), date, opts);
      const oldPich = pich.stockState(products, bySeq(evs), date, opts);
      const oldKomora = komoraState(products, evs, log, frz, date);
      expect([...now.keys()].sort()).toEqual([...oldPich.keys()].sort());
      for (const [id, x] of now) {
        if (x.eatNow) continue;
        sameState(x, oldPich.get(id), `Піч, seed ${seed}, ${id}`);
        const k = oldKomora.get(id);
        sameState(x, { ...k, frozen: k.frozen.reduce((a, l) => a + l.u, 0) }, `Комора, seed ${seed}, ${id}`);
      }
    }
  });
  it('уся відповідь replay, з історією, — як у Комори', () => {
    for (let seed = 1; seed <= 60; seed++) {
      const { evs, log, frz, date } = randomJournal(seed);
      const list = products.map(core.parseProduct);
      const usage = core.cookUsage(log, list, frz);
      const old = komoraState(products, evs, log, frz, date);
      for (const p of list) {
        const cook = usage.byProduct.has(p.id) ? { start: usage.start, items: usage.byProduct.get(p.id) } : null;
        const sorted = bySeq(evs).map((e) => ({ ...e, seq: Number(e.seq), value: e.value === '' ? null : e.value }));
        expect(core.replay(p, sorted, date, cook, core.deductMode(p, inRecipes))).toEqual(old.get(p.id));
      }
    }
  });
});

describe('FAM-061: шлях Комори й шлях Печі через ядро', () => {
  // Комора: розібрані товари, журнал з бази, replay по одному товару. Піч: рядки таблиці, stockState.
  const viaKomora = (evs, log, frz, date, packs) => {
    const list = products.map(core.parseProduct);
    const own = evs.map((e) => ({ ...e, seq: Number(e.seq), value: e.value === '' ? null : e.value }));
    const usage = core.cookUsage(log.map(core.parseCooklog), list, frz.filter((f) => f.status === 'frozen'));
    return new Map(list.map((p) => [p.id, core.replay(p, own, date,
      usage.byProduct.has(p.id) ? { start: usage.start, items: usage.byProduct.get(p.id) } : null, core.deductMode(p, inRecipes), { packs })]));
  };
  it.each([false, true])('200 журналів, рядки кожного разу в іншому порядку, packs: %s', (packs) => {
    for (let seed = 1; seed <= 200; seed++) {
      const { evs, later, log, frz, date } = randomJournal(seed);
      const all = evs.concat(later);
      const pichState = core.stockState(products, shuffled(all, rng(seed)), date, { cooklog: log, freezer: frz, inRecipes, packs });
      const komoraSide = viaKomora(shuffled(all, rng(seed + 1000)), log, frz, date, packs);
      for (const [id, x] of pichState) {
        if (x.eatNow) continue;
        const k = komoraSide.get(id);
        sameState(x, { ...k, frozen: k.frozen.reduce((a, l) => a + l.u, 0) }, `seed ${seed}, ${id}`);
        if (packs) expect(x.packs, `seed ${seed}, ${id}`).toEqual(k.packs);
      }
    }
  });
});
