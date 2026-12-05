// Вхід через Google Identity Services. Токен доступу живе ~1 годину й лежить у пам'яті та
// в спільній базі, тож усі застосунки Господи на цьому пристрої входять без питань.
//
// Постійний вхід (1.5): коли в config.js задано AUTH_SERVER, вікно Google видає не токен, а
// код; сервер входу (auth/worker.js) міняє його на токен і зашифрований ключ оновлення (rt).
// rt лежить у спільній базі, і коли токен спливає, ядро тихо бере новий у сервера — без вікон.
// Без сервера (або якщо ключ відкликали) — як раніше: вікно Google лише після дотику,
// а фонова синхронізація з простроченим токеном кидає AuthNeeded.

import { GOOGLE, SCOPES, DRIVE_SCOPE, AUTH_SERVER } from './config.js';
import { getMeta, setMeta } from './store.js';

export class AuthNeeded extends Error {
  constructor(message = 'Потрібно увійти в Google') { super(message); this.name = 'AuthNeeded'; }
}

let mem = null; // { token, expiresAt }
let gisPromise = null;
let inFlight = null; // запит у вікні Google, що вже відкрите
let authServer = AUTH_SERVER;
let rt = null;       // зашифрований ключ оновлення від сервера входу
let renewing = null; // тихе оновлення, що вже йде
const MARGIN = 60000; // токен, якому лишилась хвилина, уже не беремо

/** Завантажити скрипт Google заздалегідь: requestAccessToken має викликатись одразу після дотику. */
export function loadGis() {
  if (typeof window === 'undefined') return Promise.resolve(null);
  if (window.google?.accounts?.oauth2) return Promise.resolve(window.google);
  if (!gisPromise) {
    gisPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.onload = () => resolve(window.google);
      s.onerror = () => { gisPromise = null; reject(new Error('Не вдалося завантажити вхід Google. Перевірте інтернет')); };
      document.head.appendChild(s);
    });
  }
  return gisPromise;
}

/** Підняти збережений токен (при старті застосунку). */
export async function restoreToken() {
  const t = await getMeta('gtoken');
  if (t && t.expiresAt > Date.now() + MARGIN) mem = t;
  rt = authServer ? (await getMeta('grt')) || null : null;
  return !!validToken();
}

/** Чи можна взяти токен без вікна: є ключ оновлення й сервер входу. */
export const canRenew = () => !!(authServer && rt);

/** Сервер входу є, а ключа ще немає: перший вхід покаже екран згоди, тож лише з кнопки «Увійти». */
export const needsConsent = () => !!(authServer && !rt);

/** Для тестів і локальної перевірки: інша адреса сервера входу ('' — без сервера). */
export function setAuthServer(url) { authServer = url; }

async function server(path, body, fetchFn) {
  let res;
  try {
    res = await fetchFn(`${authServer}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XmlHttpRequest' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error('Немає зв\'язку з сервером входу');
  }
  const r = await res.json().catch(() => ({}));
  if (res.status === 401) return { revoked: true };
  if (!res.ok) throw new Error('Сервер входу не відповів');
  return r;
}

/**
 * Тихо взяти новий токен у сервера входу. null — ключа немає або його відкликали (тоді він забутий).
 * Мережеві збої кидають звичайну помилку: ключ лишається, спробуємо пізніше.
 */
export function renewToken(fetchFn = fetch) {
  if (!canRenew()) return Promise.resolve(null);
  if (!renewing) {
    renewing = (async () => {
      const r = await server('/refresh', { rt }, fetchFn);
      if (r.revoked) { rt = null; await setMeta('grt', null); return null; }
      await setToken(r.access_token, Number(r.expires_in) || 3600);
      return r.access_token;
    })().finally(() => { renewing = null; });
  }
  return renewing;
}

export const validToken = () => (mem && mem.expiresAt > Date.now() + MARGIN ? mem.token : null);

/** Скільки мс лишилось токену (0 — немає або прострочений). */
export const tokenLeft = () => (mem ? Math.max(0, mem.expiresAt - Date.now()) : 0);

/** Для тестів і для середовищ без Google: покласти токен напряму. */
export async function setToken(token, expiresInSec = 3600) {
  mem = { token, expiresAt: Date.now() + expiresInSec * 1000 };
  await setMeta('gtoken', mem);
}

/**
 * Токен доступу. interactive — лише з обробника дотику: може відкрити вікно Google.
 * hint — пошта, щоб Google не питав, який акаунт. consent — показати екран дозволів ще раз.
 * force — попросити новий токен, навіть якщо старий ще дійсний (продовження до того, як сплине).
 */
export function getToken({ interactive = false, hint = '', consent = false, force = false, fetchFn = fetch } = {}) {
  const t = !consent && !force && validToken();
  if (t) return Promise.resolve(t);
  if (!interactive) {
    return renewToken(fetchFn).then((tok) => { if (!tok) throw new AuthNeeded(); return tok; });
  }
  const google = typeof window !== 'undefined' ? window.google : null;
  if (!google?.accounts?.oauth2) {
    loadGis();
    return Promise.reject(new Error('Вхід Google ще завантажується, спробуйте за мить'));
  }
  // Дотик на «Увійти» може збігтися з тихим продовженням — одне вікно Google на двох.
  if (inFlight) return inFlight;
  inFlight = (authServer ? codeFlow(google, { hint, consent, fetchFn }) : new Promise((resolve, reject) => {
    const client = google.accounts.oauth2.initTokenClient({
      client_id: GOOGLE.clientId,
      scope: SCOPES,
      prompt: consent ? 'consent' : '',
      login_hint: hint || undefined,
      callback: async (r) => {
        if (r.error) { reject(new Error('Google не дав доступ')); return; }
        if (!google.accounts.oauth2.hasGrantedAllScopes(r, DRIVE_SCOPE)) {
          reject(new Error('Потрібен дозвіл на файли Google Drive, створені Господою. Увійдіть ще раз і залиште галочку'));
          return;
        }
        await setToken(r.access_token, Number(r.expires_in) || 3600);
        resolve(r.access_token);
      },
      error_callback: (e) => reject(new Error(
        e?.type === 'popup_closed' ? 'Вхід скасовано'
          : e?.type === 'popup_failed_to_open' ? 'Браузер заблокував вікно Google'
            : 'Не вдалося увійти',
      )),
    });
    client.requestAccessToken();
  })).finally(() => { inFlight = null; });
  return inFlight;
}

const popupError = (e) => new Error(
  e?.type === 'popup_closed' ? 'Вхід скасовано'
    : e?.type === 'popup_failed_to_open' ? 'Браузер заблокував вікно Google'
      : 'Не вдалося увійти',
);

/**
 * Вхід через сервер: вікно Google дає код, сервер міняє його на токен і ключ оновлення.
 * Екран дозволів показуємо, коли ключа ще немає: Google видає ключ лише разом зі згодою.
 */
function codeFlow(google, { hint, consent, fetchFn }) {
  return new Promise((resolve, reject) => {
    const client = google.accounts.oauth2.initCodeClient({
      client_id: GOOGLE.clientId,
      scope: SCOPES,
      ux_mode: 'popup',
      prompt: consent || !rt ? 'consent' : '',
      login_hint: hint || undefined,
      callback: async (r) => {
        if (r.error || !r.code) { reject(new Error('Google не дав доступ')); return; }
        if (!google.accounts.oauth2.hasGrantedAllScopes(r, DRIVE_SCOPE)) {
          reject(new Error('Потрібен дозвіл на файли Google Drive, створені Господою. Увійдіть ще раз і залиште галочку'));
          return;
        }
        try {
          const t = await server('/exchange', { code: r.code }, fetchFn);
          if (t.revoked || !t.access_token) throw new Error('Не вдалося увійти');
          await setToken(t.access_token, Number(t.expires_in) || 3600);
          if (t.rt) { rt = t.rt; await setMeta('grt', rt); }
          resolve(t.access_token);
        } catch (e) { reject(e); }
      },
      error_callback: (e) => reject(popupError(e)),
    });
    client.requestCode(); // у клієнта коду — requestCode, а не requestAccessToken
  });
}

/** Токен прострочено (Google відповів 401) — забути його. */
export async function dropToken() {
  mem = null;
  await setMeta('gtoken', null);
}

/** Вийти: відкликати доступ і забути токен. */
export async function revokeToken() {
  const t = mem?.token;
  await dropToken();
  rt = null;
  await setMeta('grt', null); // відкликання токена доступу відкликає й ключ оновлення
  if (t && typeof window !== 'undefined' && window.google?.accounts?.oauth2) window.google.accounts.oauth2.revoke(t, () => {});
}

/** Пошта користувача. */
export async function fetchEmail(token, fetchFn = fetch) {
  const res = await fetchFn('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 401) throw new AuthNeeded();
  if (!res.ok) throw new Error('Не вдалося отримати профіль Google');
  const p = await res.json();
  return p.email || '';
}
