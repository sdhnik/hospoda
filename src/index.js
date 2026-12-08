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

import { TABS } from './schema.js';
import { sheetsApi, SheetError } from './sheets.js';
import { flush } from './outbox.js';
import { getMeta, setMeta, enqueue, outboxCount } from './store.js';
import { loadGis, restoreToken, validToken, tokenLeft, canRenew, needsConsent, renewToken, getToken, dropToken, revokeToken, fetchEmail, AuthNeeded } from './auth.js';

export { TABS, tabList } from './schema.js';
export { SheetError, sheetsApi, rowsToObjects, colLetter } from './sheets.js';
export { AuthNeeded, loadGis, setToken, setAuthServer } from './auth.js';
export { GOOGLE, SCOPES, SPREADSHEET_TITLE } from './config.js';
export const VERSION = '1.11.0';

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

    /** Поточний стан для інтерфейсу. */
    async status() {
      return {
        email: session.email,
        sheetId: session.sheetId,
        signedIn: !!validToken() || canRenew(),
        pending: await outboxCount(),
      };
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
      return withApi(async (api) => {
        let id = session.sheetId || (await api.find());
        let created = false;
        if (!id) {
          if (!create) return null;
          id = await api.create(tabs);
          created = true;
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

    /** Оновити рядок за ключем або дописати новий (через чергу). */
    upsert(tab, row, { key = 'id' } = {}) {
      checkTab(tab);
      return enqueue({ app, tab, kind: 'upsert', key, row: { updatedAt: new Date().toISOString(), ...row } });
    },

    /** Змінити поля в усіх рядках за умовою (через чергу): patch('ingredients', { name: 'Яйця' }, { productId }). */
    patch(tab, where, fields) {
      checkTab(tab);
      checkWhere(where);
      return enqueue({ app, tab, kind: 'patch', where, fields });
    },

    /** Видалити всі рядки за умовою (через чергу): remove('steps', { recipeId }). */
    remove(tab, where) {
      checkTab(tab);
      checkWhere(where);
      return enqueue({ app, tab, kind: 'remove', where });
    },

    /** Відправити чергу. Повертає { sent, skipped }. */
    async sync() {
      const id = needSheet();
      return withApi(async (api) => { await ensureSchema(api, id); return flush(api, id); });
    },

    /** Посилання на таблицю в Google Sheets. */
    sheetUrl() {
      return session.sheetId ? `https://docs.google.com/spreadsheets/d/${session.sheetId}/edit` : '';
    },
  };

  // 1.6: нова версія ядра сама доповнює таблицю новими колонками при першому читанні чи записі,
  // без повторного входу (раніше це робив лише connect після «Увійти»). Раз на версію й таблицю.
  const schemaKey = (id) => `${id}:${VERSION}:${Object.values(tabs).flat().length}`;
  async function ensureSchema(api, id) {
    if (session.schema === schemaKey(id)) return;
    await api.ensureTabs(id, tabs);
    await saveSession({ schema: schemaKey(id) });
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
