// Годинник автоменю (Cloudflare Worker): щогодини з 6:02 до 21:02 за Кіпром запускає в sdhnik/pich завдання
// «Меню на тиждень». Розклад самого GitHub запізнюється на години, а запуск через API починається одразу.
//
// Чи пора складати меню, вирішує завдання (pich: src/core/shop.js, menuDue), тут цього правила немає.
// PICH_ACTIONS_TOKEN — fine-grained ключ GitHub: лише sdhnik/pich, лише Actions: write.

export const DISPATCH_URL = 'https://api.github.com/repos/sdhnik/pich/actions/workflows/auto-menu.yml/dispatches';
/** Режим запуску — слово в слово як у pich/.github/workflows/auto-menu.yml. */
export const MODE = 'За розкладом (пише, лише коли пора)';
const FROM = 6;
const TO = 21;
const PAUSES = [10_000, 30_000];

export const cyprusHour = (time) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Nicosia', hour: '2-digit', hourCycle: 'h23' }).format(time));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Запустити завдання. Збій мережі, 429 і 5xx — ще дві спроби; відмову ключа чи запиту повторювати марно. */
export async function dispatch(token, { fetchFn = fetch, wait = sleep } = {}) {
  if (!token) throw new Error('Немає секрету PICH_ACTIONS_TOKEN');
  for (let i = 0; ; i++) {
    let status = 0;
    try {
      const res = await fetchFn(DISPATCH_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'hospoda-clock',
        },
        body: JSON.stringify({ ref: 'main', inputs: { mode: MODE } }),
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) return;
      status = res.status;
    } catch { /* немає зв'язку або GitHub мовчить */ }
    const again = status === 0 || status === 429 || status >= 500;
    if (!again || i >= PAUSES.length) throw new Error(`GitHub не запустив автоменю: ${status ? `HTTP ${status}` : 'немає відповіді'}`);
    await wait(PAUSES[i]);
  }
}

export default {
  // Помилка летить далі: Cloudflare позначає такий запуск невдалим.
  async scheduled(event, env) {
    const hour = cyprusHour(event.scheduledTime);
    if (hour < FROM || hour > TO) return;
    await dispatch(env.PICH_ACTIONS_TOKEN);
  },
};
