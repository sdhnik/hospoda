// Облік упаковок (replay з packs: true): відкриті й закриті окремо, дата відкриття — лише з журналу Печі.
import { describe, it, expect } from 'vitest';
import { replay, stockState, NEVER, cookUsage, mlPerGram, perGram, parseProduct } from '../src/stock.js';

const yogurt = { id: 'y', name: 'Йогурт', packType: 'package', packSize: 1000, unit: 'g', daysPerPack: 7, storage: 'fridge', shelfLifeDays: 14, openDays: 7 };
const cottage = { ...yogurt, id: 'y', packSize: 250, shelfLifeDays: 5, openDays: 3 };
let n = 0;
const ev = (date, type, value = null, id = `e${++n}`) => ({ id, productId: 'y', date: `2026-12-${date}`, type, value, seq: ++n });
const dish = (date, amount, recipeId = 'd') => ({ date: `2026-12-${date}`, amount, recipeId });
const run = (events, items, today, product = yogurt, mode = 'recipe') =>
  replay(product, events, `2026-12-${today}`, items.length ? { start: items[0].date, items } : null, mode, { packs: true });

describe('кілька упаковок', () => {
  it('страва відкриває одну, решта лишаються закритими', () => {
    const { stock, packs } = run([ev('13', 'bought', '3')], [dish('14', 200)], '15');
    expect(stock).toBe(2800);
    expect(packs.opened).toEqual([{ u: 800, since: '2026-12-14', until: '2026-12-20', exact: true }]);
    expect(packs.sealed.map((x) => x.u)).toEqual([1000, 1000]);
    expect(packs.unknown).toBe(0);
  });
  it('далі береться відкрита, а не нова', () => {
    const { packs } = run([ev('13', 'bought', '2')], [dish('14', 200), dish('16', 300), dish('18', 100)], '18');
    expect(packs.opened).toEqual([{ u: 400, since: '2026-12-14', until: '2026-12-20', exact: true }]);
    expect(packs.sealed).toHaveLength(1);
  });
  it('страва на півтори упаковки: одна з’їдена, друга відкрита', () => {
    const { stock, packs } = run([ev('13', 'bought', '3')], [dish('14', 1500)], '14');
    expect(stock).toBe(1500);
    expect(packs.opened.map((x) => x.u)).toEqual([500]);
    expect(packs.sealed.map((x) => x.u)).toEqual([1000]);
  });
  it('з’їдена рівно ціла упаковка відкритої не лишає', () => {
    const { packs } = run([ev('13', 'bought', '2')], [dish('14', 1000)], '14');
    expect(packs.opened).toEqual([]);
    expect(packs.sealed).toHaveLength(1);
  });
  it('прострочена відкрита зникає сама, закрита лишається', () => {
    const items = [dish('14', 200)];
    expect(run([ev('13', 'bought', '2')], items, '20').stock).toBe(1800);
    const st = run([ev('13', 'bought', '2')], items, '21');
    expect(st.stock).toBe(1000);
    expect(st.packs.opened).toEqual([]);
    expect(st.history.filter((e) => e.type === 'spoiled')).toMatchObject([{ date: '2026-12-21', value: 800, opened: '2026-12-14', exact: true }]);
  });
  it('страва після терміну відкритої бере нову упаковку', () => {
    const { stock, packs } = run([ev('13', 'bought', '2')], [dish('14', 200), dish('22', 100)], '22');
    expect(stock).toBe(900);
    expect(packs.opened).toEqual([{ u: 900, since: '2026-12-22', until: '2026-12-27', exact: true }]);
  });
  it('упаковки різного розміру рахуються за своїм розміром', () => {
    const { packs } = run([ev('13', 'bought', '1@500'), ev('13', 'bought', '1')], [dish('14', 600)], '14');
    expect(packs.opened.map((x) => x.u)).toEqual([900]);
    expect(packs.sealed).toEqual([]);
  });
});

describe('повторні покупки', () => {
  it('нова покупка не змінює дату відкриття старої', () => {
    const { stock, packs } = run([ev('13', 'bought', '1'), ev('18', 'bought', '1')], [dish('14', 200), dish('19', 100)], '19');
    expect(stock).toBe(1700);
    expect(packs.opened).toEqual([{ u: 700, since: '2026-12-14', until: '2026-12-20', exact: true }]);
    expect(packs.sealed).toMatchObject([{ u: 1000, bought: '2026-12-18' }]);
  });
  it('скасована покупка зникає разом зі своєю упаковкою', () => {
    const { stock, packs } = run([ev('13', 'bought', '1'), ev('13', 'bought', '1', 'bad'), ev('13', 'undone', 'bad')], [dish('14', 200)], '15');
    expect(stock).toBe(800);
    expect(packs.sealed).toEqual([]);
  });
  it('швидкопсувне: відкрита живе не довше за термін закритої, а бере страва ту, що зіпсується раніше', () => {
    const events = [ev('13', 'bought', '1'), ev('16', 'bought', '1')];
    const { packs } = run(events, [dish('17', 100)], '17', cottage);
    expect(packs.opened).toEqual([{ u: 150, since: '2026-12-17', until: '2026-12-18', exact: true }]); // 13 + 5, а не 17 + 2
    expect(packs.sealed).toMatchObject([{ u: 250, bought: '2026-12-16', until: '2026-12-21' }]);
  });
});

describe('скасування готування', () => {
  it('без запису в журналі упаковка знову закрита', () => {
    const events = [ev('13', 'bought', '1')];
    expect(run(events, [dish('14', 200)], '15').packs.opened).toHaveLength(1);
    const { stock, packs } = run(events, [], '15');
    expect(stock).toBe(1000);
    expect(packs.opened).toEqual([]);
    expect(packs.sealed).toHaveLength(1);
  });
  it('скасовано перше з двох: відкрито в день другого', () => {
    const { packs } = run([ev('13', 'bought', '1')], [dish('17', 100)], '17');
    expect(packs.opened).toEqual([{ u: 900, since: '2026-12-17', until: '2026-12-23', exact: true }]);
  });
  it('той самий запис журналу двічі списується раз', () => {
    const row = { id: 'c1', at: '2026-12-14T09:00:00', recipeId: 'd', used: 'y=200' };
    const st = stockState([yogurt], [ev('13', 'bought', '1')], '2026-12-15', { cooklog: [row, { ...row }], inRecipes: new Set(['y']), packs: true });
    expect(st.get('y').stock).toBe(800);
  });
});

describe('поза Піччю', () => {
  const mixed = { ...yogurt, outsideRecipes: true };
  it('з’їдене поза стравами: упаковка почата, дати немає, терміну не вигадуємо', () => {
    const { packs, stock } = run([ev('13', 'bought', '2')], [], '16', mixed, 'mixed');
    expect(stock).toBeLessThan(2000);
    expect(packs.opened).toEqual([]);
    expect(packs.sealed).toHaveLength(1);
    expect(packs.unknown).toBeCloseTo(stock - 1000);
  });
  it('страва з уже початої упаковки: відкрито не пізніше цього дня', () => {
    const { packs } = run([ev('13', 'bought', '1')], [dish('16', 100)], '16', mixed, 'mixed');
    expect(packs.opened).toMatchObject([{ since: '2026-12-16', until: '2026-12-22', exact: false }]);
  });
  it('перевірка залишку не дає дати: кількість з неї — невідомо чи відкрита', () => {
    const { stock, packs } = run([ev('13', 'bought', '2'), ev('15', 'checked', 'week')], [], '15');
    expect(stock).toBeCloseTo(1000 / 7 * 4, 5);
    expect(packs).toMatchObject({ opened: [], sealed: [] });
    expect(packs.unknown).toBeCloseTo(stock);
  });
  it('перевірка не скасовує відомого відкриття', () => {
    const { packs, stock } = run([ev('13', 'bought', '1'), ev('15', 'checked', 'twoWeeks')], [dish('14', 200)], '15');
    expect(packs.opened).toEqual([{ u: 800, since: '2026-12-14', until: '2026-12-20', exact: true }]);
    expect(packs.unknown).toBeCloseTo(stock - 800);
  });
  it('«закінчилось» прибирає все, а невідомий залишок лишається невідомим', () => {
    expect(run([ev('13', 'bought', '2'), ev('16', 'ranOut')], [dish('14', 200)], '17')).toMatchObject({ stock: 0, packs: { opened: [], sealed: [], unknown: 0 } });
    expect(run([ev('13', 'added')], [dish('14', 200)], '15')).toMatchObject({ stock: null, packs: null });
  });
});

describe('межі', () => {
  it('без openDays, на вагу, поштучно і в морозилці упаковок не ведемо', () => {
    for (const p of [{ ...yogurt, openDays: undefined }, { ...yogurt, packType: 'weight' }, { ...yogurt, packType: 'piece' }, { ...yogurt, storage: 'freezer' }]) {
      const st = run([ev('13', 'bought', '1')], [dish('14', 200)], '30', p);
      expect(st.packs).toBe(null);
      expect(st.lots.every((l) => l.exp === NEVER)).toBe(true);
    }
  });
  it('заморожене з відкритої упаковки не псується, розморожене живе 2 дні', () => {
    const bread = { ...yogurt, freezable: true, openDays: 3 };
    const items = [dish('14', 200), { ...dish('15', 500), freeze: true }];
    const st = run([ev('13', 'bought', '1')], items, '20', bread);
    expect(st.stock).toBe(500); // решта 300 відкритих зіпсувалась 17-го
    expect(st.frozen).toEqual([{ u: 500, since: '2026-12-15' }]);
    expect(run([ev('13', 'bought', '1')], [...items, dish('20', 100)], '21', bread).stock).toBe(400);
    expect(run([ev('13', 'bought', '1')], [...items, dish('20', 100)], '22', bread).stock).toBe(0);
  });
  it('заплановані страви відкривають упаковки наперед — для залишку на день закупів', () => {
    const st = stockState([yogurt], [ev('13', 'bought', '1')], '2026-12-20', {
      inRecipes: new Set(['y']), packs: true, planned: [{ date: '2026-12-19', recipeId: 'd', uses: new Map([['y', 300]]) }],
    }).get('y');
    expect(st.packs.opened).toEqual([{ u: 700, since: '2026-12-19', until: '2026-12-25', exact: true }]);
    expect(st.lots).toMatchObject([{ exp: '2026-12-25' }]); // термін бачать і ті, хто читає лише партії
  });
});

it('облік упаковок не змінює товарів без термінів і не збільшує залишку', async () => {
  const j = (await import('./fixtures/stock-journal.json')).default;
  const opts = { cooklog: j.cooklog, freezer: j.freezer, inRecipes: new Set(j.inRecipes) };
  for (const date of Object.keys(j.expected)) {
    const a = stockState(j.products, j.events, date, opts); const b = stockState(j.products, j.events, date, { ...opts, packs: true });
    for (const p of j.products) {
      const x = a.get(p.id); const y = b.get(p.id);
      if (!p.openDays && !p.shelfLifeDays) expect(y).toMatchObject({ stock: x.stock, rate: x.rate, lots: x.lots });
      else if (x.stock !== null) expect(y.stock).toBeLessThanOrEqual(x.stock + 1e-9);
      if (y.packs) expect(y.packs.unknown + [...y.packs.opened, ...y.packs.sealed].reduce((s, l) => s + l.u, 0)).toBeCloseTo(y.stock - y.frozen, 6);
    }
  }
});

it('модуль підключається як hospoda-core/stock, без мережі й бази', async () => {
  const { readFileSync } = await import('node:fs');
  expect((await import('hospoda-core/stock')).stockState).toBe(stockState);
  expect(readFileSync(new URL('../src/stock.js', import.meta.url), 'utf8')).not.toMatch(/^import /m);
});

it('журнал приймає і рядки таблиці, і вже розібрані записи', () => {
  const egg = [{ id: 'e', unit: 'pcs', gramsPerPiece: 55 }];
  const want = [{ date: '2026-12-01', amount: 2, recipeId: 'r' }];
  expect(cookUsage([{ date: '2026-12-01', recipeId: 'r', used: [{ productId: 'e', grams: 110 }] }], egg).byProduct.get('e')).toEqual(want);
  const row = { id: 'c1', at: '2026-12-01T09:00:00', recipeId: 'r', used: 'e=110' };
  expect(cookUsage([row, row, {}], egg)).toEqual({ start: '2026-12-01', byProduct: new Map([['e', want]]) });
});

describe('кількість з невідомою датою відкриття (loose) береться раніше за закриту упаковку', () => {
  // «До тижня» 13-го: удома 4/7 упаковки, термін невідомий; 14-го куплено нову
  const events = () => [ev('12', 'added'), ev('13', 'checked', 'week'), ev('14', 'bought', '1')];
  const left = (4 / 7) * 1000;
  it('страва бере її першою, нова упаковка лишається закритою', () => {
    const { stock, packs } = run(events(), [dish('15', 300)], '15');
    expect(stock).toBeCloseTo(left + 700, 6);
    expect(packs.opened).toEqual([{ u: expect.closeTo(left - 300, 6), since: '2026-12-15', until: '2026-12-21', exact: false }]);
    expect(packs.sealed).toEqual([{ u: 1000, size: 1000, bought: '2026-12-14', until: '2026-12-28' }]);
    expect(packs.unknown).toBe(0);
  });
  it('решту страва добирає із закритої: відкрито того дня', () => {
    const { packs } = run(events(), [dish('15', 900)], '15');
    expect(packs.unknown).toBe(0);
    expect(packs.opened).toMatchObject([{ since: '2026-12-15', until: '2026-12-21', exact: true }]);
  });
  it('відкрита з відомою датою — все одно перша', () => {
    const list = [ev('12', 'bought', '1'), ev('14', 'checked', 'more')]; // відкрита 13-го, з перевірки — більше
    const { packs } = run(list, [dish('13', 300), dish('15', 200)], '15');
    expect(packs.opened).toMatchObject([{ u: 500, since: '2026-12-13' }]);
  });
  it('без страв нічого не списується й дати не вигадано', () => {
    const { packs } = run(events(), [], '27');
    expect(packs.opened).toEqual([]);
    expect(packs.unknown).toBeCloseTo(left, 6);
  });
});

describe('верхня межа дати відкриття: перше готування з невідомого залишку', () => {
  // «До тижня» — 4/7 упаковки; скільки днів вона вже відкрита, невідомо
  const left = (4 / 7) * 1000;
  const one = () => [ev('12', 'added'), ev('13', 'checked', 'week')];
  // перевірка каже, що вдома більше за одну упаковку, але не скільки їх
  const many = () => [ev('12', 'added'), ev('13', 'checked', 'more')];
  const total = () => run(many(), [], '13').stock;

  it('три стани: точна дата, «не пізніше», невідома', () => {
    expect(run([ev('13', 'bought', '1')], [dish('14', 200)], '14').packs.opened).toMatchObject([{ since: '2026-12-14', exact: true }]);
    expect(run(one(), [dish('14', 100)], '14').packs).toMatchObject({ opened: [{ since: '2026-12-14', until: '2026-12-20', exact: false }], unknown: 0 });
    const { packs } = run(one(), [], '14');
    expect(packs).toMatchObject({ opened: [], unsure: 0 });
    expect(packs.unknown).toBeCloseTo(left, 6);
  });
  it('повторне готування терміну не подовжує', () => {
    const { packs } = run(one(), [dish('14', 100), dish('17', 100), dish('20', 100)], '20');
    expect(packs.opened).toEqual([{ u: expect.closeTo(left - 300, 6), since: '2026-12-14', until: '2026-12-20', exact: false }]);
    expect(run(one(), [dish('14', 100), dish('20', 100)], '21').stock).toBe(0);
  });
  it('межа не довша за термін закритої упаковки', () => {
    const { packs } = run([ev('12', 'bought', '1'), ev('13', 'checked', 'week')], [dish('14', 100)], '14', { ...yogurt, shelfLifeDays: 3 });
    expect(packs.opened).toMatchObject([{ since: '2026-12-14', until: '2026-12-15', exact: false }]);
  });
  it('дата не переходить на іншу упаковку', () => {
    const list = [...one(), ev('14', 'bought', '1')];
    const { packs } = run(list, [dish('15', 100), dish('17', left)], '17');
    expect(packs.opened).toEqual([{ u: expect.closeTo(900, 6), since: '2026-12-17', until: '2026-12-23', exact: true }]);
    expect(packs.sealed).toEqual([]);
  });
  it('у залишку кілька упаковок: дати немає, просимо уточнити наявність', () => {
    const st = run(many(), [dish('14', 100)], '14');
    expect(total()).toBeGreaterThan(1000);
    expect(st.packs.opened).toEqual([]);
    expect(st.packs.unknown).toBeCloseTo(total() - 100, 6);
    expect(st.packs.unsure).toBeCloseTo(total() - 100, 6);
    expect(run(many(), [dish('14', 100)], '26').stock).toBeCloseTo(total() - 100, 6); // нічого не списано за припущенням
  });
  it('щойно лишилося не більше однієї упаковки, наступна страва дає межу', () => {
    const { packs } = run(many(), [dish('14', total() - 900), dish('16', 100)], '16');
    expect(packs).toMatchObject({ opened: [{ u: expect.closeTo(800, 6), since: '2026-12-16', exact: false }], unknown: 0, unsure: 0 });
  });
  it('списання поза стравами й перевірка дати не дають', () => {
    const { packs } = run(one(), [], '16', { ...yogurt, outsideRecipes: true }, 'mixed');
    expect(packs).toMatchObject({ opened: [], unsure: 0 });
  });
  it('псування за межею позначено як оцінку: exact: false', () => {
    const { history } = run(one(), [dish('14', 100)], '21');
    expect(history.filter((x) => x.type === 'spoiled')).toMatchObject([{ date: '2026-12-21', opened: '2026-12-14', exact: false, synthetic: true }]);
  });
});

describe('готування в день закупів', () => {
  const bread = { id: 'y', name: 'Хліб', packType: 'package', packSize: 140, unit: 'g', daysPerPack: 7, storage: 'cupboard', shelfLifeDays: 4 };
  const freeze = (date, amount) => ({ date: `2026-12-${date}`, amount, freeze: true });
  it('спершу береться те, що вже було вдома, навіть заморожене; куплене сьогодні — потім', () => {
    const { lots } = run([ev('14', 'bought', '1'), ev('20', 'bought', '1')], [freeze('16', 100), dish('20', 90)], '20', bread);
    expect(lots.filter((l) => !l.frozen).map((l) => [l.u, l.bought ?? null]).sort()).toEqual([[10, null], [140, '2026-12-20']]);
  });
  it('домашнього не вистачає — решта з нової упаковки', () => {
    const { packs } = run([ev('14', 'bought', '1'), ev('20', 'bought', '1')], [dish('19', 800), dish('20', 300)], '20');
    expect(packs.opened.map((x) => x.u)).toEqual([900]);
  });
  it('розморожений залишок позначено: повторно його не заморожують', () => {
    const { lots } = run([ev('14', 'bought', '1')], [freeze('16', 100), dish('19', 60)], '19', bread);
    expect(lots).toEqual([expect.objectContaining({ u: 40, frozen: false, thawed: true })]);
  });
});

describe('олія: грами рецепта й мілілітри пляшки', () => {
  const oil = { id: 'oil', name: 'Оливкова олія', unit: 'l', packSize: '0.75', packType: 'package', fat100: '91' };
  it('91 г жиру на 100 мл: 91 г олії — це 100 мл, не 91', () => {
    expect(mlPerGram(oil) * 91).toBeCloseTo(100, 9);
    expect(perGram(parseProduct(oil)) * 91).toBeCloseTo(0.1, 9);
  });
  it('етикетка на 100 г або без жиру, інші рідини й жирне на вагу — без вигаданої густини', () => {
    expect(mlPerGram({ ...oil, fat100: '100' })).toBe(1);
    expect(mlPerGram({ ...oil, fat100: '' })).toBe(1);
    expect(mlPerGram({ name: 'Молоко', unit: 'l', fat100: '1.5' })).toBe(1);
    expect(mlPerGram({ ...oil, unit: 'g' })).toBe(1);
  });
  it('правило лише для оливкової олії: іншим оліям, хоч і з тією ж іконкою, густини не приписуємо', () => {
    expect(mlPerGram({ ...oil, name: 'Соняшникова олія', icon: 'oil' })).toBe(1);
    expect(mlPerGram({ ...oil, name: 'Кунжутна олія', icon: 'oil' })).toBe(1);
  });
});
