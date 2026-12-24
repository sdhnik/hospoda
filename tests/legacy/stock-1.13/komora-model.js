// Ядро Komora: з журналу подій виводить залишок, норму і статус навчання,
// а з них — групу товару, кількість до купівлі і потребу в перевірці.
// Усі функції чисті: на вході товар, події, налаштування і дата, на виході дані.

import { CHECK_DAYS, LEARN, OVERDUE_DAYS, COOK } from './constants.js';
import { daysBetween, nextShoppingDay, addDays, isoWeekday } from './dates.js';

/** Швидкопсувне: живе після покупки не довше за стільки днів (як у генераторі Печі). */
const PERISHABLE_DAYS = 10;
/** Розморожене живе стільки днів (як у генераторі Печі). */
const DEFROST_DAYS = 2;
/** Партія, що не псується (дата для порівняння рядками). */
export const NEVER = '9999-12-31';

/** Початкова швидкість споживання r, одиниць `unit` на день. */
export function initialRate(p) {
  if (p.packType === 'piece') return (p.perWeek || 7) / 7;
  return p.packSize / (p.daysPerPack || 7);
}

/**
 * Значення події bought: «2» (дві звичайні упаковки) або «2@700» (дві упаковки по 700 цієї покупки).
 */
export function parseBought(value, product) {
  const [n, size] = String(value ?? '1').split('@');
  return { packs: Number(n) || 1, size: Number(size) || product.packSize };
}
export const boughtValue = (packs, size, product) => (size && size !== product.packSize ? `${packs}@${size}` : packs);

/** Відповідь перевірки, що відповідає прогнозу днів запасу. */
export function bucketOf(days) {
  if (days <= 0.5) return 'none';
  if (days < 7) return 'week';
  if (days < 14) return 'twoWeeks';
  return 'more';
}

/** Події товару без скасованих, у хронологічному порядку (стабільно за порядком запису). */
export function activeEvents(events, productId) {
  const own = events.filter((e) => e.productId === productId);
  const undone = new Set(own.filter((e) => e.type === 'undone').map((e) => e.value));
  return own
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => e.type !== 'undone' && !undone.has(e.id))
    .sort((a, b) => (a.e.date < b.e.date ? -1 : a.e.date > b.e.date ? 1 : a.i - b.i))
    .map(({ e }) => e);
}

/**
 * Проходить журнал і повертає стан товару на дату `today`.
 * S = null означає, що залишок невідомий.
 * cook — журнал готування { start, items: [{ date, amount, recipeId }] } (необов'язково): див. COOK.
 * mode — списання готування (з COOK.deductFrom):
 *   null     — як раніше: залишок тане за швидкістю, готування лише піднімає швидкість;
 *   'recipe' — товар лише для страв: залишок = куплене − приготоване, з часом не тане;
 *   'mixed'  — товар і поза стравами: готування списується, а з часом тане лише частина поза стравами.
 * Зі списанням швидкопсувне (термін ≤ 10 днів, не морозилка) після терміну від покупки вважається зіпсованим.
 */
export function replay(product, events, today, cook = null, mode = null) {
  const evs = activeEvents(events, product.id);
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

/** На вагу: потреба плану вгору до 50 г (0,05 кг / л), а не до цілого кілограма. */
