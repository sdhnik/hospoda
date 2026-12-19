// Спільна база в браузері (IndexedDB): токен, пошта, id таблиці й черга змін на відправку.
// Дані самих застосунків живуть у їхніх власних базах — ядро їх не чіпає.
//
// 1.13: база відкривається через openDbSafe (src/idb.js). Версія бази лишається 1 — її не можна піднімати,
// доки на пристроях може бути ядро 1.12.0 і старіше: воно відкриває «hospoda» строго як v1 і на новішій
// базі показало б порожній екран. Якщо база новіша й сумісність не гарантована, ядро лише читає:
// будь-який запис (черга, вхід, сесія) кидає UpdateRequired, а застосунок пропонує оновитися.

import { openDbSafe, UpdateRequired } from './idb.js';
import { DB_NAME } from './config.js';
import { VERSION as CORE_VERSION } from './version.js';
import { OP_FORMAT_WRITE } from './format.js';

const VERSION = 1; // версія будови бази «hospoda»
const LEVEL = 1;   // рівень сумісності записів у ній
const STORES = {
  meta: { keyPath: null, autoIncrement: false },
  outbox: { keyPath: 'seq', autoIncrement: true },
};

let dbPromise = null;
let dbName = DB_NAME;
let last = { access: 'full', reason: '', version: VERSION };
const listeners = new Set();

/**
 * Події бази для застосунку: { type: 'blocked' | 'versionchange' | 'terminated' | 'incompatible', … }.
 * blocked — оновлення бази чекає, поки закриється стара версія застосунку на цьому пристрої;
 * versionchange — інша вкладка оновила базу, з'єднання закрито (наступний виклик відкриє знову);
 * incompatible — база новіша й писати не можна (access 'read' або 'none'). Повертає функцію відписки.
 */
export function onStorageEvent(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(type, info = {}) {
  for (const fn of listeners) {
    try { fn({ type, db: dbName, ...info }); } catch { /* слухач не повинен ламати ядро */ }
  }
}

function open() {
  if (!dbPromise) {
    const p = openDbSafe({
      name: dbName,
      version: VERSION,
      level: LEVEL,
      stores: STORES,
      upgrade(db, oldVersion) {
        if (oldVersion < 1) {
          db.createObjectStore('meta');
          db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
        }
      },
      onEvent(type, info) {
        if ((type === 'versionchange' || type === 'terminated') && dbPromise === p) dbPromise = null;
        emit(type, info);
      },
    }).then((r) => {
      last = { access: r.access, reason: r.reason, version: r.version };
      if (r.access !== 'full') emit('incompatible', last);
      return r;
    }, (err) => {
      if (dbPromise === p) dbPromise = null;
      throw err;
    });
    dbPromise = p;
  }
  return dbPromise;
}

const tooNew = (r, what) => new UpdateRequired(
  `Дані Господи на цьому пристрої вже оновила новіша версія застосунку, тож ця версія не може ${what}. Оновіть застосунок — зміни на пристрої збережено.`,
  { reason: `db-${r.reason}` },
);

async function readDb() {
  const r = await open();
  if (r.access === 'none') throw tooNew(r, 'їх прочитати');
  return r.db;
}

async function writeDb() {
  const r = await open();
  if (r.access !== 'full') throw tooNew(r, 'в них записувати');
  return r.db;
}

/** Кинути UpdateRequired, якщо в базу цього пристрою писати не можна. */
export async function assertStorageWritable() {
  await writeDb();
}

/** З'єднання з базою (для читання). Кидає UpdateRequired, якщо будова бази незнайома. */
export const openCore = readDb;

/** Стан бази: { access: 'full' | 'read' | 'none', reason, version }. */
export async function storageStatus() {
  try { await open(); } catch { /* помилку покаже наступний виклик */ }
  return { ...last };
}

/** Тільки для тестів: інша назва бази й нове з'єднання. */
export async function _reset(name = DB_NAME) {
  if (dbPromise) {
    try { (await dbPromise).db.close(); } catch { /* не відкрилась */ }
  }
  dbPromise = null;
  dbName = name;
  last = { access: 'full', reason: '', version: VERSION };
}

export async function getMeta(key) {
  return (await readDb()).get('meta', key);
}

export async function setMeta(key, value) {
  const db = await writeDb();
  if (value === null || value === undefined) await db.delete('meta', key);
  else await db.put('meta', value, key);
}

/**
 * Поставити зміну в чергу. op: { app, tab, kind: 'append' | 'upsert' | 'patch' | 'remove', key?, row?, where?, fields? }.
 * 1.13: кожна зміна позначена форматом v (зараз 1) і версією ядра writer. Обидва поля лежать на записі
 * черги, а не в рядку таблиці, тож ядро 1.12.0 їх не помічає й виконує зміну як раніше.
 */
export async function enqueue(op) {
  const db = await writeDb();
  return db.add('outbox', { ...op, v: OP_FORMAT_WRITE, writer: CORE_VERSION, queuedAt: new Date().toISOString() });
}

export async function readOutbox() {
  return (await readDb()).getAll('outbox');
}

export async function clearOutbox(seqs) {
  if (!seqs.length) return;
  const db = await writeDb();
  const tx = db.transaction('outbox', 'readwrite');
  await Promise.all([...seqs.map((s) => tx.store.delete(s)), tx.done]);
}

export async function outboxCount() {
  return (await readDb()).count('outbox');
}
