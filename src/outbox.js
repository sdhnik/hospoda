// Черга змін: застосунок пише локально й ставить зміну в чергу, а flush відправляє її в таблицю,
// коли є зв'язок. Дві операції:
//  - append — дописати рядок (журнали: events, cooklog, weights). Рядок з id, який уже є
//    в таблиці, не дублюється — так безпечно повторити відправку після обриву зв'язку.
//  - upsert — оновити рядок за ключем (за замовчуванням id) або дописати, якщо його немає.
//    З кількох змін одного рядка в черзі перемагає остання. Якщо в таблиці рядок новіший
//    (updatedAt більший) — його не перезаписуємо: хтось змінив його з іншого пристрою.

import { readOutbox, clearOutbox } from './store.js';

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
    const ops = queue.filter((o) => o.tab === tab);

    // append
    const ids = new Set(rows.map((r) => r.id).filter(Boolean));
    const toAppend = [];
    for (const o of ops.filter((x) => x.kind === 'append')) {
      const id = o.row.id;
      if (id && ids.has(String(id))) { skipped++; continue; }
      if (id) ids.add(String(id));
      toAppend.push(o.row);
    }

    // upsert: остання зміна кожного ключа
    const latest = new Map();
    for (const o of ops.filter((x) => x.kind === 'upsert')) {
      const key = o.key || 'id';
      latest.set(`${key}\u0000${o.row[key]}`, { key, row: o.row });
    }
    const updates = [];
    for (const { key, row } of latest.values()) {
      const existing = rows.find((r) => r[key] === String(row[key]));
      if (!existing) { toAppend.push(row); continue; }
      if (existing.updatedAt && row.updatedAt && String(existing.updatedAt) > String(row.updatedAt)) { skipped++; continue; }
      updates.push({ row: existing._row, obj: { ...existing, ...row } });
    }

    await api.update(sheetId, tab, header, updates);
    await api.append(sheetId, tab, header, toAppend);
    sent += updates.length + toAppend.length;
  }

  await clearOutbox(queue.map((o) => o.seq));
  return { sent, skipped };
}
