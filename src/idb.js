// Безпечне відкриття бази в браузері (IndexedDB) — спільне для ядра, Комори, Печі й Безміна (1.13).
//
// Навіщо. Усі застосунки живуть на одному сайті sdhnik.github.io і ділять бази. Установлений застосунок
// може днями лишатися на старій версії. Тож новіша версія коду може зустріти старішу базу, а старіша —
// новішу. Раніше це давало порожній екран (VersionError) або вічне очікування (FAM-083).
//
// Правила:
//  1. Оновлення бази лише додає: upgrade пишеться кроками `if (oldVersion < N)`, сховища й індекси
//     не видаляються й не перейменовуються.
//  2. Хто піднімає версію, той у тій самій транзакції пише позначку сумісності в meta:
//     { version, level }. openDbSafe робить це сам. level росте лише тоді, коли старіший код уже
//     НЕ може безпечно писати в базу (змінився зміст записів, а не лише додалось нове).
//  3. Новіша база, ніж знає код: перевіряємо будову потрібних сховищ (keyPath, autoIncrement, індекси)
//     і позначку. Сама наявність сховищ сумісності не гарантує:
//       - будова інша або сховища немає         → access 'none': ні читати, ні писати;
//       - позначки немає, вона про іншу версію
//         або її level вищий, ніж знає код       → access 'read': читати можна, писати — ні;
//       - будова та сама й позначка дозволяє     → access 'full'.
//  4. Інша вкладка просить новішу базу (blocking) — закриваємо з'єднання й повідомляємо застосунок.
//     Перезавантажує сторінку лише застосунок і лише тоді, коли це безпечно, — ядро ніколи.
//  5. Наше оновлення чекає старої вкладки (blocked) — повідомляємо застосунок, щоб він попросив
//     закрити стару версію, а не висів мовчки.

import { openDB } from 'idb';

export const COMPAT_KEY = '__compat';

/** Ця версія не може безпечно працювати з даними: потрібне оновлення застосунку. reason — код причини. */
export class UpdateRequired extends Error {
  constructor(message, { reason = 'update', need = '' } = {}) {
    super(message);
    this.name = 'UpdateRequired';
    this.reason = reason;
    this.need = need;
  }
}

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const asList = (names) => (Array.isArray(names) ? names : [...names]);

/**
 * Перевірити будову бази й позначку сумісності.
 * stores: { назва: { keyPath?: string | string[] | null, autoIncrement?: boolean, indexes?: { назва: { keyPath, unique?, multiEntry? } } } }
 * Повертає { access: 'full' | 'read' | 'none', reason, version }.
 */
export async function inspectDb(db, { version, level = 1, metaStore = 'meta', stores }) {
  const names = Object.keys(stores);
  const have = asList(db.objectStoreNames);
  const missing = names.filter((n) => !have.includes(n));
  if (missing.length) return { access: 'none', reason: 'missing-store', version: db.version, detail: missing.join(',') };

  const tx = db.transaction(names, 'readonly');
  for (const n of names) {
    const want = stores[n];
    const s = tx.objectStore(n);
    if (!same(s.keyPath, want.keyPath ?? null) || !!s.autoIncrement !== !!want.autoIncrement) {
      return { access: 'none', reason: 'structure', version: db.version, detail: n };
    }
    for (const [iname, idx] of Object.entries(want.indexes || {})) {
      if (!asList(s.indexNames).includes(iname)) return { access: 'none', reason: 'structure', version: db.version, detail: `${n}.${iname}` };
      const i = s.index(iname);
      if (!same(i.keyPath, idx.keyPath) || !!i.unique !== !!idx.unique || !!i.multiEntry !== !!idx.multiEntry) {
        return { access: 'none', reason: 'structure', version: db.version, detail: `${n}.${iname}` };
      }
    }
  }
  const marker = names.includes(metaStore) ? await tx.objectStore(metaStore).get(COMPAT_KEY) : undefined;
  await tx.done;

  if (db.version <= version) {
    // Наша версія або старіша (старішої після відкриття не буває — upgrade уже пройшов).
    // База v1 без позначки (від ядра 1.12.0 і старіших застосунків) — звичайна, повний доступ.
    if (marker === undefined) return { access: 'full', reason: '', version: db.version };
    if (!validMarker(marker, db.version)) return { access: 'read', reason: 'not-guaranteed', version: db.version };
    if (marker.level > level) return { access: 'read', reason: 'newer-level', version: db.version };
    return { access: 'full', reason: '', version: db.version };
  }
  // Новіша база: писати можна лише за коректної позначки від того, хто її оновив.
  // Відсутня, null, порожня, некоректна позначка чи недопустимий level — лише читання.
  if (!validMarker(marker, db.version)) return { access: 'read', reason: 'not-guaranteed', version: db.version };
  if (marker.level > level) return { access: 'read', reason: 'newer-level', version: db.version };
  return { access: 'full', reason: '', version: db.version };
}

/** Позначка сумісності коректна: об'єкт { version: ціле = версії бази, level: ціле ≥ 1 }. */
const validMarker = (m, dbVersion) => !!m && typeof m === 'object' && !Array.isArray(m)
  && Number.isInteger(m.version) && m.version === dbVersion
  && Number.isInteger(m.level) && m.level >= 1;

/**
 * Відкрити базу безпечно. spec:
 *   name, version — назва й версія, яку знає цей код;
 *   level — рівень сумісності записів, який знає цей код (зараз 1);
 *   stores — потрібна будова (див. inspectDb); metaStore — сховище для позначки (за замовчуванням 'meta');
 *   upgrade(db, oldVersion, newVersion, tx) — кроки за oldVersion, лише додають;
 *   onEvent(type, info) — 'blocked' | 'versionchange' | 'terminated'.
 * Повертає { db, access, reason, version }. Застосунок сам вирішує, що показати при access ≠ 'full'.
 */
export async function openDbSafe(spec) {
  const { name, version, level = 1, metaStore = 'meta', stores, upgrade = () => {}, onEvent = () => {} } = spec;
  let db = null;
  const blocking = (current, wanted) => {
    try { db?.close(); } catch { /* уже закрито */ }
    onEvent('versionchange', { current, wanted });
  };
  const terminated = () => onEvent('terminated', {});
  try {
    db = await openDB(name, version, {
      upgrade(d, oldVersion, newVersion, tx) {
        upgrade(d, oldVersion, newVersion, tx);
        if (d.objectStoreNames.contains(metaStore)) tx.objectStore(metaStore).put({ version: newVersion, level }, COMPAT_KEY);
      },
      blocked: (current, wanted) => onEvent('blocked', { current, wanted }),
      blocking,
      terminated,
    });
  } catch (err) {
    if (err?.name !== 'VersionError') throw err;
    // База новіша, ніж знає цей код: відкриваємо її як є, без оновлення, і перевіряємо сумісність.
    db = await openDB(name, undefined, { blocking, terminated });
  }
  const check = await inspectDb(db, { version, level, metaStore, stores });
  return { db, ...check };
}
