// ЗАМОРОЖЕНА КОПІЯ src/outbox.js з ядра 1.12.0 (ec95829) для тестів сумісності. Не змінювати.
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

import { readOutbox, clearOutbox } from './store.js';

const norm = (v) => String(v ?? '').trim().toLowerCase();
export const matches = (row, where) => Object.entries(where).every(([k, v]) => norm(row[k]) === norm(v));

export async function flush(api, sheetId) {
  const queue = await readOutbox();
  if (!queue.length) return { sent: 0, skipped: 0 };

  const tabs = [...new Set(queue.map((o) => o.tab))];
  const remote = await api.read(sheetId, tabs);
  let sent = 0;
  let skipped = 0;

  for (const tab of tabs) {
    const { header, rows } = remote[tab] || { header: [], rows: [] };
    if (!header.length) throw new Error(`У таблиці немає вкладки «${tab}» або її заголовків`);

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
  return { sent, skipped };
}
