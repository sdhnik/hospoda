// Таблиця «Господа» в Google Drive користувача через Sheets і Drive API.
// Дозвіл drive.file: застосунок бачить лише файли, які створив сам.
// Усе пишеться як текст (RAW) і читається без форматування — дати й числа не перетворюються.

import { MARK, SPREADSHEET_TITLE } from './config.js';
import { tabList } from './schema.js';

const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';

// 1.13: мінімальна версія ядра, якій дозволено записувати в цю таблицю. Лежить у метаданих самої таблиці
// (developerMetadata, видимість DOCUMENT), тож її бачать і застосунки на телефоні й планшеті, і автоменю
// зі службовим акаунтом. Немає позначки — обмежень немає (усі таблиці до 1.13).
export const MIN_WRITER_KEY = 'hospoda.minWriterCore';
const DRIVE = 'https://www.googleapis.com/drive/v3/files';

export class SheetError extends Error {
  constructor(message, status = 0) { super(message); this.name = 'SheetError'; this.status = status; }
}

/** Номер колонки (з 1) → літери: 1 → A, 27 → AA. */
export function colLetter(n) {
  let s = '';
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
}

const range = (tab, a1) => `'${tab.replace(/'/g, "''")}'!${a1}`;
const enc = encodeURIComponent;

/** Значення клітинки: усе текстом, порожнє — порожній рядок. */
export const cell = (v) => (v === null || v === undefined ? '' : String(v));

/** Рядки аркуша (перший — заголовки) → об'єкти з номером рядка _row. Порожні рядки пропускаються. */
export function rowsToObjects(values = []) {
  const [header = [], ...rows] = values;
  const out = [];
  rows.forEach((row, i) => {
    if (!row.some((v) => v !== '' && v !== null && v !== undefined)) return;
    const obj = { _row: i + 2 };
    header.forEach((h, j) => { if (h) obj[h] = row[j] === undefined || row[j] === null ? '' : String(row[j]); });
    out.push(obj);
  });
  return { header: header.map(String), rows: out };
}

/** Об'єкт → рядок у порядку заголовків аркуша. */
export const objectToRow = (header, obj) => header.map((h) => cell(obj[h]));

/** Скільки чекати на відповідь Google. Без межі завислий запит зупинив би синхронізацію до перезапуску. */
const TIMEOUT_MS = 60000;

/** Змінені колонки → суміжні відрізки [з, до] (номери з 1); без cols — увесь рядок. */
function runs(header, cols) {
  if (!cols) return [[1, header.length]];
  const out = [];
  header.forEach((h, i) => {
    if (!cols.has(h)) return;
    const last = out[out.length - 1];
    if (last && last[1] === i) last[1] = i + 1;
    else out.push([i + 1, i + 1]);
  });
  return out;
}

/** Клієнт API з токеном. fetchFn підміняється в тестах. */
export function sheetsApi(token, fetchFn = fetch) {
  async function call(url, { method = 'GET', body } = {}) {
    let res;
    try {
      res = await fetchFn(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new SheetError('Немає зв’язку з Google');
    }
    if (res.status === 401) throw new SheetError('Потрібно увійти в Google', 401);
    if (res.status === 404) throw new SheetError('Таблицю «Господа» не знайдено в Google Drive', 404);
    if (res.status === 403) throw new SheetError('Немає доступу до таблиці', 403);
    if (!res.ok) throw new SheetError(`Google відповів помилкою ${res.status}`, res.status);
    if (res.status === 204) return null;
    return res.json().catch(() => { throw new SheetError('Немає зв’язку з Google'); }); // обрив посеред відповіді
  }

  async function minWriterEntries(id) {
    const r = await call(`${SHEETS}/${id}?fields=${enc('developerMetadata(metadataId,metadataKey,metadataValue)')}`);
    return (r.developerMetadata || []).filter((x) => x.metadataKey === MIN_WRITER_KEY);
  }

  const api = {
    /** Наша таблиця в Drive (найстаріша, якщо їх кілька) або null. */
    async find() {
      const q = `appProperties has { key='${MARK.key}' and value='${MARK.value}' } and trashed=false`;
      const r = await call(`${DRIVE}?${new URLSearchParams({ q, fields: 'files(id,name)', orderBy: 'createdTime', spaces: 'drive' })}`);
      return r.files?.[0]?.id ?? null;
    },

    /** Створити таблицю з усіма вкладками схеми й позначити її. Повертає id. */
    async create(tabs, title = SPREADSHEET_TITLE) {
      const sheet = ({ name, cols }) => ({
        properties: { title: name, gridProperties: { frozenRowCount: 1, columnCount: Math.max(cols.length, 1) } },
        data: [{
          startRow: 0,
          startColumn: 0,
          rowData: [{ values: cols.map((c) => ({ userEnteredValue: { stringValue: c }, userEnteredFormat: { textFormat: { bold: true } } })) }],
        }],
      });
      const r = await call(SHEETS, {
        method: 'POST',
        body: { properties: { title, locale: 'uk_UA' }, sheets: tabList(tabs).map(sheet) },
      });
      await call(`${DRIVE}/${r.spreadsheetId}?fields=id`, { method: 'PATCH', body: { appProperties: { [MARK.key]: MARK.value } } });
      return r.spreadsheetId;
    },

    /** Назви вкладок таблиці. */
    async tabNames(id) {
      const r = await call(`${SHEETS}/${id}?fields=${enc('sheets.properties(sheetId,title)')}`);
      return (r.sheets || []).map((s) => s.properties.title);
    },

    /**
     * Доповнити таблицю до схеми: додати відсутні вкладки й колонки (у кінець).
     * Нічого не видаляє. Повертає { addedTabs: [...], addedCols: { tab: [...] } }.
     */
    async ensureTabs(id, tabs) {
      const want = tabList(tabs);
      const have = new Set(await api.tabNames(id));
      const missing = want.filter((t) => !have.has(t.name));
      if (missing.length) {
        await call(`${SHEETS}/${id}:batchUpdate`, {
          method: 'POST',
          body: {
            requests: missing.map((t) => ({
              addSheet: { properties: { title: t.name, gridProperties: { frozenRowCount: 1, columnCount: Math.max(t.cols.length, 1) } } },
            })),
          },
        });
      }
      const headers = await api.headers(id, want.map((t) => t.name));
      const data = [];
      const addedCols = {};
      for (const t of want) {
        const head = headers[t.name] || [];
        const extra = t.cols.filter((c) => !head.includes(c));
        if (!extra.length) continue;
        addedCols[t.name] = extra;
        const from = head.length + 1;
        data.push({ range: range(t.name, `${colLetter(from)}1:${colLetter(from + extra.length - 1)}1`), values: [extra] });
      }
      if (data.length) {
        // Аркуш має вистачити колонок: додаємо з запасом, Google сам не розширює сітку.
        await api.widen(id, want.map((t) => ({ name: t.name, cols: (headers[t.name] || []).length + (addedCols[t.name]?.length || 0) })));
        await call(`${SHEETS}/${id}/values:batchUpdate`, { method: 'POST', body: { valueInputOption: 'RAW', data } });
      }
      return { addedTabs: missing.map((t) => t.name), addedCols };
    },

    /** Розширити сітку аркушів до потрібної кількості колонок. */
    async widen(id, need) {
      const r = await call(`${SHEETS}/${id}?fields=${enc('sheets.properties(sheetId,title,gridProperties.columnCount)')}`);
      const requests = [];
      for (const s of r.sheets || []) {
        const n = need.find((x) => x.name === s.properties.title)?.cols || 0;
        const has = s.properties.gridProperties?.columnCount || 0;
        if (n > has) requests.push({ appendDimension: { sheetId: s.properties.sheetId, dimension: 'COLUMNS', length: n - has } });
      }
      if (requests.length) await call(`${SHEETS}/${id}:batchUpdate`, { method: 'POST', body: { requests } });
    },

    /** Заголовки вкладок: { tab: [col, …] }. */
    async headers(id, names) {
      if (!names.length) return {};
      const qs = names.map((n) => `ranges=${enc(range(n, '1:1'))}`).join('&');
      const r = await call(`${SHEETS}/${id}/values:batchGet?${qs}&valueRenderOption=UNFORMATTED_VALUE`);
      return Object.fromEntries(names.map((n, i) => [n, (r.valueRanges?.[i]?.values?.[0] || []).map(String)]));
    },

    /** Прочитати вкладки повністю: { tab: { header, rows } }. */
    async read(id, names) {
      if (!names.length) return {};
      const qs = names.map((n) => `ranges=${enc(range(n, 'A1:ZZ'))}`).join('&');
      const r = await call(`${SHEETS}/${id}/values:batchGet?${qs}&valueRenderOption=UNFORMATTED_VALUE`);
      return Object.fromEntries(names.map((n, i) => [n, rowsToObjects(r.valueRanges?.[i]?.values)]));
    },

    /** Дописати рядки (об'єкти) в кінець вкладки в порядку її заголовків. */
    async append(id, tab, header, objects) {
      if (!objects.length) return;
      await call(`${SHEETS}/${id}/values/${enc(range(tab, `A1:${colLetter(header.length)}`))}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
        method: 'POST', body: { values: objects.map((o) => objectToRow(header, o)) },
      });
    },

    /**
     * Усі значення позначки мінімальної версії ядра для запису (метадані таблиці), обрізані від пробілів.
     * Google Sheets дозволяє кілька записів з одним ключем, тож повертаємо всі; [] — позначки немає.
     * Що з ними робити, вирішує gate.js.
     */
    async minWriterValues(id) {
      return (await minWriterEntries(id)).map((m) => String(m.metadataValue ?? '').trim());
    },

    /** Записати позначку: оновлює ВСІ записи з цим ключем (дублікати теж), а якщо їх немає — створює один. */
    async setMinWriter(id, value) {
      const v = String(value).trim();
      if (!/^\d+\.\d+\.\d+$/.test(v)) throw new Error(`Версія має бути у вигляді 1.13.0, а не «${value}»`);
      const found = await minWriterEntries(id);
      const requests = found.length
        ? found.map((m) => ({ updateDeveloperMetadata: { dataFilters: [{ developerMetadataLookup: { metadataId: m.metadataId } }], developerMetadata: { metadataValue: v }, fields: 'metadataValue' } }))
        : [{ createDeveloperMetadata: { developerMetadata: { metadataKey: MIN_WRITER_KEY, metadataValue: v, location: { spreadsheet: true }, visibility: 'DOCUMENT' } } }];
      await call(`${SHEETS}/${id}:batchUpdate`, { method: 'POST', body: { requests } });
    },

    /**
     * Спорожнити рядки за номерами (з 1, заголовок — 1). Самі рядки лишаються, тож номери решти не змінюються
     * й одночасний запис з іншого пристрою не потрапляє в сусідній рядок. Читання порожні рядки пропускає.
     */
    async clearRows(id, tab, header, rowNumbers) {
      await api.update(id, tab, header, [...new Set(rowNumbers)].map((row) => ({ row, obj: {} })));
    },

    /** Переписати рядки: updates — [{ row, obj, cols? }]. cols (Set назв) — лише ці колонки, решту не чіпати. */
    async update(id, tab, header, updates) {
      const data = updates.flatMap(({ row, obj, cols }) => runs(header, cols).map(([from, to]) => (
        { range: range(tab, `${colLetter(from)}${row}:${colLetter(to)}${row}`), values: [objectToRow(header, obj).slice(from - 1, to)] })));
      if (!data.length) return;
      await call(`${SHEETS}/${id}/values:batchUpdate`, {
        method: 'POST',
        body: { valueInputOption: 'RAW', data },
      });
    },
  };
  return api;
}
