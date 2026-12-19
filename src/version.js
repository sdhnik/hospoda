// Версія ядра (той самий номер, що в package.json і тегу). Окремим файлом, щоб черга могла
// позначати, яке ядро поставило зміну, без циклічного імпорту з index.js.
export const VERSION = '1.13.0';

/** Порівняти версії «1.13.0»: від'ємне — a старіша, 0 — однакові, додатне — a новіша. */
export function compareVersions(a, b) {
  const pa = String(a).split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

export const isVersion = (v) => /^\d+\.\d+\.\d+$/.test(String(v));
