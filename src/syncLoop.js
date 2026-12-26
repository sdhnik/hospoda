// Коли запускати синхронізацію. Одночасно йде лише одна; прохання, що надійшло під час неї, не губиться:
// після неї йде ще одна. Після помилки зв'язку пробуємо знову самі, щоразу рідше.

const RETRY = [30000, 120000, 300000];

/** run(manual) → true — вийшло; false — помилка, варто повторити; null — повторювати немає сенсу (немає входу чи таблиці). */
export function createSyncLoop({ run, retry = RETRY }) {
  let running = null;
  let again = false;
  let manualNext = false;
  let failures = 0;
  let timer = null;

  async function loop(manual) {
    let result;
    let m = manual;
    do {
      again = false;
      manualNext = false;
      result = await run(m);
      m = manualNext;
    } while (again && result);
    if (result === false) {
      timer = setTimeout(() => request(), retry[Math.min(failures, retry.length - 1)]);
      failures++;
    } else failures = 0;
    return result;
  }

  function request(manual = false) {
    if (running) {
      again = true;
      manualNext ||= manual;
      return running;
    }
    clearTimeout(timer);
    running = loop(manual).finally(() => { running = null; });
    return running;
  }

  return { request, stop: () => clearTimeout(timer) };
}
