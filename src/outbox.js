// Черга змін: застосунок пише локально й ставить зміну в чергу, а flush відправляє її в таблицю,
// коли є зв'язок. Операції виконуються в порядку черги (у межах вкладки):
//  - append — дописати рядок (журнали: events, cooklog, weights). Рядок з id, який уже є
//    в таблиці, не дублюється — так безпечно повторити відправку після обриву зв'язку.
//  - upsert — оновити рядок за ключем (за замовчуванням id) або дописати, якщо його немає.
//    З кількох змін одного рядка перемагає остання. Якщо в таблиці рядок новіший
//    (updatedAt більший) — його не перезаписуємо: хтось змінив його з іншого пристрою.
//  - patch — змінити поля в усіх рядках, що відповідають умові (where: { колонка: значення }),
//    напр. зв'язати всі інгредієнти «Яйця» з товаром Комори. Для вкладок без id.
//  - remove — видалити всі рядки за умовою, напр. інгредієнти рецепта перед повторним імпортом.
// Умова порівнює значення як текст, без пробілів по краях і без різниці у великих літерах.
//
// 1.13 (FAM-082): незнайомий запис (новіший формат, невідомий вид чи вкладка, зіпсована будова) більше
// не викидається. Він і все, що стоїть у черзі після нього, лишаються чекати оновлення застосунку
// (format.js, planQueue). Видаляються лише записи, які справді виконано.

import { readOutbox, clearOutbox, getMeta, setMeta } from './store.js';
import { planQueue, whereColumnsMissing } from './format.js';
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
    const changed = new Set(); // наявні рядки, які треба переписати
    const removed = [];        // номери наявних рядків, які треба видалити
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
        else if (existing.updatedAt && o.row.updatedAt && String(existing.updatedAt) > String(o.row.updatedAt)) skipped++;
        else { Object.assign(existing, o.row); changed.add(existing); }
      } else if (o.kind === 'patch') {
        for (const r of live) if (matches(r, o.where)) { Object.assign(r, o.fields); changed.add(r); }
        for (const r of fresh) if (matches(r, o.where)) Object.assign(r, o.fields);
      } else if (o.kind === 'remove') {
        for (const r of live) if (matches(r, o.where)) { removed.push(r._row); changed.delete(r); }
        live = live.filter((r) => !matches(r, o.where));
        fresh = fresh.filter((r) => !matches(r, o.where));
      }
    }

    // Спершу переписати (номери рядків ще правильні), потім видалити знизу вгору, потім дописати.
    const updates = [...changed].map((r) => ({ row: r._row, obj: r }));
    await api.update(sheetId, tab, header, updates);
    await api.removeRows(sheetId, tab, removed);
    await api.append(sheetId, tab, header, fresh);
    sent += updates.length + removed.length + fresh.length;
  }

  await clearOutbox(queue.map((o) => o.seq));
  return { sent, skipped, ...waiting };
}
