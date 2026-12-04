import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));

// Тестова сторінка ядра: https://sdhnik.github.io/hospoda/dev/
// Сама бібліотека не збирається — застосунки вбудовують src/ у свою збірку.
export default defineConfig({
  root: 'dev',
  base: '/hospoda/dev/',
  build: {
    outDir: '../_site/dev',
    emptyOutDir: true,
    target: 'es2020',
    minify: true,
  },
  test: {
    root: here,
    environment: 'node',
  },
});
