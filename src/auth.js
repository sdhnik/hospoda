// Вхід через Google Identity Services: токен доступу на ~1 годину, без сервера (як у komora_v2).
// Токен лежить у пам'яті й у спільній базі, тож протягом години всі застосунки Господи
// на цьому пристрої входять без питань. Вікно Google відкривається лише після дотику
// користувача, тому фонова синхронізація з простроченим токеном не відкриває вікно,
// а кидає AuthNeeded — застосунок показує кнопку «Увійти».

import { GOOGLE, SCOPES, DRIVE_SCOPE } from './config.js';
import { getMeta, setMeta } from './store.js';

export class AuthNeeded extends Error {
  constructor(message = 'Потрібно увійти в Google') { super(message); this.name = 'AuthNeeded'; }
}

let mem = null; // { token, expiresAt }
let gisPromise = null;
let inFlight = null; // запит у вікні Google, що вже відкрите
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
  return !!validToken();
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
export function getToken({ interactive = false, hint = '', consent = false, force = false } = {}) {
  const t = !consent && !force && validToken();
  if (t) return Promise.resolve(t);
  if (!interactive) return Promise.reject(new AuthNeeded());
  const google = typeof window !== 'undefined' ? window.google : null;
  if (!google?.accounts?.oauth2) {
    loadGis();
    return Promise.reject(new Error('Вхід Google ще завантажується, спробуйте за мить'));
  }
  // Дотик на «Увійти» може збігтися з тихим продовженням — одне вікно Google на двох.
  if (inFlight) return inFlight;
  inFlight = new Promise((resolve, reject) => {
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
  }).finally(() => { inFlight = null; });
  return inFlight;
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
