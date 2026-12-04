import { createHospoda, AuthNeeded, VERSION, TABS } from '../src/index.js';

const h = createHospoda({ app: 'dev' });
const $ = (id) => document.getElementById(id);
const log = (msg, err = false) => {
  const line = `${new Date().toLocaleTimeString('uk-UA')}  ${msg}`;
  const pre = $('log');
  pre.innerHTML = `<span${err ? ' class="err"' : ''}>${line.replace(/</g, '&lt;')}</span>\n${pre.innerHTML}`;
};

async function render() {
  const s = await h.status();
  $('version').textContent = VERSION;
  $('who').textContent = s.signedIn ? s.email || 'увійшли' : s.email ? `${s.email} (вхід минув)` : 'не увійшли';
  $('sheet').innerHTML = s.sheetId ? `<a href="${h.sheetUrl()}" target="_blank" rel="noopener">відкрити в Google Sheets</a>` : 'не підключено';
  $('pending').textContent = String(s.pending);
  for (const id of ['connect', 'sync', 'read']) $(id).disabled = !s.signedIn;
  $('sync').disabled ||= !s.sheetId;
  $('read').disabled ||= !s.sheetId;
  $('signout').disabled = !s.email;
}

function action(id, fn) {
  $(id).addEventListener('click', async () => {
    $(id).disabled = true;
    try {
      await fn();
    } catch (err) {
      log(err instanceof AuthNeeded ? 'Потрібно увійти ще раз' : err.message || String(err), true);
    } finally {
      $(id).disabled = false;
      await render();
    }
  });
}

action('signin', async () => {
  const s = await h.signIn();
  log(`Увійшли як ${s.email}`);
});

action('connect', async () => {
  const r = await h.connect();
  if (r.created) log(`Створено таблицю «Господа» (${r.addedTabs.length} вкладок)`);
  else {
    const cols = Object.entries(r.addedCols).map(([t, c]) => `${t}: ${c.join(', ')}`);
    log(`Знайдено таблицю. Нові вкладки: ${r.addedTabs.join(', ') || 'немає'}. Нові колонки: ${cols.join('; ') || 'немає'}`);
  }
});

action('ping', async () => {
  await h.upsert('settings', { id: 'dev-ping', value: new Date().toISOString() });
  log('Зміну поставлено в чергу (settings → dev-ping). Тепер «Синхронізувати»');
});

action('sync', async () => {
  const r = await h.sync();
  log(`Відправлено: ${r.sent}, пропущено: ${r.skipped}`);
});

action('read', async () => {
  const data = await h.read(Object.keys(TABS));
  log(Object.entries(data).map(([t, rows]) => `${t}: ${rows.length}`).join(' · '));
});

action('signout', async () => {
  await h.signOut();
  log('Вийшли, доступ відкликано');
});

h.init().then(render, (err) => log(err.message, true));
