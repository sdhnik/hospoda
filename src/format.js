// Формат записів черги (1.13). Див. також README, розділ «Черга й сумісність».
//
//  v       — формат запису. Немає v → 1: так записано все, що поставило ядро 1.12.0 і старіше.
//  writer  — версія ядра, що поставило запис (для повідомлень і діагностики).
//
// OP_FORMAT_WRITE — формат, яким це ядро ПИШЕ. Піднімати його можна лише окремим релізом після того,
// як на всіх пристроях стоять ядра, що вміють новий формат ЧИТАТИ (OP_FORMAT_MAX), і в чергах
// не лишилось ядра 1.12.0 і старішого (воно мовчки викидає незнайоме).
// OP_FORMAT_MIN … OP_FORMAT_MAX — формати, які це ядро вміє ВИКОНУВАТИ. Решта лишається в черзі.
//
// Це не те саме, що мінімальна версія ядра для запису в таблицю (позначка в метаданих таблиці,
// див. sheets.js minWriter): формат стосується черги на одному пристрої, позначка — самої таблиці.

export const OP_FORMAT_WRITE = 1;
export const OP_FORMAT_MIN = 1;
export const OP_FORMAT_MAX = 1;
export const KINDS = ['append', 'upsert', 'patch', 'remove'];

export const formatOf = (op) => (op.v === undefined || op.v === null || op.v === '' ? 1 : Number(op.v));
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);

/**
 * Чому цей запис не можна виконати тут: '' — можна; інакше код причини.
 * tabs — схема вкладок цього ядра (застосунок може додати свої).
 */
export function whyHeld(op, tabs) {
  const v = formatOf(op);
  if (!Number.isInteger(v) || v > OP_FORMAT_MAX) return 'newer-format';
  if (v < OP_FORMAT_MIN) return 'older-format';
  if (!KINDS.includes(op.kind)) return 'unknown-kind';
  if (!op.tab || !Object.prototype.hasOwnProperty.call(tabs, op.tab)) return 'unknown-tab';
  if ((op.kind === 'append' || op.kind === 'upsert') && !isObj(op.row)) return 'bad-shape';
  // Порожня умова в remove/patch означала б «усі рядки вкладки» — такого запису ядро не ставить ніколи.
  if ((op.kind === 'patch' || op.kind === 'remove') && (!isObj(op.where) || !Object.keys(op.where).length)) return 'bad-shape';
  if (op.kind === 'patch' && !isObj(op.fields)) return 'bad-shape';
  // Умова з порожнім значенням ({ testNote: '' }) збігається з кожним рядком, де поле не заповнене, —
  // зокрема з усіма старими рядками, щойно колонку додано (B4). Ядро таких умов не виконує.
  if ((op.kind === 'patch' || op.kind === 'remove') && Object.values(op.where).some((v) => String(v ?? '').trim() === '')) return 'empty-where';
  return '';
}

/**
 * Розділити чергу на те, що відправляємо зараз, і те, що чекає.
 *
 * Відправляємо лише безперервний початок черги до першого запису, який виконати не можна.
 * Усе після нього чекає, навіть у інших вкладках таблиці: зміни різних вкладок залежать одна від одної
 * (рецепт → його інгредієнти й кроки, новий товар → події з ним, buyRequests → товари, cooklog → рецепти),
 * а запис черги не каже, від чого залежить. Тож часткова відправка «через голову» незнайомого запису
 * не є доведено безпечною. Ціна — пізніші зміни цього пристрою чекають оновлення застосунку.
 */
export function planQueue(queue, tabs) {
  const sorted = [...queue].sort((a, b) => a.seq - b.seq);
  const i = sorted.findIndex((op) => whyHeld(op, tabs));
  if (i < 0) return { ready: sorted, held: [], reason: '' };
  return { ready: sorted.slice(0, i), held: sorted.slice(i), reason: whyHeld(sorted[i], tabs), blocker: sorted[i] };
}

/**
 * Колонки з умови where (patch, remove), яких немає в заголовках таблиці. Порожній масив — умову можна
 * виконати. Умова за відсутньою колонкою небезпечна: { поле: '' } збіглася б з усіма рядками вкладки.
 * Колонок для умов ядро не створює.
 */
export function whereColumnsMissing(op, header) {
  if (op.kind !== 'patch' && op.kind !== 'remove') return [];
  const have = new Set(header);
  return Object.keys(op.where || {}).filter((k) => !have.has(k));
}
