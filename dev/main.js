import { createHospoda, AuthNeeded, VERSION, TABS } from '../src/index.js';

const h = createHospoda({ app: 'dev' });
const $ = (id) => document.getElementById(id);
const log = (msg, err = false) => {
  const line = `${new Date().toLocaleTimeString('uk-UA')}  ${msg}`;
  const pre = $('log');
  // PK-03 (FAM-101): текст лише через textContent, без innerHTML. Новий рядок — зверху, як і раніше.
  const span = document.createElement('span');
  if (err) span.className = 'err';
  span.textContent = line;
  pre.prepend(span, '\n');
};

async function render() {
  const s = await h.status();
  $('version').textContent = VERSION;
  $('who').textContent = s.signedIn ? s.email || 'увійшли' : s.email ? `${s.email} (вхід минув)` : 'не увійшли';
  const sheet = $('sheet');
  if (s.sheetId) {
    const a = document.createElement('a');
    a.href = h.sheetUrl();
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = 'відкрити в Google Sheets';
    sheet.replaceChildren(a);
  } else {
    sheet.textContent = 'не підключено';
  }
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
