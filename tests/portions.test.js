// Спільний розрахунок порцій: точні кількості, цілі яйця, часткові тортильї й консерви, округлення лише для екрана.
import { describe, it, expect } from 'vitest';
import { parseQty, ingredientGrams, factorFor, scaledGrams, dishUses, showGrams, showQty, storeNumber } from '../src/portions.js';
import { replay, parseCooklog, perGram } from '../src/stock.js';

const P = new Map([
  { id: 'egg', name: 'Яйця', icon: 'egg', unit: 'pcs', gramsPerPiece: '55' },
  { id: 'tort', name: 'Тортильї', icon: 'tortilla', unit: 'pcs', gramsPerPiece: '60' },
  { id: 'chick', name: 'Нут консервований', unit: 'pcs', gramsPerPiece: '240' },
  { id: 'lemon', name: 'Лимони', icon: 'lemon', unit: 'pcs', gramsPerPiece: '150' },
  { id: 'passata', name: 'Passata', unit: 'g' },
  { id: 'bread', name: 'Хліб', unit: 'g' },
  { id: 'oil', name: 'Олія', icon: 'olive_oil', unit: 'ml' },
  { id: 'onion', name: 'Цибуля', unit: 'pcs' },
].map((p) => [p.id, p]));
const ing = (productId, qty, grams = '', more = {}) => ({ productId, name: P.get(productId).name, qty, grams, role: 'veg', scalable: 'true', ...more });
const uses = (list, p) => Object.fromEntries(dishUses(list, p, P));
const PORTIONS = [0.6, 0.75, 0.85, 1, 1.15, 1.35, 1.5];

describe('кількість тексту', () => {
  it('дроби, діапазон, позначка «приблизно»', () => {
    expect(parseQty('½ шт.')).toMatchObject({ n: 0.5, unit: 'шт.' });
    expect(parseQty('1½ банки')).toMatchObject({ n: 1.5, unit: 'банки' });
    expect(parseQty('1/2 шт.').n).toBe(0.5);
    expect(parseQty('1,5 банки').n).toBe(1.5);
    expect(parseQty('3–4 листки')).toMatchObject({ n: 3.5, range: true });
    expect(parseQty('~2 шт.')).toMatchObject({ n: 2, prefix: '~' });
    expect(parseQty('жменя')).toBeNull();
    expect(parseQty('')).toBeNull();
  });
});

describe('грами рецепта', () => {
  it('лимони: «½ шт.», «1 шт.» — з ваги штуки, «1 ч. л. соку» — ложкою', () => {
    expect(ingredientGrams(ing('lemon', '½ шт.'), P.get('lemon'))).toEqual({ grams: 75, how: 'piece' });
    expect(ingredientGrams(ing('lemon', '1 шт.'), P.get('lemon')).grams).toBe(150);
    expect(ingredientGrams(ing('lemon', '1 ч. л. соку'), P.get('lemon'))).toEqual({ grams: 5, how: 'measure' });
  });
  it('грами рецепта важливіші за вагу штуки; ваги, якої немає, не вигадуємо', () => {
    expect(ingredientGrams(ing('lemon', '1 шт.', '120'), P.get('lemon')).grams).toBe(120);
    expect(ingredientGrams(ing('onion', '1 шт.'), P.get('onion'))).toEqual({ grams: null, problem: 'piece' });
    expect(ingredientGrams(ing('onion', ''), P.get('onion'))).toEqual({ grams: null, problem: 'qty' });
    expect(uses([ing('onion', '1 шт.')], 1)).toEqual({});
  });
  it('вага з кількості й примітки, дрібка — нуль', () => {
    expect(ingredientGrams({ qty: '0,5 кг' }).grams).toBe(500);
    expect(ingredientGrams({ qty: '200 мл' }).grams).toBe(200);
    expect(ingredientGrams({ qty: '1 шт.', note: '(~150 г)' })).toEqual({ grams: 150, how: 'note' });
    expect(ingredientGrams({ qty: 'дрібка' }).grams).toBe(0);
    expect(ingredientGrams({ qty: '1 ст. л.', name: 'Олія' }).grams).toBe(13);
  });
});

describe('порція', () => {
  it('більша — усе, крім «фіксовано»; менша — лише основа й жир', () => {
    const base = ing('bread', '70 г', '70', { role: 'base' });
    expect([0.6, 1, 1.5].map((p) => factorFor(base, p))).toEqual([0.6, 1, 1.5]);
    expect([0.6, 1, 1.5].map((p) => factorFor(ing('passata', '100 г', '100'), p))).toEqual([1, 1, 1.5]);
    expect(factorFor({ ...base, scalable: 'false' }, 1.5)).toBe(1);
    expect(factorFor(ing('lemon', '½ шт.'), 1.5)).toBe(1); // грамів у рецепті немає — кількість як у рецепті
  });
  it('грами множаться точно, без кроку 5 г', () => {
    expect(uses([ing('passata', '150 г', '150')], 1.15).passata).toBeCloseTo(172.5, 9);
    expect(uses([ing('passata', '50 г', '50')], 1.35).passata).toBeCloseTo(67.5, 9);
    for (const p of PORTIONS) expect(uses([ing('bread', '35 г', '35', { role: 'base' })], p).bread).toBeCloseTo(35 * p, 9);
  });
  it('яйця цілі, якщо в рецепті ціле число', () => {
    const eggs = (n, p) => uses([ing('egg', `${n} шт.`, String(55 * n))], p).egg / 55;
    expect([1.15, 1.2, 1.35, 1.5].map((p) => eggs(3, p))).toEqual([3, 4, 4, 5]);
    expect(eggs(1, 1.35)).toBe(1);
    expect(uses([ing('egg', '1 шт.', '55', { role: 'base' })], 0.4).egg).toBe(55); // щонайменше одне
    expect(uses([ing('egg', '½ шт.', '27.5')], 1.5).egg).toBeCloseTo(41.25, 9); // рецепт сам передбачає частину
    expect(uses([ing('egg', '100 г', '100')], 1.15).egg).toBeCloseTo(115, 9);
  });
  it('тортильї й консерви — частково', () => {
    expect(uses([ing('tort', '1 шт.', '60')], 1.35).tort).toBeCloseTo(81, 9);
    expect(uses([ing('chick', '½ банки', '120')], 1.15).chick).toBeCloseTo(138, 9);
  });
  it('той самий товар двічі додається; «за бажанням» і незв’язане — ні', () => {
    expect(uses([ing('oil', '1 ч. л.', '4.5', { role: 'fat' }), ing('oil', '1 ст. л.', '13', { scalable: 'false' })], 1.5).oil).toBeCloseTo(19.75, 9);
    expect(uses([ing('oil', '1 ч. л.', '5', { optional: 'true' }), { ...ing('oil', '1 ч. л.', '5'), productId: 'none' }], 1)).toEqual({});
  });
  it('factor — справжній множник: калорії й списання з тих самих грамів', () => {
    const x = scaledGrams(ing('egg', '3 шт.', '165'), 1.15, P.get('egg'));
    expect(x).toMatchObject({ grams: 165, factor: 1 });
    expect(scaledGrams(ing('onion', '1 шт.'), 1.15, P.get('onion'))).toEqual({ grams: null, problem: 'piece', factor: 1 });
  });
});

describe('екран окремо від розрахунку', () => {
  const show = (id, qty, grams, p, more) => showQty(ing(id, qty, grams, more), p, P.get(id));
  it('грами до 1, мілілітри для рідин', () => {
    expect(show('passata', '150 г', '150', 1.15)).toBe('173 г');
    expect(show('passata', '0,5 кг', '500', 1.15)).toBe('575 г');
    expect(show('passata', '62 г', '62', 1)).toBe('62 г');
    expect(show('oil', '200 мл', '200', 1.35)).toBe('270 мл');
    expect(showGrams(0.3)).toBe('< 1 г');
  });
  it('штуки в дужках до десятих, без кулінарних дробів', () => {
    expect(show('tort', '1 шт.', '60', 1.4)).toBe('84 г (1,4 шт.)');
    expect(show('tort', '1 шт.', '60', 1)).toBe('60 г (1 шт.)');
    expect(show('chick', '½ банки', '120', 1.15)).toBe('138 г (0,6 банки)');
    expect(show('chick', '1 банка', '240', 2)).toBe('480 г (2 банки)');
    expect(show('lemon', '½ шт.', '', 1.5)).toBe('75 г (0,5 шт.)');
    expect(show('bread', '2 скибки', '70', 1.35)).toBe('95 г (2,7 скибки)');
    expect(show('oil', '1 ст. л.', '13', 1.5, { role: 'fat' })).toBe('20 мл (1,5 ст. л.)');
  });
  it('неподільне — цілими штуками', () => {
    expect(show('egg', '3 шт.', '165', 1.15)).toBe('3 шт.');
    expect(show('egg', '3 шт.', '165', 1.35)).toBe('4 шт.');
    expect(showQty({ name: 'Бульйон', qty: '1 кубик', grams: '10' }, 1.35)).toBe('1 кубик');
  });
  it('без підтвердженої ваги грамів не показує', () => {
    expect(show('onion', '1 шт.', '', 1)).toBe('1 шт.');
    expect(show('lemon', '1 ч. л. соку', '', 1.5)).toBe('1 ч. л. соку');
    expect(showQty({ name: 'Паприка', qty: '½ ч. л.' })).toBe('0,5 ч. л.');
    expect(showQty({ name: 'Сіль', qty: 'дрібка' })).toBe('дрібка');
  });
  it('діапазон і слова: грами точні, дужки лише без зміни порції', () => {
    expect(show('bread', '3–4 листки', '30', 1)).toBe('30 г (3–4 листки)');
    expect(show('bread', '3–4 листки', '30', 1.5)).toBe('45 г');
    expect(show('bread', 'жменя', '30', 1)).toBe('30 г (жменя)');
  });
  it('частина інгредієнта в кроці', () => {
    const tort = ing('tort', '2 шт.', '120');
    expect(showQty(tort, 1.5, P.get('tort'), '1 шт.')).toBe('90 г (1,5 шт.)');
    expect(showQty(ing('passata', '150 г', '150'), 1.15, P.get('passata'), '50 г')).toBe('58 г');
    expect(showQty(ing('egg', '3 шт.', '165'), 1.5, P.get('egg'), '1')).toBe('2 шт.');
    expect(showQty(tort, 1, P.get('tort'), 'решта')).toBe('решта');
  });
  it('показане збігається зі списаним до пів грама', () => {
    for (const p of PORTIONS) for (const g of [35, 62, 150, 241]) {
      const x = ing('bread', `${g} г`, String(g), { role: 'base' });
      expect(Math.abs(parseInt(showQty(x, p, P.get('bread')), 10) - dishUses([x], p, P).get('bread'))).toBeLessThanOrEqual(0.5 + 1e-6);
    }
  });
});

describe('записана кількість і запас', () => {
  const buy = (id, value) => ({ id: `b-${id}`, productId: id, date: '2026-12-13', type: 'bought', value, seq: 1 });
  const passata = { id: 'passata', name: 'Passata', packType: 'package', packSize: 500, unit: 'g', storage: 'cupboard', shelfLifeDays: 300, openDays: 4 };
  const cooked = (id, rows) => rows.map(([date, g]) => parseCooklog({ id: date, at: `${date}T08:00:00Z`, recipeId: `r${date}`, used: `${id}=${storeNumber(g)}` }))
    .map((e) => ({ date: e.date, recipeId: e.recipeId, amount: e.used[0].grams }));
  const run = (p, id, items, today, value) => replay(p, [buy(id, value)], today, { start: '2026-12-13', items }, 'recipe', { packs: true });

  it('без похибки двійкових дробів', () => {
    expect(storeNumber(0.1 + 0.2)).toBe('0.3');
    expect(storeNumber(500 / 3)).toBe('166.666667');
    expect(storeNumber(150)).toBe('150');
  });
  it('passata: три третини пачки не відкривають наступної', () => {
    const st = run(passata, 'passata', cooked('passata', [['2026-12-14', 500 / 3], ['2026-12-15', 500 / 3], ['2026-12-16', 500 / 3]]), '2026-12-25', '2');
    expect(st.packs.opened).toEqual([]);
    expect(st.packs.sealed.map((l) => l.u)).toEqual([500]);
    expect(st.history.some((e) => e.type === 'spoiled')).toBe(false);
  });
  it('passata: справжні кілька грамів понад пачку нову відкривають', () => {
    const st = run(passata, 'passata', cooked('passata', [['2026-12-14', 503]]), '2026-12-14', '2');
    expect(st.packs.opened.map((l) => l.u)).toEqual([497]);
  });
  it('хліб: заморожено скибки по 35 г — вистачає рівно на стільки ж скибок', () => {
    const bread = { id: 'bread', name: 'Хліб', packType: 'package', packSize: 500, unit: 'g', storage: 'cupboard', shelfLifeDays: 5 };
    const slice = dishUses([ing('bread', '1 скибка', '35', { role: 'base' })], 1, P).get('bread');
    const items = [{ date: '2026-12-13', amount: 395, recipeId: 'x' }, { date: '2026-12-17', amount: Number(storeNumber(slice * 3)), freeze: true },
      ...['2026-12-20', '2026-12-21', '2026-12-22'].map((date) => ({ date, amount: slice, recipeId: 'toast' }))];
    expect(run(bread, 'bread', items.slice(0, 4), '2026-12-21', '1').stock).toBeCloseTo(35, 6);
    expect(run(bread, 'bread', items, '2026-12-22', '1').stock).toBe(0);
  });
  it('товар у кілограмах: потреба без сотих', () => {
    expect(storeNumber(172.5 * perGram({ unit: 'kg' }))).toBe('0.1725');
  });
});
