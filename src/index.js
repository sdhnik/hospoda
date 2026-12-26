// Господа — спільне ядро застосунків Комора, Піч і Безмін.
//
//   import { createHospoda } from 'hospoda-core';
//   const h = createHospoda({ app: 'komora' });
//   await h.init();                       // при старті: токен і таблиця з минулого разу
//   await h.signIn();                     // з обробника дотику: вікно Google
//   await h.connect();                    // знайти або створити таблицю «Господа», доповнити вкладки
//   const { products } = await h.read(['products']);
//   await h.upsert('products', { id, name, updatedAt });   // локально в чергу
//   await h.append('events', { id, date, … });
//   await h.patch('ingredients', { name: 'Яйця' }, { productId });   // усі рядки за умовою
//   await h.remove('steps', { recipeId });                          // видалити рядки за умовою
//   await h.sync();                       // відправити чергу, коли є зв'язок
//   h.keepSignedIn(() => runSync());      // 1.2: тихе продовження входу на дотик
//   onStorageEvent((e) => …);             // 1.13: база оновлена іншою вкладкою, оновлення чекає, несумісність

import { TABS } from './schema.js';
import { sheetsApi, SheetError } from './sheets.js';
import { flush, queueState, exclusive } from './outbox.js';
import { getMeta, setMeta, enqueue, outboxCount, storageStatus, assertStorageWritable } from './store.js';
import { VERSION, compareVersions, isVersion } from './version.js';
import { writerCheck, writerBlocked } from './gate.js';
import { loadGis, restoreToken, validToken, tokenLeft, canRenew, needsConsent, renewToken, getToken, dropToken, revokeToken, fetchEmail, AuthNeeded } from './auth.js';

export { TABS, tabList } from './schema.js';
export { SheetError, sheetsApi, rowsToObjects, colLetter } from './sheets.js';
export { AuthNeeded, loadGis, setToken, setAuthServer } from './auth.js';
export { GOOGLE, SCOPES, SPREADSHEET_TITLE } from './config.js';
export { VERSION, compareVersions } from './version.js';
export { createSyncLoop } from './syncLoop.js';
export { UpdateRequired, openDbSafe, inspectDb } from './idb.js';
export { onStorageEvent } from './store.js';
export { OP_FORMAT_WRITE, OP_FORMAT_MIN, OP_FORMAT_MAX, whyHeld, planQueue } from './format.js';
export { writerCheck, assertCanWrite } from './gate.js';
export { MIN_WRITER_KEY } from './sheets.js';

const RENEW_BEFORE = 10 * 60000;  // продовжуємо, коли токену лишилось менше 10 хвилин
const RETRY_AFTER = 5 * 60000;    // вікно закрили чи не вдалося — не пробуємо знову 5 хвилин

export function createHospoda({ app = 'app', tabs = TABS, fetchFn = (...a) => fetch(...a) } = {}) {
  let session = { email: '', sheetId: '' };

  const saveSession = async (patch) => {
    session = { ...session, ...patch };
    await setMeta('session', session);
  };

  /** Токен без вікна Google: дійсний або тихо оновлений сервером входу; інакше AuthNeeded. */
  async function silentToken() {
    const token = validToken() || (await renewToken(fetchFn));
    if (!token) throw new AuthNeeded();
    return token;
  }

  /** 401 від Google → забути токен, один раз спробувати тихо оновити, інакше AuthNeeded. */
  async function withApi(fn, retried = false) {
    const token = await silentToken();
    try {
      return await fn(sheetsApi(token, fetchFn));
    } catch (err) {
      if (err instanceof SheetError && err.status === 401) {
        await dropToken();
        if (!retried && canRenew()) return withApi(fn, true);
        throw new AuthNeeded();
      }
      if (err instanceof SheetError && err.status === 404 && session.sheetId) {
        await saveSession({ sheetId: '' }); // таблицю видалили — наступний connect знайде або створить нову
      }
      throw err;
    }
  }

  const h = {
    app,

    /** Підняти збережене: пошта, id таблиці, токен (якщо ще дійсний). Заздалегідь вантажить вхід Google. */
    async init() {
      session = { email: '', sheetId: '', ...(await getMeta('session')) };
      await restoreToken();
      loadGis().catch(() => {});
      return h.status();
    },

    /**
     * Поточний стан для інтерфейсу.
     * 1.13: held — скільки змін у черзі чекають оновлення застосунку (heldReason — чому);
     * storage — стан бази { access: 'full' | 'read' | 'none', reason };
     * writeBlockedBy — версія ядра, якої вимагає таблиця для запису ('' — запис дозволено).
     */
    async status() {
      const storage = await storageStatus();
      const base = {
        email: session.email,
        sheetId: session.sheetId,
        signedIn: !!validToken() || canRenew(),
        pending: 0,
        held: 0,
        heldReason: '',
        storage,
        writeBlockedBy: writeBlockedBy,
      };
      if (storage.access === 'none') return base;
      const q = await queueState(tabs);
      return { ...base, pending: await outboxCount(), held: q.held.length, heldReason: q.reason };
    },

    /** Увійти. Лише з обробника дотику. consent — показати екран дозволів ще раз. */
    async signIn({ consent = false } = {}) {
      const token = await getToken({ interactive: true, hint: session.email, consent, fetchFn });
      const email = await fetchEmail(token, fetchFn);
      if (session.email && email !== session.email) await saveSession({ sheetId: '' }); // інший акаунт — інша таблиця
      await saveSession({ email });
      return h.status();
    },

    /**
     * Тихе продовження входу (1.2). Токен Google живе годину, а відкрити вікно Google браузер
     * дозволяє лише після дотику. Тож на перший дотик, коли токен скоро сплине або вже сплив,
     * ядро саме просить новий: вікно Google з'являється на мить і закривається без питань
     * (акаунт підказуємо, дозволи вже дано). Працює, лише якщо людина колись уже входила.
     * onRenew викликається після вдалого продовження — зручно запустити синхронізацію.
     * Повертає функцію, що вимикає продовження.
     */
    keepSignedIn(onRenew = () => {}) {
      if (typeof document === 'undefined') return () => {};
      let busy = false;
      let pausedUntil = 0;
      const onTap = () => {
        if (busy || !session.email || canRenew() || needsConsent() || Date.now() < pausedUntil) return; // із сервером входу — без вікна або лише з кнопки
        if (tokenLeft() > RENEW_BEFORE) return;
        if (!window.google?.accounts?.oauth2) { loadGis().catch(() => {}); return; }
        busy = true;
        getToken({ interactive: true, hint: session.email, force: true, fetchFn })
          .then(() => onRenew(), () => { pausedUntil = Date.now() + RETRY_AFTER; })
          .finally(() => { busy = false; });
      };
      document.addEventListener('click', onTap, true);
      return () => document.removeEventListener('click', onTap, true);
    },

    /** Вийти й відкликати доступ. Черга лишається: відправиться після наступного входу. */
    async signOut() {
      await revokeToken();
      await saveSession({ email: '', sheetId: '' });
      return h.status();
    },

    /** Знайти таблицю «Господа» або створити її, потім доповнити вкладки до схеми. */
    async connect({ create = true } = {}) {
      await assertStorageWritable(); // інакше створили б таблицю чи колонки, а запам'ятати не змогли
      return withApi(async (api) => {
        let id = session.sheetId || (await api.find());
        let created = false;
        if (!id) {
          if (!create) return null;
          id = await api.create(tabs);
          created = true;
        }
        if (!created && !(await mayWrite(api, id))) {
          // Таблицю веде новіша версія: підключаємось лише для читання, вкладок і колонок не чіпаємо.
          await saveSession({ sheetId: id });
          return { id, created, addedTabs: [], addedCols: {}, writeBlockedBy };
        }
        const changes = created ? { addedTabs: Object.keys(tabs), addedCols: {} } : await api.ensureTabs(id, tabs);
        await saveSession({ sheetId: id, schema: schemaKey(id) });
        return { id, created, ...changes };
      });
    },

    /** Прочитати вкладки: { tab: [рядок, …] } (кожен рядок — об'єкт за заголовками, з _row). */
    async read(names) {
      const id = needSheet();
      const r = await withApi(async (api) => { await ensureSchema(api, id); return api.read(id, names); });
      return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.rows]));
    },

    /** Дописати рядок (через чергу). */
    append(tab, row) {
      checkTab(tab);
      return enqueue({ app, tab, kind: 'append', row });
    },

    /**
     * Оновити рядок за ключем або дописати новий (через чергу).
     * base (1.17) — значення змінених полів до зміни: якщо тим часом інший пристрій змінив цей рядок пізніше,
     * поля, яких він не чіпав, усе одно запишуться. Без base давніша зміна пропускається цілком.
     */
    upsert(tab, row, { key = 'id', base } = {}) {
      checkTab(tab);
      return enqueue({ app, tab, kind: 'upsert', key, row: { updatedAt: new Date().toISOString(), ...row }, ...(base ? { base } : {}) });
    },

    /**
     * Змінити поля в усіх рядках за умовою (через чергу): patch('ingredients', { name: 'Яйця' }, { productId }).
     * base, at (1.17) — значення полів до зміни і її час: якщо рядок відтоді змінив хтось інший
     * (updatedAt пізніший, а значення вже інше), його значення лишається.
     */
    patch(tab, where, fields, { base, at } = {}) {
      checkTab(tab);
      checkWhere(where);
      return enqueue({ app, tab, kind: 'patch', where, fields, ...(base && at ? { base, at } : {}) });
    },

    /** Прибрати всі рядки за умовою (через чергу): remove('steps', { recipeId }). */
    remove(tab, where) {
      checkTab(tab);
      checkWhere(where);
      return enqueue({ app, tab, kind: 'remove', where });
    },

    /**
     * Відправити чергу. Повертає { sent, skipped, held, heldReason }.
     * 1.13: якщо таблиця вимагає новішого ядра для запису — нічого не пише, черга лишається цілою,
     * кидає UpdateRequired (reason 'sheet-min-writer'). Записи, яких це ядро не знає, чекають (held).
     */
    async sync() {
      const id = needSheet();
      // База на пристрої новіша й незнайома — не відправляємо нічого: прибрати відправлене з черги
      // ми б не змогли, і ті самі зміни пішли б у таблицю вдруге.
      await assertStorageWritable();
      return withApi(async (api) => {
        if (!(await mayWrite(api, id))) throw writerBlocked(writeBlockedBy);
        await ensureSchema(api, id, { checked: true });
        return exclusive(() => flush(api, id, tabs));
      });
    },

    /**
     * Позначити в метаданих таблиці мінімальну версію ядра для запису. Ядра, старіші за неї
     * (починаючи з 1.13), перестануть писати в таблицю й попросять оновитися; 1.12.0 і старіші
     * позначки не знають. У PK-04 жоден застосунок цього не викликає: позначку ставить окремий
     * реліз, коли всі пристрої вже оновлено. Вимагати версію, новішу за власну, не можна.
     */
    async requireWriterVersion(version) {
      if (!isVersion(version)) throw new Error(`Версія має бути у вигляді 1.13.0, а не «${version}»`);
      if (compareVersions(version, VERSION) > 0) throw new Error(`Ядро ${VERSION} не може вимагати новішої версії ${version}`);
      const id = needSheet();
      await assertStorageWritable();
      return withApi(async (api) => {
        if (!(await mayWrite(api, id))) throw writerBlocked(writeBlockedBy);
        await api.setMinWriter(id, version);
        return version;
      });
    },

    /** Посилання на таблицю в Google Sheets. */
    sheetUrl() {
      return session.sheetId ? `https://docs.google.com/spreadsheets/d/${session.sheetId}/edit` : '';
    },
  };

  // 1.6: нова версія ядра сама доповнює таблицю новими колонками при першому читанні чи записі,
  // без повторного входу (раніше це робив лише connect після «Увійти»). Раз на версію й таблицю.
  const schemaKey = (id) => `${id}:${VERSION}:${Object.values(tabs).flat().length}`;
  async function ensureSchema(api, id, { checked = false } = {}) {
    if (session.schema === schemaKey(id)) return;
    // База на пристрої лише для читання: позначку «схему доповнено» нікуди записати — не чіпаємо таблицю.
    if ((await storageStatus()).access !== 'full') return;
    // Доповнення вкладок — теж запис у таблицю: лише коли таблиця дозволяє цій версії писати.
    if (!checked && !(await mayWrite(api, id))) return;
    await api.ensureTabs(id, tabs);
    await saveSession({ schema: schemaKey(id) });
  }

  // 1.13: позначка мінімальної версії ядра для запису (метадані таблиці). Читається перед кожним записом.
  let writeBlockedBy = '';
  async function mayWrite(api, id) {
    const r = await writerCheck(api, id, VERSION);
    writeBlockedBy = r.allowed ? '' : r.need;
    return r.allowed;
  }

  function needSheet() {
    if (!session.sheetId) throw new Error('Таблицю ще не підключено');
    return session.sheetId;
  }

  function checkWhere(where) {
    if (!where || !Object.keys(where).length) throw new Error('Потрібна умова: які рядки змінити');
  }

  function checkTab(tab) {
    if (!tabs[tab]) throw new Error(`Невідома вкладка «${tab}»`);
  }

  return h;
}
