// Спільний розрахунок порцій Комори й Печі: скільки грамів кожного товару йде на страву за порції p.
//
//   import { dishUses, ingredientGrams } from 'hospoda-core/portions';
//
// Окремий вхід пакета, як і stock: без мережі й бази, усі функції чисті. Одна кількість для меню, закупів,
// списання й калорій. Правила:
//  • кількість множиться точно; округлення для екрана — лише у функціях show…, у розрахунок воно не йде;
//  • неподільне (яйця, кубики, капсули, пакетики) — ціле, якщо в рецепті ціле число; тортильї, консерви, часник, хліб
//    та решта можуть бути частковими;
//  • до цілих упаковок округлює Список Комори під час закупів, не цей модуль.

const str = (v) => (v === null || v === undefined ? '' : String(v).trim());
const num = (v) => { const s = str(v).replace(',', '.'); if (!s) return undefined; const n = Number(s); return Number.isFinite(n) ? n : undefined; };
const low = (s) => str(s).toLowerCase();
const no = (v) => v === false || low(v) === 'false';
const yes = (v) => v === true || ['true', '1', 'так'].includes(low(v));

/* ---------- Кількість тексту ---------- */

const FRACTIONS = { '½': 0.5, '¼': 0.25, '¾': 0.75, '⅓': 1 / 3, '⅔': 2 / 3 };

/**
 * «1½ шт.», «½ шт.», «1/2 шт.», «1,5 банки», «3–4 листки» → { n, unit, prefix, range } або null, якщо числа немає.
 * Діапазон — середнє; unit — усе після числа, малими літерами не зводиться.
 */
export function parseQty(qty) {
  const s = str(qty);
  const prefix = s.match(/^[~≈]\s*/)?.[0] ?? '';
  const t = s.slice(prefix.length);
  const done = (n, m, range = false) => (Number.isFinite(n) ? { n, unit: t.slice(m[0].length).trim(), prefix, range } : null);
  const d = (x) => Number(x.replace(',', '.'));
  let m = t.match(/^(\d+(?:[.,]\d+)?)\s*[–—-]\s*(\d+(?:[.,]\d+)?)/);
  if (m) return done((d(m[1]) + d(m[2])) / 2, m, true);
  m = t.match(/^(\d+)\s*\/\s*(\d+)/);
  if (m) return done(Number(m[1]) / Number(m[2]), m);
  m = t.match(/^(\d+(?:[.,]\d+)?)?\s*([½¼¾⅓⅔])?/);
  if (!m[1] && !m[2]) return null;
  return done((m[1] ? d(m[1]) : 0) + (m[2] ? FRACTIONS[m[2]] : 0), m);
}

/* ---------- Грами в рецепті ---------- */

// Грами на одиницю для «кухонних» мір. Олія й мед важчі/легші за воду — за назвою чи іконкою.
const OILY = /олі[яї]|масло|oil/i;
const SYRUP = /мед|сироп|honey|syrup/i;
function spoonGrams(kind, name, icon) {
  const oil = OILY.test(name) || icon === 'oil' || icon === 'olive_oil' || icon === 'butter';
  const syrup = SYRUP.test(name) || icon === 'honey' || icon === 'maple_syrup';
  if (kind === 'tbsp') return oil ? 13 : syrup ? 21 : 15;
  return oil ? 4.5 : syrup ? 7 : 5;
}

const MEASURES = [
  { re: /^ст\.?\s*л\.?|^столов\S*\s+ложк/, grams: (n, ic) => spoonGrams('tbsp', n, ic) },
  { re: /^ч\.?\s*л\.?|^чайн\S*\s+ложк/, grams: (n, ic) => spoonGrams('tsp', n, ic) },
  { re: /^зуб/, grams: () => 5 },
  { re: /^жмен/, grams: () => 30 },
  { re: /^склянк/, grams: () => 200 },
  { re: /^скибк/, grams: () => 30 },
  { re: /^пуч/, grams: () => 30 },
  { re: /^(дрібк|щіпк)/, grams: () => 0 },
];
const PIECES = /^(шт|капсул|пакетик|кубик|скибк|упаков|банк|пляшк)/;

/** Вага з тексту «~150 г», «150 г», «0,5 кг» (примітка або кількість). */
function gramsInText(s) {
  const m = low(s).replace(',', '.').match(/(\d+(?:\.\d+)?)\s*(кг|г|гр|мл|л)(?![а-яіїєґ])/);
  if (!m) return undefined;
  const n = Number(m[1]);
  return m[2] === 'кг' || m[2] === 'л' ? n * 1000 : n;
}

/**
 * Скільки грамів продукту в рецепті: { grams, how } або { grams: null, problem }.
 * how: 'grams' (поле рецепта) | 'qty' | 'note' | 'piece' (штуки × gramsPerPiece товару) | 'measure' (ложки, жменя).
 * problem: 'piece' — штуки без ваги штуки в Коморі; 'qty' — кількість не зрозуміла. Ваги не вгадуємо.
 * product — рядок таблиці products або розібраний товар (gramsPerPiece, icon).
 */
export function ingredientGrams(ing, product) {
  const g = num(ing.grams);
  if (g > 0) return { grams: g, how: 'grams' };
  const qty = low(ing.qty);
  const direct = gramsInText(/^[~≈]?\s*[\d½¼¾⅓⅔]/.test(qty) ? qty : '');
  if (direct !== undefined) return { grams: direct, how: 'qty' };
  const fromNote = gramsInText(ing.note);
  if (fromNote !== undefined) return { grams: fromNote, how: 'note' };
  const a = parseQty(qty) ?? (/^[а-яіїєґ]/.test(qty) ? { n: 1, unit: qty } : null); // «жменя» = 1 жменя
  if (!a) return { grams: null, problem: 'qty' };
  const piece = num(product?.gramsPerPiece);
  // «1 чашка» кави = одна капсула, якщо в Коморі є вага штуки; інакше чашка — це 250 мл.
  if (/^чашк/.test(a.unit)) return { grams: a.n * (piece > 0 ? piece : 250), how: piece > 0 ? 'piece' : 'measure' };
  if (PIECES.test(a.unit || 'шт')) return piece > 0 ? { grams: a.n * piece, how: 'piece' } : { grams: null, problem: 'piece' };
  const m = MEASURES.find((x) => x.re.test(a.unit));
  return m ? { grams: a.n * m.grams(str(ing.name), product?.icon), how: 'measure' } : { grams: null, problem: 'qty' };
}

/* ---------- Порція ---------- */

const LOW_ROLES = new Set(['base', 'fat']);
/** Ролі, які зменшує мала порція: основа й жир. Білок і решта лишаються як у рецепті. */
export const isLowRole = (ing) => LOW_ROLES.has(str(ing.role));
/** Чи масштабується інгредієнт: має грами в рецепті й не «фіксовано». */
export const canScale = (ing) => num(ing.grams) > 0 && !no(ing.scalable);

/** Множник інгредієнта за порції p до правила неподільного: більше — усе масштабоване, менше — лише основа й жир. */
export function factorFor(ing, p) {
  if (!(p > 0) || p === 1 || !canScale(ing)) return 1;
  return p > 1 || isLowRole(ing) ? p : 1;
}

const isEgg = (ing, product) => (product?.icon ? product.icon === 'egg' : /^(яйц|яєц)/.test(low(product?.name || ing.name)));
/** Неподільне: яйця поштучно, бульйонні кубики, капсули, пакетики. */
const isWhole = (ing, product, unit) => /^(кубик|капсул|пакетик)/.test(low(unit)) || (/^(шт|яйц|яєц|$)/.test(low(unit)) && isEgg(ing, product));

/** Множник n штук × f: неподільне — до цілого (щонайменше одне), якщо в рецепті ціле число; решта — точно. */
export function actualFactor(ing, product, f, qty = ing.qty) {
  if (f === 1) return f;
  const a = parseQty(qty);
  if (!a || a.range || !(a.n > 0) || !Number.isInteger(a.n) || !isWhole(ing, product, a.unit)) return f;
  return Math.max(1, Math.round(a.n * f)) / a.n;
}

/**
 * Справжня кількість інгредієнта за порції p: { grams, factor, how } або { grams: null, factor, problem }.
 * grams не округлено; factor — на скільки помножено рецепт.
 */
export function scaledGrams(ing, p, product) {
  const factor = actualFactor(ing, product, factorFor(ing, p));
  const g = ingredientGrams(ing, product);
  return g.grams === null ? { ...g, factor } : { ...g, grams: g.grams * factor, factor };
}

/**
 * Потреба однієї страви: Map productId → грами, без округлення.
 * ingredients — рядки вкладки ingredients (або картка Печі) у масштабі рецепта, ×1; p — порція; products — Map id → товар.
 * Необов'язкове («за бажанням») типово не рахується; skip(x) → true — пропустити.
 */
export function dishUses(ingredients = [], p = 1, products = new Map(), { skip = (x) => yes(x.optional) } = {}) {
  const uses = new Map();
  for (const x of ingredients) {
    const id = str(x.productId);
    if (!id || id === 'none' || skip(x)) continue;
    const { grams } = scaledGrams(x, p, products.get(id));
    if (grams > 0) uses.set(id, (uses.get(id) || 0) + grams);
  }
  return uses;
}

/** Число для таблиці (used, need, qty, grams): шість знаків після коми, щоб не писати похибку двійкових дробів. */
export const storeNumber = (n) => String(Number(Number(n).toFixed(6)));

/* ---------- Лише для екрана ---------- */

const comma = (n) => String(n).replace('.', ',');
const isWeight = (unit) => /^(кг|г|гр|мл|л)(?![а-яіїєґ])/.test(low(unit));
const FORMS = [ // одна, дві, п'ять, півтори
  [/^банк/, ['банка', 'банки', 'банок', 'банки']], [/^скибк/, ['скибка', 'скибки', 'скибок', 'скибки']],
  [/^лист/, ['листок', 'листки', 'листків', 'листка']], [/^жмен/, ['жменя', 'жмені', 'жмень', 'жмені']],
  [/^порці/, ['порція', 'порції', 'порцій', 'порції']], [/^склянк/, ['склянка', 'склянки', 'склянок', 'склянки']],
];
function unitForm(unit, n) {
  const forms = FORMS.find(([re]) => re.test(low(unit)))?.[1];
  if (!forms || /\s/.test(unit)) return unit;
  if (!Number.isInteger(n)) return forms[3];
  const d = n % 10; const h = n % 100;
  if (d === 1 && h !== 11) return forms[0];
  return d >= 2 && d <= 4 && !(h >= 12 && h <= 14) ? forms[1] : forms[2];
}
/** «1,4 шт.»: до десятих, без кулінарних дробів. */
function showCount(a, factor) {
  const n = Math.round(a.n * factor * 10 + 1e-9) / 10;
  return `${a.prefix}${n > 0 ? comma(n) : '< 0,1'} ${unitForm(a.unit || 'шт.', n)}`;
}

/** Грами для екрана з точністю до 1: «84 г»; рідке (unit товару ml чи l або «мл» у рецепті) — «200 мл». */
export function showGrams(g, product, qty = '') {
  const liquid = ['ml', 'l'].includes(product?.unit) || /^(мл|л)(?![а-яіїєґ])/.test(low(parseQty(qty)?.unit));
  return `${g > 0 && g < 0.5 ? '< 1' : Math.round(g + 1e-9)} ${liquid ? 'мл' : 'г'}`;
}

/**
 * Кількість інгредієнта за порції p для екрана: «173 г», «200 мл», «84 г (1,4 шт.)», «3 шт.» (неподільне).
 * Грами — ті самі, що йдуть у списання й калорії (scaledGrams), лише до найближчого цілого.
 * Ваги, якої немає в рецепті, примітці чи товарі, не показуємо: «1 ч. л.», «дрібка» лишаються словами.
 * qty — інша кількість того самого інгредієнта (частина, що йде в один крок); типово — уся.
 */
export function showQty(ing, p = 1, product, qty = ing.qty) {
  const own = parseQty(ing.qty);
  const a = parseQty(qty);
  const x = scaledGrams(ing, p, product);
  const text = str(qty);
  if (a && a.n > 0 && !a.range && isWhole(ing, product, a.unit)) return showCount(a, actualFactor(ing, product, x.factor, qty));
  if (a && isWeight(a.unit)) {
    if (a.range && x.factor === 1) return text;
    return a.prefix + showGrams((/^(кг|л)(?![а-яіїєґ])/.test(low(a.unit)) ? a.n * 1000 : a.n) * x.factor, product, qty);
  }
  const same = text === str(ing.qty);
  // Частина кроку в тих самих одиницях, що й інгредієнт: її частка від усіх грамів.
  const part = same ? 1 : a && own && own.n > 0 && !a.range && !own.range && low(a.unit) === low(own.unit) ? a.n / own.n : null;
  const known = x.grams > 0 && x.how !== 'measure' && part !== null;
  const count = a && a.n > 0 && !a.range ? showCount(a, x.factor) : x.factor === 1 ? text : '';
  if (!known) return count || text;
  return `${showGrams(x.grams * part, product, qty)}${count ? ` (${count})` : ''}`;
}
