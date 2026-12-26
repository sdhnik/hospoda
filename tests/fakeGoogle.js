// Імітація Google Drive + Sheets API для тестів: таблиці як масиви рядків (перший — заголовки).
import { vi } from 'vitest';

const letterToNum = (s) => [...s].reduce((n, c) => n * 26 + (c.charCodeAt(0) - 64), 0);

/** 'products'!B1:D1 → { tab, c1, r1, c2, r2 } (1-based; рядок або колонка можуть бути відсутні). */
export function parseRange(raw) {
  const s = decodeURIComponent(raw);
  const m = s.match(/^'?(.*?)'?!(.*)$/);
  const tab = m[1].replace(/''/g, "'");
  const [a, b = a] = m[2].split(':');
  const part = (x) => {
    const mm = x.match(/^([A-Z]*)(\d*)$/);
    return { c: mm[1] ? letterToNum(mm[1]) : null, r: mm[2] ? Number(mm[2]) : null };
  };
  const p1 = part(a);
  const p2 = part(b);
  return { tab, c1: p1.c ?? 1, r1: p1.r ?? 1, c2: p2.c ?? 702, r2: p2.r ?? 1e6 };
}

export function fakeGoogle({ token = 't1', email = 'me@gmail.com' } = {}) {
  const g = { files: [], calls: [], offline: false };
  const json = (o, status = 200) => ({ ok: status < 300, status, json: async () => o });
  const file = (id) => g.files.find((f) => f.id === id);

  const slice = (grid, { r1, r2, c1, c2 }) => {
    const out = [];
    for (let r = r1; r <= Math.min(r2, grid.rows.length); r++) {
      const row = (grid.rows[r - 1] || []).slice(c1 - 1, c2);
      while (row.length && (row[row.length - 1] === '' || row[row.length - 1] === undefined)) row.pop();
      out.push(row);
    }
    while (out.length && !out[out.length - 1].length) out.pop();
    return out;
  };
  const write = (grid, { r1, c1 }, values) => {
    values.forEach((row, i) => {
      const target = (grid.rows[r1 - 1 + i] ||= []);
      row.forEach((v, j) => {
        if (c1 + j > grid.cols) throw new Error(`grid too narrow: ${grid.cols} < ${c1 + j}`);
        target[c1 - 1 + j] = v;
      });
    });
  };

  g.fetch = vi.fn(async (url, opts = {}) => {
    g.calls.push({ url, method: opts.method || 'GET' });
    if (g.offline) throw new TypeError('Failed to fetch');
    if (opts.headers?.Authorization !== `Bearer ${token}`) return json({}, 401);
    const u = new URL(url);
    const body = opts.body ? JSON.parse(opts.body) : null;

    if (u.pathname === '/oauth2/v3/userinfo') return json({ email });

    if (u.hostname === 'www.googleapis.com' && u.pathname === '/drive/v3/files') {
      const q = u.searchParams.get('q');
      const [, key, value] = q.match(/key='(.*?)' and value='(.*?)'/);
      return json({ files: g.files.filter((f) => !f.trashed && f.appProperties?.[key] === value).map(({ id, title }) => ({ id, name: title })) });
    }
    if (u.pathname.startsWith('/drive/v3/files/')) {
      const f = file(u.pathname.split('/').pop());
      if (!f) return json({}, 404);
      Object.assign(f, body);
      return json({ id: f.id });
    }

    if (u.pathname === '/v4/spreadsheets' && opts.method === 'POST') {
      const id = `s${g.files.length + 1}`;
      const sheets = body.sheets.map((s, i) => ({
        sheetId: i,
        title: s.properties.title,
        cols: s.properties.gridProperties.columnCount,
        rows: [s.data[0].rowData[0].values.map((v) => v.userEnteredValue.stringValue)],
      }));
      g.files.push({ id, title: body.properties.title, sheets });
      return json({ spreadsheetId: id });
    }

    const m = u.pathname.match(/^\/v4\/spreadsheets\/([^/:]+)(.*)$/);
    if (!m) return json({}, 400);
    const f = file(m[1]);
    if (!f || f.trashed) return json({}, 404);
    const rest = m[2];
    const grid = (tab) => f.sheets.find((s) => s.title === tab);

    if (rest === '' && (opts.method || 'GET') === 'GET' && (u.searchParams.get('fields') || '').startsWith('developerMetadata')) {
      return json({ developerMetadata: (f.meta || []).map((x) => ({ ...x })) });
    }
    if (rest === '' && (opts.method || 'GET') === 'GET') {
      return json({ sheets: f.sheets.map((s) => ({ properties: { sheetId: s.sheetId, title: s.title, gridProperties: { columnCount: s.cols } } })) });
    }
    if (rest === ':batchUpdate') {
      for (const r of body.requests) {
        if (r.addSheet) {
          const p = r.addSheet.properties;
          f.sheets.push({ sheetId: f.sheets.length, title: p.title, cols: p.gridProperties.columnCount, rows: [] });
        }
        if (r.createDeveloperMetadata) {
          f.meta ||= [];
          f.meta.push({ metadataId: f.meta.length + 1, ...r.createDeveloperMetadata.developerMetadata });
        }
        if (r.updateDeveloperMetadata) {
          const mid = r.updateDeveloperMetadata.dataFilters[0].developerMetadataLookup.metadataId;
          Object.assign(f.meta.find((x) => x.metadataId === mid), r.updateDeveloperMetadata.developerMetadata);
        }
        if (r.appendDimension) f.sheets.find((s) => s.sheetId === r.appendDimension.sheetId).cols += r.appendDimension.length;
        if (r.deleteDimension) {
          const { sheetId, startIndex, endIndex } = r.deleteDimension.range;
          f.sheets.find((s) => s.sheetId === sheetId).rows.splice(startIndex, endIndex - startIndex);
        }
      }
      return json({});
    }
    if (rest === '/values:batchGet') {
      const ranges = u.searchParams.getAll('ranges').map(parseRange);
      for (const r of ranges) if (!grid(r.tab)) return json({}, 400);
      return json({ valueRanges: ranges.map((r) => ({ values: slice(grid(r.tab), r) })) });
    }
    if (rest === '/values:batchUpdate') {
      for (const d of body.data) {
        const r = parseRange(d.range);
        write(grid(r.tab), r, d.values);
      }
      return json({});
    }
    const ap = rest.match(/^\/values\/(.+):append$/);
    if (ap) {
      const r = parseRange(ap[1]);
      const gr = grid(r.tab);
      let last = gr.rows.length;
      while (last > 0 && !(gr.rows[last - 1] || []).some((v) => v !== '' && v !== undefined)) last--;
      write(gr, { r1: last + 1, c1: 1 }, body.values);
      return json({});
    }
    return json({}, 400);
  });

  /** Рядки вкладки як об'єкти, без порожніх, як їх бачать застосунки (для перевірок). */
  g.table = (id, tab) => {
    const s = file(id).sheets.find((x) => x.title === tab);
    const [h, ...rows] = s.rows;
    return rows.filter((r) => r.some((v) => v !== '' && v !== undefined)).map((r) => Object.fromEntries(h.map((k, i) => [k, r[i] ?? ''])));
  };
  /** Позначка в метаданих таблиці (для перевірок і підготовки тестів). */
  g.setMeta = (id, key, value) => {
    const f = file(id);
    f.meta ||= [];
    const m = f.meta.find((x) => x.metadataKey === key);
    if (m) m.metadataValue = value;
    else f.meta.push({ metadataId: f.meta.length + 1, metadataKey: key, metadataValue: value, location: { spreadsheet: true }, visibility: 'DOCUMENT' });
  };
  g.meta = (id) => file(id).meta || [];
  /** Скільки запитів змінювали дані (не GET). */
  g.writes = () => g.calls.filter((c) => c.method !== 'GET').length;
  g.header = (id, tab) => file(id).sheets.find((x) => x.title === tab).rows[0];
  return g;
}
