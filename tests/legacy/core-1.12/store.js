// ЗАМОРОЖЕНА КОПІЯ src/store.js з ядра 1.12.0 (ec95829) для тестів сумісності. Не змінювати.
// Спільна база в браузері (IndexedDB): токен, пошта, id таблиці й черга змін на відправку.
// Дані самих застосунків живуть у їхніх власних базах — ядро їх не чіпає.

import { openDB } from 'idb';
import { DB_NAME } from './config.js';

const VERSION = 1;
let dbPromise = null;
let dbName = DB_NAME;

export function openCore() {
  if (!dbPromise) {
    dbPromise = openDB(dbName, VERSION, {
      upgrade(db) {
        db.createObjectStore('meta');
        db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
      },
    });
  }
  return dbPromise;
}

/** Тільки для тестів: інша назва бази й нове з'єднання. */
export async function _reset(name = DB_NAME) {
  if (dbPromise) (await dbPromise).close();
  dbPromise = null;
  dbName = name;
}

export async function getMeta(key) {
  return (await openCore()).get('meta', key);
}

export async function setMeta(key, value) {
  const db = await openCore();
  if (value === null || value === undefined) await db.delete('meta', key);
  else await db.put('meta', value, key);
}

/** Поставити зміну в чергу. op: { app, tab, kind: 'append' | 'upsert' | 'patch' | 'remove', key?, row?, where?, fields? }. */
export async function enqueue(op) {
  const db = await openCore();
  return db.add('outbox', { ...op, queuedAt: new Date().toISOString() });
}

export async function readOutbox() {
  return (await openCore()).getAll('outbox');
}

export async function clearOutbox(seqs) {
  const db = await openCore();
  const tx = db.transaction('outbox', 'readwrite');
  await Promise.all([...seqs.map((s) => tx.store.delete(s)), tx.done]);
}

export async function outboxCount() {
  return (await openCore()).count('outbox');
}
