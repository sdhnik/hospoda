// Спільний облік запасів Комори й Печі: з журналу подій (events), журналу готувань (cooklog) і
// морозилки (freezer) виводить залишок, швидкість і партії кожного товару.
//
//   import { stockState, replay } from 'hospoda-core/stock';
//
// Окремий вхід пакета, не з index.js: тут немає ні мережі, ні бази, тож модуль працює і в застосунку,
// і в скриптах Node (автоменю), а Безмін його не тягне. Усі функції чисті: рядки таблиці на вході,
// дані на виході. Таблицю й чергу модуль не змінює.

const DAY = 86400000;
const toDays = (iso) => { const [y, m, d] = iso.split('-').map(Number); return Date.UTC(y, m - 1, d) / DAY; };
const daysBetween = (a, b) => toDays(b) - toDays(a);
const addDays = (iso, n) => new Date((toDays(iso) + n) * DAY).toISOString().slice(0, 10);
const num = (v) => { if (v === '' || v === null || v === undefined) return undefined; const n = Number(String(v).replace(',', '.')); return Number.isFinite(n) ? n : undefined; };
const yes = (v) => ['true', '1', 'так'].includes(String(v ?? '').trim().toLowerCase());
const EPS = 1e-9;

/** Місцева дата пристрою «YYYY-MM-DD». */
export const todayISO = (now = new Date()) =>
  `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
/** Мітка часу → місцева дата; не дата — перші 10 знаків, як є. */
export const localDate = (at) => { const d = new Date(at); return Number.isNaN(d.getTime()) ? String(at || '').slice(0, 10) : todayISO(d); };

/** Середини діапазонів відповіді «На скільки ще вистачить?», у днях. */
export const CHECK_DAYS = { none: 0, week: 4, twoWeeks: 10, more: 21 };

/** Навчання швидкості споживання. */
export const LEARN = {
  cyclesToKnow: 2,        // повних циклів до статусу «знаю»
  missRatio: 0.3,         // розбіжність з прогнозом, що вважається промахом
  missesToRelearn: 2,     // промахів поспіль до повернення в «вчиться»
  minDays: 3,             // коротші проміжки не змінюють норму
  weights: {              // частка нового спостереження
    learning: { cycle: 0.5, check: 0.3 },
    known: { cycle: 0.2, check: 0.1 },
  },
  clamp: [0.25, 4],       // спостережена швидкість обмежується r×0.25 … r×4
};

/** Журнал готувань: нижня межа швидкості, а з deductFrom — ще й списання із залишку. */
export const COOK = {
  windowDays: 28,  // вікно спостереження
  minDays: 14,     // коротше вікно (журнал ще новий) — не рахуємо
  deductFrom: '2026-12-11',
};

/**
 * Швидкопсувне: живе після покупки не довше за стільки днів. Межа прийшла з генератора меню: таке купується рівно
 * на тиждень плану, а довговічне — за нестачею. Без packs за нею ж вирішується, чи псується залишок (як до 1.14);
 * з packs: true діє будь-який заданий shelfLifeDays.
 */
export const PERISHABLE_DAYS = 10;
/** Розморожене живе стільки днів. */
export const DEFROST_DAYS = 2;
/** Партія, що не псується (дата для порівняння рядками). */
export const NEVER = '9999-12-31';

/* ---------- Товар ---------- */

/** Рядок таблиці products (або вже розібраний товар) → поля, потрібні для залишку. */
export function parseProduct(r) {
  return {
    id: String(r.id), name: String(r.name ?? ''), packType: r.packType || 'package',
    packSize: num(r.packSize) ?? 1, daysPerPack: num(r.daysPerPack), perWeek: num(r.perWeek),
    archived: yes(r.archived), pantry: yes(r.pantry),
    unit: String(r.unit || 'pcs'), gramsPerPiece: num(r.gramsPerPiece), storage: String(r.storage || 'cupboard'),
    shelfLifeDays: num(r.shelfLifeDays), openDays: num(r.openDays), fat100: num(r.fat100), icon: String(r.icon ?? ''),
    // «купую й одразу з'їдаю» (дні тижня): залишку немає
    eatNow: String(r.buyDays ?? '').split(/[,\s]+/).map(Number).some((d) => d >= 1 && d <= 7),
    outsideRecipes: yes(r.outsideRecipes),
  };
}

const UNIT_PER_GRAM = { g: 1, kg: 0.001, ml: 1, l: 0.001 };
const OLIVE_OIL = /оливкова олія|олія оливкова|\bolive oil\b/i;
/**
 * Мілілітрів товару в одному грамі рецепта. Оливкову олію відміряють вагами, а в Коморі й на етикетці вона в мілілітрах:
 * 10 г — це не 10 мл. Густина — з тієї ж етикетки: олія — це самий жир, тож 91 г жиру на 100 мл = 0,91 г/мл.
 * Жир близько 100 означає, що етикетка на 100 г; тоді, як і для решти рідин та інших олій, густини не знаємо й не вигадуємо: 1.
 * (Молоко в рецептах записано мілілітрами, тож для нього 1 — точне значення.)
 */
export function mlPerGram(p) {
  const fat = num(p?.fat100);
  const liquid = p?.unit === 'ml' || p?.unit === 'l';
  return liquid && fat >= 88 && fat <= 95 && (OLIVE_OIL.test(String(p.name ?? '')) || p.icon === 'olive_oil') ? 100 / fat : 1;
}
/** Одиниць товару в одному грамі; поштучне без ваги штуки — undefined. */
export const perGram = (p) => (p.unit === 'pcs' ? (p.gramsPerPiece > 0 ? 1 / p.gramsPerPiece : undefined) : UNIT_PER_GRAM[p.unit] * mlPerGram(p));

/** Початкова швидкість споживання, одиниць на день. */
export function initialRate(p) {
  if (p.packType === 'piece') return (p.perWeek || 7) / 7;
  return p.packSize / (p.daysPerPack || 7);
}

/** Значення події bought: «2» (дві звичайні упаковки) або «2@700» (дві упаковки по 700). */
export function parseBought(value, product) {
  const [n, size] = String(value ?? '1').split('@');
  return { packs: Number(n) || 1, size: Number(size) || product.packSize };
}

/** Відповідь перевірки, що відповідає прогнозу днів запасу. */
export function bucketOf(days) {
  if (days <= 0.5) return 'none';
  if (days < 7) return 'week';
  if (days < 14) return 'twoWeeks';
  return 'more';
}

/**
 * Як списувати готування: 'recipe' — товар лише для страв, 'mixed' — і поза стравами,
 * null — не списуємо (товару немає в стравах або грами не перевести в його одиниці).
 * inRecipes — Set або масив id товарів активних страв.
 */
export function deductMode(p, inRecipes) {
  if (!p || !inRecipes || !perGram(p)) return null;
  if (!(inRecipes instanceof Set ? inRecipes.has(p.id) : inRecipes.includes(p.id))) return null;
  return p.outsideRecipes ? 'mixed' : 'recipe';
}

/** Id товарів Комори в активних стравах Печі (з рядків recipes й ingredients). */
export function inRecipesOf(recipes = [], ingredients = []) {
  const off = new Set(recipes.filter((r) => r.id && String(r.active ?? '') !== '' && !yes(r.active)).map((r) => String(r.id)));
  const out = new Set();
  for (const x of ingredients) {
    const pid = String(x.productId ?? '').trim();
    if (pid && pid !== 'none' && !off.has(String(x.recipeId))) out.add(pid);
  }
  return out;
}

/* ---------- Події ---------- */

/**
 * Події товару без скасованих, у хронологічному порядку. Порядок одного дня — за часом запису
 * (seq, потім createdAt), а не за місцем рядка в таблиці: рядки стоять у порядку відправки з пристроїв (FAM-061).
 * Події без seq — раніше за інші, між собою в порядку, як передано.
 * productId — вибрати події одного товару; без нього events уже мають бути одного товару.
 * until — дата, на яку рахується стан: пізніших подій ще не було. Скасування діє завжди, коли б його не записали:
 * воно виправляє помилковий запис, тож скасованої покупки не було й на раніші дати.
 */
export function activeEvents(events, productId, until) {
  const own = events.filter((e) => (productId === undefined || e.productId === productId)
    && (until === undefined || e.type === 'undone' || e.date <= until));
  const undone = new Set(own.filter((e) => e.type === 'undone').map((e) => e.value));
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return own
    .map((e, i) => ({ e, i, seq: num(e.seq) ?? 0, at: String(e.createdAt ?? '') }))
    .filter(({ e }) => e.type !== 'undone' && !undone.has(e.id))
    .sort((a, b) => cmp(a.e.date, b.e.date) || a.seq - b.seq || cmp(a.at, b.at) || a.i - b.i)
    .map(({ e }) => e);
}

/**
 * «Немає вдома» з журналу готувань → подія «закінчилось» того дня, з тим самим id, що створює Комора
 * (cook-<запис>-<товар>). Поки Комора її не записала, вона остання в своєму дні — як і стане в Коморі.
 */
export function missingEvents(cooklog = [], events = []) {
  const have = new Set(events.map((e) => String(e?.id ?? '')));
  const out = [];
  for (const r of cooklog || []) {
    if (!r?.id) continue;
    const { date, missing } = parseCooklog(r);
    for (const pid of missing) {
      const id = `cook-${r.id}-${pid}`;
      if (have.has(id)) continue;
      have.add(id);
      out.push({ id, productId: pid, date, type: 'ranOut', value: null, seq: Number.MAX_SAFE_INTEGER });
    }
  }
  return out;
}

/* ---------- Журнал готувань ---------- */

/** Рядок cooklog → запис. used: «productId=грами; …», missing: «productId,productId». Розібраний запис — як є. */
export function parseCooklog(r) {
  if (Array.isArray(r.used)) return r;
  return {
    id: String(r.id), date: localDate(r.at), recipeId: String(r.recipeId || ''),
    missing: String(r.missing || '').split(',').map((x) => x.trim()).filter(Boolean),
    used: String(r.used || '').split(';').map((x) => x.trim()).filter(Boolean).map((x) => {
      const i = x.indexOf('=');
      return { productId: x.slice(0, i).trim(), grams: num(x.slice(i + 1)) || 0 };
    }).filter((x) => x.productId && x.grams > 0),
  };
}

/**
 * Скільки товару йде на готування, в одиницях Комори: { start, byProduct: Map id → [{ date, amount, recipeId }] }.
 * start — дата першого запису журналу. Запис з тим самим id рахується один раз; запису немає (готування
 * скасували) — немає й списання: стан щоразу рахується з журналу заново.
 * planned — ще не приготовані страви плану [{ date, recipeId, uses: Map id → грами }].
 * freezer — заморожене в Печі: у replay переходить зі свіжого залишку в морозилку (рядки thrown не рахуються).
 */
export function cookUsage(log = [], products = [], freezer = [], planned = []) {
  const unit = new Map(products.map((p) => [p.id, perGram(p)]));
  const byProduct = new Map();
  const seen = new Set();
  let start = null;
  const add = (pid, grams, item) => {
    const k = unit.get(pid);
    if (!k || !(grams > 0)) return false;
    if (!byProduct.has(pid)) byProduct.set(pid, []);
    byProduct.get(pid).push({ ...item, amount: grams * k });
    return true;
  };
  for (const r of log || []) {
    // рядок таблиці без id — порожній; уже розібраний запис (used — масив) id може не мати
    if (!r?.id && !Array.isArray(r?.used)) continue;
    if (r.id && seen.has(String(r.id))) continue;
    if (r.id) seen.add(String(r.id));
    const e = parseCooklog(r);
    if (!start || e.date < start) start = e.date;
    for (const u of e.used) add(u.productId, u.grams, { date: e.date, recipeId: e.recipeId });
  }
  for (const pl of planned || []) for (const [pid, g] of pl.uses) add(pid, g, { date: pl.date, recipeId: pl.recipeId });
  for (const f of freezer || []) {
    if (!f?.productId || String(f.status || 'frozen') !== 'frozen') continue;
    const date = String(f.date || '').slice(0, 10);
    if (date && add(String(f.productId), num(f.grams), { date, freeze: true }) && !start) start = date;
  }
  return { start, byProduct };
}

/* ---------- Залишок ---------- */

/**
 * Проходить журнал і повертає стан товару на дату today; пізніші події не враховуються. stock = null — невідомо.
 * cook — { start, items } для цього товару (див. cookUsage).
 * mode — списання готування з COOK.deductFrom (див. deductMode):
 *   null     — залишок тане за швидкістю, готування лише піднімає швидкість;
 *   'recipe' — залишок = куплене − приготоване, з часом не тане;
 *   'mixed'  — готування списується, а з часом тане лише частина поза стравами.
 * Зі списанням швидкопсувне (термін ≤ 10 днів, не морозилка) після терміну від покупки вважається зіпсованим.
 *
 * packs: true — діє кожен заданий shelfLifeDays, хоч який довгий і де б товар не лежав, а для товарів з openDays
 * (термін після відкриття) ведеться облік упаковок; без нього — як до 1.14. Терміну не задано — товар не псується.
 * Кожна куплена упаковка — окрема партія. Страва бере спершу відкриту, потім кількість, про яку невідомо, чи її
 * відкрито (loose), і лише тоді закриту, що зіпсується раніше.
 * Дату відкриття дає лише журнал Печі: день, коли страва взяла частину упаковки. Повторне готування її не змінює.
 *   opened, exact: true  — відкрито саме того дня;
 *   opened, exact: false — відкрито не пізніше цього дня: упаковку вже почали поза стравами або страва взяла з
 *                          невідомого залишку, не більшого за одну упаковку. Це межа для прогнозу, а не доказ псування;
 *   touched              — почата поза стравами, дата невідома: терміну після відкриття немає;
 *   loose                — кількість з перевірки чи до початку списання: скільки в ній упаковок, невідомо;
 *   loose, unsure        — страва брала з залишку, більшого за одну упаковку: щось відкрито, але невідомо, скільки
 *                          й котра, тож дати немає — слід уточнити наявність.
 * Відкрита упаковка живе до opened + openDays − 1, але не довше за термін закритої.
 */
export function replay(product, events, today, cook = null, mode = null, { packs = false } = {}) {
  const evs = activeEvents(events, product.id, today);
  let r = initialRate(product);
  let S = null;        // залишок, одиниць
  let t = null;        // дата, на яку відомий S
  let anchor = null;   // остання точка з відомим S: { S, date }
  let cycle = null;    // початок циклу: { S, date } після покупки
  let status = 'learning';
  let cycles = 0;
  let misses = 0;
  let lastType = null;
  let lastCheck = null;
  let zeroDate = null; // зі списанням: день, коли залишок став нулем через готування чи псування
  const history = [];

  const from = mode ? COOK.deductFrom : null;
  const shelf = mode && product.shelfLifeDays > 0 && (packs || (product.storage !== 'freezer' && product.shelfLifeDays <= PERISHABLE_DAYS))
    ? product.shelfLifeDays : null;
  // Термін після відкриття: лише для фасованого (штучне й на вагу упаковки не має).
  const open = packs && mode && product.openDays > 0 && product.packSize > 0 && product.storage !== 'freezer'
    && !['piece', 'weight'].includes(product.packType) ? product.openDays : null;
  const cookItems = mode && cook?.items ? cook.items.filter((x) => x.date >= from && x.date <= today) : [];
  // Похибка записаних дробів (166,666667 × 3 > 500): слід, менший за 0,01 г, не відкриває нової упаковки й не є залишком.
  const trace = open ? 0.01 * (perGram(product) ?? 1) : EPS;
  // Скільки на день іде в страви (для 'mixed'): за останні до 4 тижнів, щонайменше 14 днів у знаменнику.
  let cookPerDay = 0;
  if (mode === 'mixed' && cook?.items?.length) {
    const since = addDays(today, -COOK.windowDays);
    const items = cook.items.filter((x) => !x.freeze && x.date > since && x.date <= today);
    const first = items.reduce((m, x) => (m && m < x.date ? m : x.date), null);
    if (first) cookPerDay = items.reduce((a, x) => a + x.amount, 0) / Math.max(COOK.minDays, daysBetween(first, today) + 1);
  }

  // Партії (лише зі списанням): [{ u, exp }] — exp — останній придатний день (для відкритої — уже з openDays).
  // З обліком упаковок ще size, bought, sealedExp (термін закритої), opened, exact, touched, loose.
  let lots = [];
  const sum = () => lots.reduce((a, l) => a + l.u, 0);
  const freshSum = () => lots.reduce((a, l) => a + (l.frozen ? 0 : l.u), 0);
  const setLots = (v, exp = NEVER) => { lots = v > EPS ? [open ? { u: v, exp, sealedExp: exp, loose: true } : { u: v, exp }] : []; };
  const addPacks = (n, size, date) => {
    const exp = shelf ? addDays(date, shelf) : NEVER;
    if (!open) { lots.push({ u: n * size, exp, ...(packs && { bought: date }) }); return; }
    for (let left = n; left > EPS; left -= 1) lots.push({ u: Math.min(1, left) * size, exp, sealedExp: exp, size, bought: date });
  };
  // Черга в обліку упаковок: почате, потім невідоме (з перевірки: може бути вже відкрите), потім закрите.
  const begun = (l) => (l.opened || l.touched ? 0 : l.loose ? 1 : 2);
  const byExp = (a, b) => (a.exp === b.exp ? 0 : a.exp < b.exp ? -1 : 1);
  // Береться спершу відкрите, потім те, що зіпсується раніше; заморожене — останнім.
  // Взяте з морозилки (лише готування) розморожується: решта живе DEFROST_DAYS.
  // У день покупки страва бере спершу те, що вже було вдома (разом із розмороженим), і лише тоді щойно куплене.
  // why: 'cook' | 'freeze' — страва чи заморожування дня date; 'out' — поза стравами; 'check' — перевірка залишку.
  const take = (v, why, date = null) => {
    const fromShop = (l) => (packs && why === 'cook' && l.bought === date ? 1 : 0);
    lots.sort((a, b) => fromShop(a) - fromShop(b) || (a.frozen ? 1 : 0) - (b.frozen ? 1 : 0) || (open ? begun(a) - begun(b) : 0) || byExp(a, b));
    // Невідомий залишок уміщується в одну упаковку — отже, саме її страва й відкрила (щонайпізніше сьогодні).
    const onePack = open && lots.reduce((a, l) => a + (l.loose && !l.frozen ? l.u : 0), 0) <= product.packSize + trace;
    for (const l of lots) {
      if (v <= trace) break;
      if (l.frozen && why !== 'cook' && why !== 'check') continue;
      const k = Math.min(l.u, v); l.u -= k; v -= k;
      if (l.frozen) {
        if (why === 'cook') { l.frozen = false; l.thawed = true; l.exp = addDays(date, DEFROST_DAYS - 1); delete l.since; if (open) { l.opened = date; l.exact = true; } }
      } else if (open && l.u > trace && !l.opened && !l.loose) {
        if (why === 'out') l.touched = true;
        else if (why === 'check') { l.loose = true; delete l.touched; }
        else {
          l.opened = date; l.exact = !l.touched; delete l.touched;
          const until = addDays(date, open - 1);
          if (until < l.exp) l.exp = until;
        }
      } else if (open && why === 'cook' && l.loose && l.u > trace) {
        if (!onePack) l.unsure = true;
        else {
          l.opened = date; l.exact = false; delete l.loose; delete l.unsure;
          const until = addDays(date, open - 1);
          if (until < l.exp) l.exp = until;
        }
      }
    }
    lots = lots.filter((l) => l.u > trace);
  };
  const spoil = (to) => {
    const gone = lots.filter((l) => !l.frozen && l.exp < to);
    if (!gone.length) return;
    lots = lots.filter((l) => l.frozen || l.exp >= to);
    S = sum();
    const note = (list, extra) => {
      const date = addDays(list[list.length - 1].exp, 1);
      history.push({ id: `spoiled-${date}${extra ? `-${history.length}` : ''}`, productId: product.id, date, type: 'spoiled', value: list.reduce((a, l) => a + l.u, 0), synthetic: true, ...extra });
      return date;
    };
    let date;
    if (open) for (const l of gone.sort(byExp)) date = note([l], l.opened ? { opened: l.opened, exact: l.exact } : {});
    else date = note(gone);
    if (S <= EPS) zeroDate = date;
  };

  const decayLegacy = (a, b) => { if (S !== null && b > a) S = Math.max(0, S - r * daysBetween(a, b)); };
  const maxExp = () => { const f = lots.filter((l) => !l.frozen); return f.length ? f.map((l) => l.sealedExp ?? l.exp).sort().pop() : NEVER; };
  const decay = (to) => {
    if (S !== null && t !== null && to > t) {
      let at = t;
      if (!mode || at < from) {
        // До дати списання (або без списання) — тане за швидкістю.
        const mid = !mode || to < from ? to : from;
        decayLegacy(at, mid);
        if (mode) setLots(S, maxExp());
        at = mid;
      }
      if (mode && to > at) {
        if (mode === 'mixed') {
          const rOut = Math.max(0, r - cookPerDay);
          if (rOut > 0) { take(rOut * daysBetween(at, to), 'out'); S = sum(); }
        }
        spoil(to);
        S = sum();
        if (S <= EPS && zeroDate === null) zeroDate = to;
      }
    }
    if (t === null || to > t) t = to;
  };
  // Перевірка чи «закінчилось»: стільки є насправді.
  const reset = (v) => {
    S = v;
    if (!mode) return;
    if (!open || v <= EPS) setLots(v, v > EPS ? maxExp() : NEVER);
    else {
      // Перевірка уточнює кількість, але не скасовує відомого відкриття упаковки.
      const d = v - sum();
      if (d < 0) take(-d, 'check');
      else if (d > EPS) { const exp = maxExp(); lots.push({ u: d, exp, sealedExp: exp, loose: true }); }
    }
    if (v > EPS) zeroDate = null;
  };
  const clampObs = (obs) => Math.min(r * LEARN.clamp[1], Math.max(r * LEARN.clamp[0], obs));
  const learn = (obs, kind) => {
    const w = LEARN.weights[status][kind];
    r = (1 - w) * r + w * clampObs(obs);
  };
  const registerMiss = (miss) => {
    misses = miss ? misses + 1 : 0;
    if (status === 'known' && misses >= LEARN.missesToRelearn) {
      status = 'learning';
      cycles = 0;
      misses = 0;
    }
  };

  // Події й готування разом: у той самий день спершу події (покупка вранці), потім страви.
  const timeline = evs.map((e) => ({ e })).concat(cookItems.map((c) => ({ c })))
    .map((x, i) => ({ ...x, i, date: x.e ? x.e.date : x.c.date, k: x.e ? 0 : 1 }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.k - b.k || a.i - b.i));

  for (const { e, c } of timeline) {
    if (c && c.freeze) {
      // Заморожено в Печі: зі свіжого залишку в морозилку, там не псується.
      decay(c.date);
      const u = S === null ? 0 : Math.min(c.amount, freshSum());
      if (u <= EPS) continue;
      take(u, 'freeze', c.date);
      lots.push({ u, exp: NEVER, frozen: true, since: c.date });
      S = sum();
      history.push({ id: `frozen-${c.date}-${history.length}`, productId: product.id, date: c.date, type: 'frozen', value: u, synthetic: true });
      continue;
    }
    if (c) {
      decay(c.date);
      if (S === null) continue; // невідомий залишок готування не уточнює
      if (S > EPS) { take(c.amount, 'cook', c.date); S = sum(); if (S <= EPS) zeroDate = c.date; }
      history.push({ id: `cooked-${c.date}-${c.recipeId ?? ''}-${history.length}`, productId: product.id, date: c.date, type: 'cooked', value: c.amount, recipeId: c.recipeId, synthetic: true });
      continue;
    }
    lastType = e.type;
    if (e.type === 'added') {
      // новий товар або повернений з архіву: залишок невідомий, навчання з нуля (норма лишається)
      S = null; t = e.date; anchor = null; cycle = null; lots = []; zeroDate = null;
      status = 'learning'; cycles = 0; misses = 0;
    } else if (e.type === 'bought') {
      decay(e.date);
      const b = parseBought(e.value, product);
      if (mode) { if (S === null) lots = []; addPacks(b.packs, b.size, e.date); S = sum(); zeroDate = null; } else S = (S ?? 0) + b.packs * b.size;
      cycle = { S, date: e.date };
      anchor = { S, date: e.date };
    } else if (e.type === 'ranOut' || (e.type === 'checked' && e.value === 'none')) {
      decay(e.date);
      if (e.type === 'checked') lastCheck = e.date;
      if (cycle) {
        const days = daysBetween(cycle.date, e.date);
        if (days >= LEARN.minDays) {
          const predicted = cycle.S / r;
          registerMiss(Math.abs(days - predicted) / predicted > LEARN.missRatio);
          learn(cycle.S / days, 'cycle');
          cycles += 1;
          if (status === 'learning' && cycles >= LEARN.cyclesToKnow) status = 'known';
        }
        cycle = null;
      }
      reset(0);
      if (mode) zeroDate = e.date;
      anchor = { S: 0, date: e.date };
    } else if (e.type === 'checked') {
      lastCheck = e.date;
      if (e.value === 'unknown') continue;
      decay(e.date);
      const observed = r * CHECK_DAYS[e.value];
      if (S !== null) registerMiss(bucketOf(S / r) !== e.value);
      if (anchor && daysBetween(anchor.date, e.date) >= LEARN.minDays && anchor.S > observed) {
        learn((anchor.S - observed) / daysBetween(anchor.date, e.date), 'check');
      }
      // Перевірка каже, скільки є; термін — від найновішої партії.
      reset(r * CHECK_DAYS[e.value]);
      anchor = { S, date: e.date };
    }
    history.push(e);
  }

  if (t !== null) decay(today);

  // Готування як нижня межа швидкості: за останні до 4 тижнів на страви пішло більше, ніж передбачає норма.
  let cookRate = null;
  if (cook?.start && cook.items?.length) {
    const since = cook.start > addDays(today, -COOK.windowDays) ? cook.start : addDays(today, -COOK.windowDays);
    const days = daysBetween(since, today);
    if (days >= COOK.minDays) {
      const total = cook.items.filter((x) => !x.freeze && x.date >= since && x.date <= today).reduce((a, x) => a + x.amount, 0);
      cookRate = total / days;
      if (cookRate > r) learn(cookRate, 'check');
    }
  }

  // Коли залишок досяг нуля сам собою (без події «закінчилось»)
  let zeroAt = null;
  if (mode) { if (S !== null && S <= EPS) { S = 0; zeroAt = zeroDate; } }
  else if (S === 0 && anchor && anchor.S > 0) zeroAt = addDays(anchor.date, Math.ceil(anchor.S / r));

  return {
    rate: r, stock: S, status, cycles, misses, lastType, lastCheck, zeroAt, history, cookRate,
    lots: mode ? lots.map((l) => ({ ...l })) : null,
    frozen: mode ? lots.filter((l) => l.frozen).map((l) => ({ u: l.u, since: l.since })) : [],
    ...(packs ? { packs: open && S !== null ? packsOf(lots) : null } : {}),
  };
}

/**
 * Упаковки з партій: opened — [{ u, since, until, exact }] від тієї, що зіпсується раніше;
 * sealed — [{ u, size, bought, until }] (until: null — терміну не задано); unknown — одиниць, про які невідомо,
 * чи їх відкрито; unsure — з них ті, звідки вже готували, хоча упаковок там кілька (просити уточнити наявність);
 * у морозилці — окремо, в frozen.
 */
function packsOf(lots) {
  const until = (d) => (d === NEVER ? null : d);
  const fresh = lots.filter((l) => !l.frozen).sort((a, b) => (a.exp < b.exp ? -1 : a.exp > b.exp ? 1 : 0));
  return {
    opened: fresh.filter((l) => l.opened).map((l) => ({ u: l.u, since: l.opened, until: until(l.exp), exact: l.exact })),
    sealed: fresh.filter((l) => !l.opened && !l.touched && !l.loose).map((l) => ({ u: l.u, size: l.size, bought: l.bought, until: until(l.exp) })),
    unknown: fresh.filter((l) => l.touched || l.loose).reduce((a, l) => a + l.u, 0),
    unsure: fresh.filter((l) => l.unsure).reduce((a, l) => a + l.u, 0),
  };
}

/**
 * Залишки всіх товарів на дату (пізніші події не враховуються; товару без подій у відповіді немає): Map id → { stock, rate, mode, exact, frozen, frozenSince, lots, perGram, packs? }.
 * opts: cooklog, freezer — рядки Печі; inRecipes — Set id товарів у стравах; planned — страви плану від сьогодні
 * до дати, ще не приготовані (залишок на день закупів уже без них); packs — терміни й облік упаковок (див. replay).
 * exact — залишок зі списанням і з покупкою чи перевіркою після COOK.deductFrom, а не оцінка за швидкістю.
 */
export function stockState(productRows = [], events = [], date = todayISO(), opts = {}) {
  const { cooklog = [], freezer = [], planned = [], inRecipes = null, packs = false } = opts;
  const products = productRows.map(parseProduct);
  const byProduct = new Map();
  for (const e of events.concat(missingEvents(cooklog, events))) {
    // події після дати розрахунку ще не сталися; скасування — виправлення, діє завжди (див. activeEvents)
    if (!e?.productId || (e.date > date && e.type !== 'undone')) continue;
    const pid = String(e.productId);
    if (!byProduct.has(pid)) byProduct.set(pid, []);
    byProduct.get(pid).push({ ...e, productId: pid, value: e.value === '' ? null : e.value });
  }
  const usage = cookUsage(cooklog, products, freezer, planned);
  const out = new Map();
  for (const p of products) {
    if (p.archived) continue;
    // «Купую й одразу з'їдаю»: залишку немає, купується в день страви — вважаємо, що є.
    if (p.eatNow) { out.set(p.id, { stock: null, rate: 0, mode: null, eatNow: true, frozen: 0, lots: null, perGram: perGram(p) }); continue; }
    if (!byProduct.get(p.id)?.some((e) => e.type !== 'undone')) continue;
    const mode = deductMode(p, inRecipes);
    const cook = usage.byProduct.has(p.id) ? { start: usage.start, items: usage.byProduct.get(p.id) } : null;
    const s = replay(p, byProduct.get(p.id), date, cook, mode, { packs });
    const anchor = s.history.filter((e) => !e.synthetic && ['bought', 'checked', 'ranOut'].includes(e.type)).map((e) => e.date).pop() || null;
    out.set(p.id, {
      stock: s.stock, rate: s.rate, mode, exact: !!mode && !!anchor && anchor >= COOK.deductFrom,
      frozen: s.frozen.reduce((a, l) => a + l.u, 0), frozenSince: s.frozen.map((l) => l.since).sort()[0] || null,
      lots: s.lots, perGram: perGram(p), ...(packs ? { packs: s.packs } : {}),
    });
  }
  return out;
}
