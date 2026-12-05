// Проєкт Google Cloud «Hospoda» (hospoda-516714). Ці значення не секретні: їх видно в коді
// будь-якого сайту, а захищені вони прив'язкою до адреси sdhnik.github.io у налаштуваннях проєкту.
export const GOOGLE = {
  clientId: '386815180102-iap2ggg4vh3rgdc8uijethfmh55n4t4k.apps.googleusercontent.com',
};

// Сервер входу (auth/worker.js на Cloudflare): постійний вхід без вікон. Порожньо — вхід лише на годину.
export const AUTH_SERVER = 'https://hospoda-auth.sdhnik.workers.dev';

// Лише те, що описано в політиці конфіденційності (site/privacy.html).
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const SCOPES = [DRIVE_SCOPE, 'openid', 'email'].join(' ');

// Таблиця на Drive користувача. Знаходимо її за позначкою, а не за назвою: назву людина може змінити.
export const SPREADSHEET_TITLE = 'Господа';
export const MARK = { key: 'hospoda', value: '1' };

// Спільна база в браузері: усі застосунки живуть на одному origin sdhnik.github.io,
// тож вхід і таблиця одні на всіх — увійшли в Коморі, і Піч уже знає, де дані.
export const DB_NAME = 'hospoda';
