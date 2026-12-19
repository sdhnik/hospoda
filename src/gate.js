// Мінімальна версія ядра для запису в таблицю (1.13). Позначку читає кожен шлях запису:
// відправка черги, доповнення вкладок і колонок, автоменю Печі (scripts/auto-menu.js через sheetsApi).

import { VERSION, compareVersions, isVersion } from './version.js';
import { UpdateRequired } from './idb.js';

/**
 * { allowed, need }: need — вимога таблиці ('' — позначки немає).
 * Немає жодного запису позначки — запис дозволено (усі таблиці до 1.13).
 * Порожнє чи некоректне значення або кілька різних значень (дублікати ключа) — запис заборонено:
 * вимогу таблиці не можна прочитати однозначно.
 */
export async function writerCheck(api, sheetId, version = VERSION) {
  const values = await api.minWriterValues(sheetId);
  if (!values.length) return { allowed: true, need: '' };
  const distinct = [...new Set(values)];
  if (distinct.length !== 1 || !isVersion(distinct[0])) return { allowed: false, need: distinct.map((v) => v || '(порожньо)').join(', ') };
  return { allowed: compareVersions(version, distinct[0]) >= 0, need: distinct[0] };
}

export const writerBlocked = (need) => new UpdateRequired(
  isVersion(need)
    ? `Таблицю «Господа» вже веде новіша версія застосунків (потрібне ядро ${need} або новіше). Оновіть застосунок. Зміни збережено на цьому пристрої — вони відправляться після оновлення.`
    : `У таблиці «Господа» незрозуміла позначка мінімальної версії застосунків (${need}), тож запис зупинено. Оновіть застосунок. Зміни збережено на цьому пристрої.`,
  { reason: 'sheet-min-writer', need },
);

/** Кинути UpdateRequired, якщо цій версії ядра писати в таблицю не можна. */
export async function assertCanWrite(api, sheetId, version = VERSION) {
  const r = await writerCheck(api, sheetId, version);
  if (!r.allowed) throw writerBlocked(r.need);
  return r;
}
