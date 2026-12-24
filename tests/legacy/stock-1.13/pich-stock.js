// Чого вдома може не бути — за журналом Комори.
// replay — скорочена копія src/core/model.js з репозиторію komora (лише залишок і швидкість).
// Міняєте модель у Коморі — оновіть і тут.

const DAY = 86400000;
const toDays = (iso) => { const [y, m, d] = iso.split('-').map(Number); return Date.UTC(y, m - 1, d) / DAY; };
const daysBetween = (a, b) => toDays(b) - toDays(a);
export const todayISO = (now = new Date()) =>
  `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

const CHECK_DAYS = { none: 0, week: 4, twoWeeks: 10, more: 21 };
const LEARN = {
  cyclesToKnow: 2, missRatio: 0.3, missesToRelearn: 2, minDays: 3,
  weights: { learning: { cycle: 0.5, check: 0.3 }, known: { cycle: 0.2, check: 0.1 } },
  clamp: [0.25, 4],
};

const num = (v) => { const n = Number(String(v ?? '').replace(',', '.')); return v === '' || v === null || v === undefined || !Number.isFinite(n) ? undefined : n; };

/** Рядок таблиці products → товар Комори (лише поля, потрібні для залишку). */
export function parseProduct(r) {
  return {
    id: String(r.id), name: String(r.name ?? ''), packType: r.packType || 'package',
    packSize: num(r.packSize) ?? 1, daysPerPack: num(r.daysPerPack), perWeek: num(r.perWeek),
    archived: String(r.archived).toLowerCase() === 'true', pantry: String(r.pantry).toLowerCase() === 'true',
    unit: String(r.unit || 'pcs'), gramsPerPiece: num(r.gramsPerPiece), storage: String(r.storage || 'cupboard'),
    shelfLifeDays: num(r.shelfLifeDays),
    // «купую й одразу з'їдаю» (Комора, дні тижня): залишку немає, як у Коморі (ревю 10 грудня)
    eatNow: String(r.buyDays ?? '').split(/[,\s]+/).map(Number).some((d) => d >= 1 && d <= 7),
    outsideRecipes: ['true', '1', 'так'].includes(String(r.outsideRecipes ?? '').toLowerCase()),
  };
}

function initialRate(p) {
  if (p.packType === 'piece') return (p.perWeek || 7) / 7;
  return p.packSize / (p.daysPerPack || 7);
}

function parseBought(value, product) {
  const [n, size] = String(value ?? '1').split('@');
  return { packs: Number(n) || 1, size: Number(size) || product.packSize };
}

function bucketOf(days) {
  if (days <= 0.5) return 'none';
  if (days < 7) return 'week';
  if (days < 14) return 'twoWeeks';
  return 'more';
}

function activeEvents(own) {
  const undone = new Set(own.filter((e) => e.type === 'undone').map((e) => e.value));
  return own
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => e.type !== 'undone' && !undone.has(e.id))
    .sort((a, b) => (a.e.date < b.e.date ? -1 : a.e.date > b.e.date ? 1 : a.i - b.i))
    .map(({ e }) => e);
}

/** Списання приготованого (як COOK у Коморі): з цього дня страви Печі зменшують залишок. */
export const COOK = { windowDays: 28, minDays: 14, deductFrom: '2026-12-11' };
const PERISHABLE_DAYS = 10;
const DEFROST_DAYS = 2;
export const NEVER = '9999-12-31';
const addDays = (iso, n) => new Date((toDays(iso) + n) * DAY).toISOString().slice(0, 10);

/**
 * Залишок (одиниць) і швидкість на дату today; stock = null — невідомо. Копія replay з Комори (src/core/model.js):
 * cook — { start, items: [{ date, amount, recipeId }] }, mode — null / 'recipe' / 'mixed' (див. deductMode).
 */
export function replay(product, events, today, cook = null, mode = null) {
  const evs = activeEvents(events);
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
  const shelf = mode && product.storage !== 'freezer' && product.shelfLifeDays > 0 && product.shelfLifeDays <= PERISHABLE_DAYS ? product.shelfLifeDays : null;
  const cookItems = mode && cook?.items ? cook.items.filter((x) => x.date >= from && x.date <= today) : [];
  // Скільки на день іде в страви (для 'mixed'): за останні до 4 тижнів, щонайменше 14 днів у знаменнику.
  let cookPerDay = 0;
  if (mode === 'mixed' && cook?.items?.length) {
    const since = addDays(today, -COOK.windowDays);
    const items = cook.items.filter((x) => !x.freeze && x.date > since && x.date <= today);
    const first = items.reduce((m, x) => (m && m < x.date ? m : x.date), null);
    if (first) cookPerDay = items.reduce((a, x) => a + x.amount, 0) / Math.max(COOK.minDays, daysBetween(first, today) + 1);
  }
  // Партії (лише зі списанням): [{ u, exp }] — від старих до нових; exp — останній придатний день.
  let lots = [];
  const sum = () => lots.reduce((a, l) => a + l.u, 0);
  const setLots = (v, exp = NEVER) => { lots = v > 1e-9 ? [{ u: v, exp }] : []; };
  // Береться спершу те, що зіпсується раніше; заморожене (exp = NEVER) — останнім.
  // Взяте з морозилки (frozenToo, лише готування) розморожується: решта живе DEFROST_DAYS.
  const take = (v, date = null, frozenToo = false) => {
    lots.sort((a, b) => (a.frozen ? 1 : 0) - (b.frozen ? 1 : 0) || (a.exp === b.exp ? 0 : a.exp < b.exp ? -1 : 1));
    for (const l of lots) {
      if (v <= 1e-9) break;
      if (l.frozen && !frozenToo) continue;
      const k = Math.min(l.u, v); l.u -= k; v -= k;
      if (l.frozen && date) { l.frozen = false; l.exp = addDays(date, DEFROST_DAYS - 1); delete l.since; }
    }
    lots = lots.filter((l) => l.u > 1e-9);
  };
  const freshSum = () => lots.reduce((a, l) => a + (l.frozen ? 0 : l.u), 0);
  const spoil = (to) => {
    if (!lots.length) return;
    const gone = lots.filter((l) => !l.frozen && l.exp < to);
    if (!gone.length) return;
    const u = gone.reduce((a, l) => a + l.u, 0);
    lots = lots.filter((l) => l.frozen || l.exp >= to);
    S = sum();
    const date = addDays(gone[gone.length - 1].exp, 1);
    history.push({ id: `spoiled-${date}`, productId: product.id, date, type: 'spoiled', value: u, synthetic: true });
    if (S <= 1e-9) zeroDate = date;
  };

  const decayLegacy = (a, b) => { if (S !== null && b > a) S = Math.max(0, S - r * daysBetween(a, b)); };
  const maxExp = () => { const f = lots.filter((l) => !l.frozen); return f.length ? f.map((l) => l.exp).sort().pop() : NEVER; };
  const decay = (to) => {
    if (S !== null && t !== null && to > t) {
      let at = t;
      if (!mode || at < from) {
        // До дати списання (або без списання) — як раніше: тане за швидкістю.
        const mid = !mode || to < from ? to : from;
        decayLegacy(at, mid);
        if (mode) setLots(S, maxExp());
        at = mid;
      }
      if (mode && to > at) {
        if (mode === 'mixed') {
          const rOut = Math.max(0, r - cookPerDay);
          if (rOut > 0) { take(rOut * daysBetween(at, to)); S = sum(); }
        }
        spoil(to);
        S = sum();
        if (S <= 1e-9 && zeroDate === null) zeroDate = to;
      }
    }
    if (t === null || to > t) t = to;
  };
  // Зміни S, що вже враховують партії: після покупки, перевірки, «закінчилось».
  const reset = (v, exp = NEVER) => { S = v; if (mode) { setLots(v, exp); zeroDate = v > 1e-9 ? null : zeroDate; } };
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
      if (u <= 1e-9) continue;
      take(u);
      lots.push({ u, exp: NEVER, frozen: true, since: c.date });
      S = sum();
      history.push({ id: `frozen-${c.date}-${history.length}`, productId: product.id, date: c.date, type: 'frozen', value: u, synthetic: true });
      continue;
    }
    if (c) {
      decay(c.date);
      if (S === null) continue; // невідомий залишок готування не уточнює
      if (S > 1e-9) { take(c.amount, c.date, true); S = sum(); if (S <= 1e-9) zeroDate = c.date; }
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
      const exp = shelf ? addDays(e.date, shelf) : NEVER;
      if (mode) { if (S === null) lots = []; lots.push({ u: b.packs * b.size, exp }); S = sum(); zeroDate = null; } else S = (S ?? 0) + b.packs * b.size;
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
      reset(r * CHECK_DAYS[e.value], maxExp());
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
  if (mode) { if (S === 0 || (S !== null && S <= 1e-9)) { S = 0; zeroAt = zeroDate; } }
  else if (S === 0 && anchor && anchor.S > 0) zeroAt = addDays(anchor.date, Math.ceil(anchor.S / r));

  return { rate: r, stock: S, status, cycles, misses, lastType, lastCheck, zeroAt, history, cookRate, lots: mode ? lots.map((l) => ({ ...l })) : null, frozen: mode ? lots.filter((l) => l.frozen).map((l) => ({ u: l.u, since: l.since })) : [] };
}

// ——— Списання приготованого (як cooklog.js у Коморі) ———

const PER_GRAM = { g: 1, kg: 0.001, ml: 1, l: 0.001 };
const perGram = (p) => (p.unit === 'pcs' ? (p.gramsPerPiece > 0 ? 1 / p.gramsPerPiece : undefined) : PER_GRAM[p.unit]);
const localISO = (at) => { const d = new Date(at); return Number.isNaN(d.getTime()) ? String(at || '').slice(0, 10) : todayISO(d); };

/** 'recipe' — товар лише для страв, 'mixed' — і поза стравами, null — не списуємо. */
export function deductMode(p, inRecipes) {
  if (!p || !inRecipes || !perGram(p) || !inRecipes.has(p.id)) return null;
  return p.outsideRecipes ? 'mixed' : 'recipe';
}

/**
 * Рядки cooklog (+ заплановані страви, що ще не приготовані) → Map productId → { start, items: [{ date, amount, recipeId }] }
 * в одиницях Комори. planned — [{ date, recipeId, uses: Map productId → грами }].
 */
export function cookByProduct(products = [], cooklog = [], planned = [], freezer = []) {
  const unit = new Map(products.map((p) => [p.id, perGram(p)]));
  const out = new Map();
  let start = null;
  const add = (date, recipeId, pid, grams) => {
    const k = unit.get(pid);
    if (!k || !(grams > 0)) return;
    if (!out.has(pid)) out.set(pid, []);
    out.get(pid).push({ date, amount: grams * k, recipeId });
  };
  for (const r of cooklog) {
    if (!r || !r.id) continue;
    const date = localISO(r.at);
    if (!start || date < start) start = date;
    for (const x of String(r.used || '').split(';')) {
      const i = x.indexOf('=');
      if (i > 0) add(date, String(r.recipeId || ''), x.slice(0, i).trim(), Number(x.slice(i + 1).replace(',', '.')));
    }
  }
  for (const pl of planned) for (const [pid, g] of pl.uses) add(pl.date, pl.recipeId, pid, g);
  // Заморожене (вкладка freezer): у replay зі свіжого залишку переходить у морозилку.
  for (const f of freezer) {
    if (!f || !f.productId || String(f.status || 'frozen') !== 'frozen') continue;
    const k = unit.get(String(f.productId)); const g = Number(String(f.grams ?? '').replace(',', '.'));
    const date = String(f.date || '').slice(0, 10);
    if (!k || !(g > 0) || !date) continue;
    if (!out.has(String(f.productId))) out.set(String(f.productId), []);
    out.get(String(f.productId)).push({ date, amount: g * k, freeze: true });
    if (!start) start = date;
  }
  const res = new Map();
  for (const [pid, items] of out) res.set(pid, { start, items });
  return res;
}

/** Id товарів Комори в активних стравах Печі (з рядків recipes й ingredients). */
export function inRecipesOf(recipes = [], ingredients = []) {
  const off = new Set(recipes.filter((r) => r.id && String(r.active ?? '') !== '' && !['true', '1', 'так'].includes(String(r.active).toLowerCase())).map((r) => String(r.id)));
  const out = new Set();
  for (const x of ingredients) {
    const pid = String(x.productId ?? '').trim();
    if (pid && pid !== 'none' && !off.has(String(x.recipeId))) out.add(pid);
  }
  return out;
}

/**
 * «Немає вдома» з журналу готування → подія «закінчилось» того дня, з тим самим id, що створює Комора
 * (cook-<запис>-<товар>). Так Піч бачить це одразу, не чекаючи синхронізації Комори на телефоні (ревю 10 грудня).
 */
export function missingEvents(cooklog = [], events = []) {
  const have = new Set(events.map((e) => String(e?.id ?? '')));
  const out = [];
  for (const r of cooklog || []) {
    if (!r?.id) continue;
    for (const pid of String(r.missing || '').split(',').map((x) => x.trim()).filter(Boolean)) {
      const id = `cook-${r.id}-${pid}`;
      if (!have.has(id)) out.push({ id, productId: pid, date: localISO(r.at), type: 'ranOut', value: null });
    }
  }
  return out;
}

const byProductEvents = (events) => {
  const byProduct = new Map();
  for (const e of events) {
    if (!e || !e.productId) continue;
    if (!byProduct.has(e.productId)) byProduct.set(e.productId, []);
    byProduct.get(e.productId).push({ ...e, value: e.value === '' ? null : e.value });
  }
  return byProduct;
};

/**
 * Залишки всіх товарів на дату: Map productId → { stock, rate, mode }.
 * opts: cooklog — рядки журналу Печі, inRecipes — Set id товарів у стравах, planned — див. cookByProduct
 * (страви плану від сьогодні до дати, ще не приготовані: так залишок на день закупів уже без них).
 */
export function stockState(productRows = [], events = [], date = todayISO(), opts = {}) {
  const products = productRows.map(parseProduct);
  const byProduct = byProductEvents(events.concat(missingEvents(opts.cooklog, events)));
  const cook = opts.cooklog || opts.planned || opts.freezer ? cookByProduct(products, opts.cooklog || [], opts.planned || [], opts.freezer || []) : new Map();
  const inRecipes = opts.inRecipes || null;
  const out = new Map();
  for (const p of products) {
    if (p.archived) continue;
    // «Купую й одразу з'їдаю» (сінабон): залишку немає, купується в день страви — вважаємо, що є.
    if (p.eatNow) { out.set(p.id, { stock: null, rate: 0, mode: null, eatNow: true, frozen: 0, lots: null, perGram: perGram(p) }); continue; }
    if (!byProduct.has(p.id)) continue;
    const mode = deductMode(p, inRecipes);
    const { rate, stock, frozen, lots, history } = replay(p, byProduct.get(p.id), date, cook.get(p.id) || null, mode);
    // Точний залишок: зі списанням і з покупкою чи перевіркою після дати списання (раніше — оцінка за швидкістю).
    const anchor = history.filter((e) => !e.synthetic && ['bought', 'checked', 'ranOut'].includes(e.type)).map((e) => e.date).pop() || null;
    out.set(p.id, { stock, rate, mode, exact: !!mode && !!anchor && anchor >= COOK.deductFrom, frozen: (frozen || []).reduce((a, l) => a + l.u, 0), frozenSince: (frozen || []).map((l) => l.since).sort()[0] || null, lots, perGram: perGram(p) });
  }
  return out;
}

/**
 * id товарів Комори, які за прогнозом закінчились (запасу ≤ пів дня).
 * Немає даних про товар — він у список не потрапляє.
 */
export function outOfStock(productRows = [], events = [], today = todayISO(), opts = {}) {
  const out = new Set();
  for (const [id, { rate, stock }] of stockState(productRows, events, today, opts)) {
    if (stock !== null && rate > 0 && stock / rate <= 0.5) out.add(id);
  }
  return out;
}

/** Заморожене кожного товару (одиниці Комори) на дату: Map productId → { units, since }. Для генератора меню. */
export function frozenUnits(productRows = [], events = [], date = todayISO(), opts = {}) {
  const out = new Map();
  for (const [id, x] of stockState(productRows, events, date, opts)) if (x.frozen > 1e-9) out.set(id, { units: x.frozen, since: x.frozenSince });
  return out;
}

/** Залишок кожного товару (одиниці Комори) на дату; невідоме не потрапляє в Map. Для генератора меню. */
export function stockUnits(productRows = [], events = [], date = todayISO(), opts = {}) {
  const out = new Map();
  for (const [id, { stock }] of stockState(productRows, events, date, opts)) {
    if (stock !== null && stock > 0) out.set(id, stock);
  }
  return out;
}
