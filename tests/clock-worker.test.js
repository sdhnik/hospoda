import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import clock, { dispatch, cyprusHour, DISPATCH_URL, MODE } from '../clock/worker.js';

const wait = async () => {};
const answers = (...statuses) => vi.fn(async () => {
  const s = statuses.shift();
  if (!s) throw new TypeError('network');
  return new Response(null, { status: s });
});

afterEach(() => vi.unstubAllGlobals());

describe('годинник автоменю', () => {
  it('запускає завдання Печі в режимі «За розкладом»', async () => {
    const f = answers(204);
    await dispatch('t', { fetchFn: f, wait });
    const [url, o] = f.mock.calls[0];
    expect(url).toBe(DISPATCH_URL);
    expect(o.headers.Authorization).toBe('Bearer t');
    expect(JSON.parse(o.body)).toEqual({ ref: 'main', inputs: { mode: MODE } });
  });

  it('повторює після збою мережі й 5xx', async () => {
    const f = answers(0, 502, 204);
    await dispatch('t', { fetchFn: f, wait });
    expect(f).toHaveBeenCalledTimes(3);
  });

  it('після трьох збоїв падає', async () => {
    const f = answers(503, 503, 503, 204);
    await expect(dispatch('t', { fetchFn: f, wait })).rejects.toThrow('HTTP 503');
    expect(f).toHaveBeenCalledTimes(3);
  });

  it('відмову ключа не повторює і ключа не показує', async () => {
    const f = answers(401);
    const e = await dispatch('secret-key', { fetchFn: f, wait }).catch((x) => x);
    expect(e.message).toMatch('HTTP 401');
    expect(e.message).not.toMatch('secret-key');
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('без ключа падає, нічого не надсилає', async () => {
    const f = answers(204);
    await expect(dispatch('', { fetchFn: f, wait })).rejects.toThrow('PICH_ACTIONS_TOKEN');
    expect(f).not.toHaveBeenCalled();
  });

  it('узимку й улітку працює з 6:02 до 21:02 за Кіпром', async () => {
    const cron = readFileSync(new URL('../clock/wrangler.toml', import.meta.url), 'utf8').match(/crons = \["(\d+) (\d+)-(\d+) \* \* \*"\]/);
    const [, min, from, to] = cron.map(Number);
    for (const day of ['2026-12-26', '2026-07-04']) {
      const f = vi.fn(async () => new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', f);
      const hours = [];
      for (let h = from; h <= to; h++) {
        const scheduledTime = Date.parse(`${day}T${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}:00Z`);
        f.mockClear();
        await clock.scheduled({ scheduledTime }, { PICH_ACTIONS_TOKEN: 't' });
        if (f.mock.calls.length) hours.push(cyprusHour(scheduledTime));
      }
      expect(hours, day).toEqual(Array.from({ length: 16 }, (_, i) => i + 6));
    }
  });
});
