// Черга змін: застосунок пише локально й ставить зміну в чергу, а flush відправляє її в таблицю,
// коли є зв'язок. Операції виконуються в порядку черги (у межах вкладки):
//  - append — дописати рядок (журнали: events, cooklog, weights). Рядок з id, який уже є
//    в таблиці, не дублюється — так безпечно повторити відправку після обриву зв'язку.
//  - upsert — оновити рядок за ключем (за замовчуванням id) або дописати, якщо його немає.
//    З кількох змін одного рядка перемагає остання. Якщо в таблиці рядок новіший
//    (updatedAt більший) — його не перезаписуємо: хтось змінив його з іншого пристрою.
//  - patch — змінити поля в усіх рядках, що відповідають умові (where: { колонка: значення }),
//    напр. зв'язати всі інгредієнти «Яйця» з товаром Комори. Для вкладок без id.
//  - remove — прибрати всі рядки за умовою, напр. інгредієнти рецепта перед повторним імпортом.
// Умова порівнює значення як текст, без пробілів по краях і без різниці у великих літерах.
//
// 1.13 (FAM-082): незнайомий запис (новіший формат, невідомий вид чи вкладка, зіпсована будова) більше
// не викидається. Він і все, що стоїть у черзі після нього, лишаються чекати оновлення застосунку
// (format.js, planQueue). Видаляються лише записи, які справді виконано.
//
// 1.17 (аудит синхронізації 25 грудня):
//  - черга спільна для всіх застосунків пристрою, тож відправляє її лише хтось один (exclusive, FAM-052);
//  - у наявному рядку переписуються лише змінені клітинки: те, що інший пристрій записав у сусідні
//    колонки між нашим читанням і записом, лишається (FAM-055);
//  - upsert може нести base — значення полів до зміни. Тоді давніша зміна (пристрій довго був без зв'язку)
//    не губиться цілком: поля, яких ніхто інший не чіпав, записуються (FAM-001);
//  - remove спорожнює рядки, а не видаляє їх: номери сусідніх рядків не з'їжджають, тож зміна, яку інший
//    пристрій робить у ту саму мить, не потрапить у чужий рядок (FAM-055). Порожні рядки ніхто не читає;
//  - patch може нести at (час зміни) і base (значення полів до неї): значення, яке хтось інший поставив
//    у рядку пізніше, давніша зміна не перекриває (FAM-056).

import { readOutbox, clearOutbox, getMeta, setMeta } from './store.js';
import { planQueue, whereColumnsMissing } from './format.js';
import { cell } from './sheets.js';
import { TABS } from './schema.js';

const norm = (v) => String(v ?? '').trim().toLowerCase();
export const matches = (row, where) => Object.entries(where).every(([k, v]) => norm(row[k]) === norm(v));

const filled = (v) => v !== undefined && v !== null && v !== '';
const COLUMN = /^[A-Za-z][A-Za-z0-9_]*$/;

/** Поля зі значеннями в змінах вкладки, яких немає серед заголовків таблиці (у порядку появи). */
export function missingColumns(ops, header) {
  const have = new Set(header);
  const out = [];
  for (const o of ops) {
    const obj = o.kind === 'patch' ? o.fields : o.kind === 'append' || o.kind === 'upsert' ? o.row : null;
    for (const [k, v] of Object.entries(obj || {})) {
      if (!have.has(k) && COLUMN.test(k) && filled(v)) { have.add(k); out.push(k); }
    }
  }
  return out;
}

async function rememberHeld(value) {
  if (value) await setMeta(HELD_KEY, value);
  else if (await getMeta(HELD_KEY)) await setMeta(HELD_KEY, null);
}

// Поля held/heldReason з'являються лише тоді, коли щось чекає: відповідь без них та сама, що в 1.12.0.
const waitingOf = (held, reason) => (held.length ? { held: held.length, heldReason: reason } : {});

// Утримання, яке видно лише під час відправки (умова where за колонкою, якої немає в таблиці), ядро
// запам'ятовує в meta: seq першої утриманої зміни й причину. Так status() без мережі й після перезапуску
// показує те саме, що повернув sync(). Запам'ятоване діє, поки ця зміна ще в черзі.
const HELD_KEY = 'heldAtSend';

/** Що відправиться зараз і що чекає: { ready, held, reason } (без мережі, з урахуванням запам'ятованого). */
export async function queueState(schema = TABS) {
  const queue = await readOutbox();
  const plan = planQueue(queue, schema);
  const seen = await getMeta(HELD_KEY);
  if (!seen || !queue.some((o) => o.seq === seen.seq)) return plan;
  const first = plan.held.length ? Math.min(plan.held[0].seq, seen.seq) : seen.seq;
  const sorted = [...queue].sort((a, b) => a.seq - b.seq);
  return {
    ready: sorted.filter((o) => o.seq < first),
    held: sorted.filter((o) => o.seq >= first),
    reason: first === seen.seq ? seen.reason : plan.reason,
  };
}

const LOCK = 'hospoda-outbox';
let tail = Promise.resolve();

/**
 * Виконати fn, коли чергу не відправляє ніхто інший: ні ця сторінка, ні інша вкладка чи застосунок
 * родини на цьому пристрої (Web Locks — спільні для сайту). Без Web Locks черга лише в межах сторінки.
 */
export function exclusive(fn) {
  const locks = globalThis.navigator?.locks;
  if (locks?.request) return locks.request(LOCK, fn);
  const run = tail.then(fn);
  tail = run.catch(() => {});
  return run;
}

/** Записати поля в модель рядка й запам'ятати колонки, значення яких справді змінилося. */
function assign(row, fields, changed) {
  for (const [k, v] of Object.entries(fields)) {
    if (cell(row[k]) === cell(v)) continue;
    row[k] = v;
    if (!changed.has(row)) changed.set(row, new Set());
    changed.get(row).add(k);
  }
}

/** Порожня клітинка й false — те саме: так застосунки читають незаповнені прапорці. */
const plain = (v) => (cell(v) === 'false' ? '' : cell(v));

/** Поля давнішої зміни, які з часу її створення ніхто інший не змінив. */
const untouched = (existing, { row, base }, key) => Object.fromEntries(Object.entries(row)
  .filter(([k]) => k !== key && k !== 'updatedAt' && Object.hasOwn(base, k) && plain(existing[k]) === plain(base[k])));

/** Поля patch для цього рядка: без тих, які після часу at змінив хтось інший (рядок новіший, а значення вже не base). */
function patchFields(row, { fields, base, at }) {
  if (!base || !at || !(String(row.updatedAt || '') > String(at))) return fields;
  return Object.fromEntries(Object.entries(fields).filter(([k]) => !Object.hasOwn(base, k) || plain(row[k]) === plain(base[k])));
}

export async function flush(api, sheetId, schema = TABS) {
  // Тут без запам'ятованого: умову where щоразу перевіряємо за свіжими заголовками таблиці.
  let { ready: queue, held, reason } = planQueue(await readOutbox(), schema);
  if (!queue.length) { await rememberHeld(null); return { sent: 0, skipped: 0, ...waitingOf(held, reason) }; }

  const remote = await api.read(sheetId, [...new Set(queue.map((o) => o.tab))]);
  // Умову where перевіряємо за фактичними заголовками таблиці, до будь-якого доповнення колонок (B4).
  // Перша зміна з умовою за відсутньою колонкою і все після неї лишаються в черзі.
  const cut = queue.findIndex((o) => whereColumnsMissing(o, remote[o.tab]?.header || []).length);
  if (cut >= 0) {
    held = [...queue.slice(cut), ...held];
    reason = 'where-column';
    queue = queue.slice(0, cut);
  }
  await rememberHeld(cut >= 0 ? { seq: held[0].seq, reason } : null);
  const waiting = waitingOf(held, reason);
  if (!queue.length) return { sent: 0, skipped: 0, ...waiting };

  const tabs = [...new Set(queue.map((o) => o.tab))];
  let sent = 0;
  let skipped = 0;

  for (const tab of tabs) {
    const { rows } = remote[tab] || { header: [], rows: [] };
    let { header } = remote[tab] || { header: [] };
    if (!header.length) throw new Error(`У таблиці немає вкладки «${tab}» або її заголовків`);

    // 1.13 (аудит B4): поле зі значенням, для якого в таблиці ще немає колонки, раніше мовчки губилось.
    // Тепер колонку спершу додаємо в кінець (схема лише доповнюється), потім пишемо — значення доходить.
    const missing = missingColumns(queue.filter((x) => x.tab === tab), header);
    if (missing.length) {
      header = [...header, ...missing];
      await api.ensureTabs(sheetId, { [tab]: header });
    }

    // Модель вкладки після черги: наявні рядки (з _row) і нові (без _row).
    let live = rows.map((r) => ({ ...r }));
    const changed = new Map(); // наявні рядки → колонки, які треба переписати
    const removed = [];        // номери наявних рядків, які треба спорожнити
    let fresh = [];            // нові рядки для дописування

    for (const o of queue.filter((x) => x.tab === tab)) {
      if (o.kind === 'append') {
        const id = o.row.id;
        if (id && (live.some((r) => r.id === String(id)) || fresh.some((r) => String(r.id) === String(id)))) { skipped++; continue; }
        fresh.push({ ...o.row });
      } else if (o.kind === 'upsert') {
        const key = o.key || 'id';
        const want = String(o.row[key]);
        const existing = live.find((r) => r[key] === want);
        const pending = fresh.find((r) => String(r[key]) === want);
        if (pending) Object.assign(pending, o.row);
        else if (!existing) fresh.push({ ...o.row });
        else if (existing.updatedAt && o.row.updatedAt && String(existing.updatedAt) > String(o.row.updatedAt)) {
          // Рядок у таблиці новіший: конфліктні поля лишаються з нього, решта нашої зміни доходить.
          const fields = o.base ? untouched(existing, o, key) : {};
          const mine = Object.keys(o.row).filter((k) => k !== key && k !== 'updatedAt' && cell(existing[k]) !== cell(o.row[k]));
          if (!o.base || mine.some((k) => !(k in fields))) skipped++;
          assign(existing, fields, changed);
        } else assign(existing, o.row, changed);
      } else if (o.kind === 'patch') {
        for (const r of live) if (matches(r, o.where)) assign(r, patchFields(r, o), changed);
        for (const r of fresh) if (matches(r, o.where)) Object.assign(r, o.fields);
      } else if (o.kind === 'remove') {
        for (const r of live) if (matches(r, o.where)) { removed.push(r._row); changed.delete(r); }
        live = live.filter((r) => !matches(r, o.where));
        fresh = fresh.filter((r) => !matches(r, o.where));
      }
    }

    // Спершу переписати, потім спорожнити видалене, потім дописати в кінець. Номери рядків не змінюються.
    const updates = [...changed].map(([r, cols]) => ({ row: r._row, obj: r, cols }));
    await api.update(sheetId, tab, header, updates);
    await api.clearRows(sheetId, tab, header, removed);
    await api.append(sheetId, tab, header, fresh);
    sent += updates.length + removed.length + fresh.length;
  }

  await clearOutbox(queue.map((o) => o.seq));
  return { sent, skipped, ...waiting };
}
