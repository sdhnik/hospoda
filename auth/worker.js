// Сервер входу Господи (Cloudflare Worker). Тримає лише client secret Google, нічого не зберігає.
//
//   POST /exchange { code }  → код зі вікна Google → { access_token, expires_in, scope, email, rt }
//   POST /refresh  { rt }    → новий токен доступу без вікон → { access_token, expires_in }
//
// rt — ключ оновлення Google, зашифрований AES-GCM ключем, виведеним із client secret.
// Він лежить у браузері користувача; без цього сервера (і секрету) він нічого не відкриває.
// Запити приймаються лише з сайтів Господи й лише з заголовком X-Requested-With (захист від CSRF).

const ORIGINS = ['https://sdhnik.github.io', 'http://localhost:5173'];
const CLIENT_ID = '386815180102-iap2ggg4vh3rgdc8uijethfmh55n4t4k.apps.googleusercontent.com';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function aesKey(secret) {
  const base = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('hospoda-rt'), info: enc.encode('v1') },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

export async function seal(secret, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(secret), enc.encode(text));
  return `v1.${b64u(iv)}.${b64u(ct)}`;
}

export async function open(secret, blob) {
  const [v, iv, ct] = String(blob).split('.');
  if (v !== 'v1' || !iv || !ct) throw new Error('bad rt');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64u(iv) }, await aesKey(secret), unb64u(ct));
  return new TextDecoder().decode(pt);
}

function emailFromIdToken(idToken) {
  try {
    const p = idToken.split('.')[1];
    return JSON.parse(new TextDecoder().decode(unb64u(p))).email || '';
  } catch { return ''; }
}

export default {
  async fetch(req, env, ctx, fetchFn = fetch) {
    const origin = req.headers.get('Origin') || '';
    const allowed = ORIGINS.includes(origin);
    const cors = allowed ? {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'POST',
      'Access-Control-Allow-Headers': 'Content-Type, X-Requested-With',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    } : {};
    const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...cors } });

    if (req.method === 'OPTIONS') return new Response(null, { status: allowed ? 204 : 403, headers: cors });
    const path = new URL(req.url).pathname;
    if (req.method === 'GET' && path === '/') return reply({ ok: true, service: 'hospoda-auth' });
    if (!allowed) return reply({ error: 'origin' }, 403);
    if (req.method !== 'POST' || !req.headers.get('X-Requested-With')) return reply({ error: 'bad_request' }, 400);
    if (!env.GOOGLE_CLIENT_SECRET) return reply({ error: 'not_configured' }, 500);

    let body;
    try { body = await req.json(); } catch { return reply({ error: 'bad_request' }, 400); }

    const google = (params) => fetchFn(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, ...params }),
    });

    if (path === '/exchange') {
      if (!body.code) return reply({ error: 'bad_request' }, 400);
      // Для вікна (popup) Google приймає redirect_uri «postmessage»; про всяк випадок пробуємо й origin.
      let res;
      for (const redirect_uri of ['postmessage', origin]) {
        res = await google({ grant_type: 'authorization_code', code: body.code, redirect_uri });
        if (res.ok) break;
        const err = await res.clone().json().catch(() => ({}));
        if (err.error !== 'redirect_uri_mismatch') break;
      }
      const t = await res.json().catch(() => ({}));
      if (!res.ok) return reply({ error: t.error || 'exchange_failed' }, 400);
      return reply({
        access_token: t.access_token,
        expires_in: t.expires_in,
        scope: t.scope || '',
        email: emailFromIdToken(t.id_token || ''),
        rt: t.refresh_token ? await seal(env.GOOGLE_CLIENT_SECRET, t.refresh_token) : null,
      });
    }

    if (path === '/refresh') {
      let rt;
      try { rt = await open(env.GOOGLE_CLIENT_SECRET, body.rt); } catch { return reply({ error: 'revoked' }, 401); }
      const res = await google({ grant_type: 'refresh_token', refresh_token: rt });
      const t = await res.json().catch(() => ({}));
      if (!res.ok) return reply({ error: t.error === 'invalid_grant' ? 'revoked' : (t.error || 'refresh_failed') }, t.error === 'invalid_grant' ? 401 : 502);
      return reply({ access_token: t.access_token, expires_in: t.expires_in, scope: t.scope || '' });
    }

    return reply({ error: 'not_found' }, 404);
  },
};
