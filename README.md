# Господа

Спільне ядро застосунків [Комора](https://github.com/sdhnik/komora), [Піч](https://github.com/sdhnik/pich) і [Безмін](https://github.com/sdhnik/bezmin), а також сторінки для екрана входу Google.

- **Ядро** (`src/`): вхід через Google, таблиця «Господа» на Drive користувача, черга змін без інтернету.
- **Сайт** (`site/`): головна, політика конфіденційності й умови використання — https://sdhnik.github.io/hospoda/
- **Перевірка ядра** (`dev/`): службова сторінка https://sdhnik.github.io/hospoda/dev/

Архітектура й етапи — у документі «Господа — архітектура».

## Підключення в застосунку

```bash
npm install github:sdhnik/hospoda#1.4.0
```

```js
import { createHospoda } from 'hospoda-core';

const h = createHospoda({ app: 'komora' });
await h.init();                 // при старті: вхід і таблиця з минулого разу
await h.signIn();               // лише з обробника дотику — відкриває вікно Google
await h.connect();              // знайти або створити таблицю «Господа», доповнити вкладки
const { products } = await h.read(['products']);   // рядки як об'єкти за заголовками
await h.upsert('products', { id, name });          // у чергу; updatedAt ставиться сам
await h.append('events', { id, date, productId, type });
await h.patch('ingredients', { name: 'Яйця' }, { productId });   // 1.1: усі рядки за умовою
await h.remove('steps', { recipeId });                           // 1.1: видалити рядки за умовою
await h.sync();                 // відправити чергу
h.keepSignedIn(() => sync());   // 1.2: тихе продовження входу на перший дотик
```

- Без входу або з простроченим токеном методи кидають `AuthNeeded` — покажіть кнопку «Увійти».
- Токен Google живе годину, а без сервера продовжити його у фоні неможливо: вікно Google браузер відкриває лише після дотику. `keepSignedIn(onRenew)` (1.2) ловить перший дотик, коли токену лишилось менше 10 хвилин або він сплив, і сам бере новий: вікно Google блимає й закривається без питань. Якщо вікно закрили — наступна спроба за 5 хвилин.
- Вхід і таблиця спільні для всіх застосунків на `sdhnik.github.io`: увійшли в одному — інші вже знають, де дані.
- Черга виконується по порядку: `remove`, а потім `append` того самого рецепта — це заміна.
- Застосунок оновлює ядро лише тоді, коли ви змінюєте тег у його `package.json`. Теги — без «v»: `1.0.0`, `1.1.0`…

## Таблиця

Вкладки й колонки — у [`src/schema.js`](src/schema.js). Колонки читаються й пишуться за заголовками, порядок довільний. Схема лише доповнюється: `connect()` додає відсутні вкладки й колонки в кінець і нічого не видаляє.

Таблицю знаходимо за позначкою `appProperties.hospoda = 1`, а не за назвою, тож її можна перейменувати. Дозвіл `drive.file`: застосунки бачать лише таблицю, яку створили самі.

## Google Cloud

Проєкт `hospoda-516714`, Client ID — у [`src/config.js`](src/config.js) (не секретний).

| Поле | Значення |
| --- | --- |
| Authorized JavaScript origins | `https://sdhnik.github.io`, `http://localhost:5173` |
| Scopes | `drive.file`, `openid`, `email` |
| Home page | https://sdhnik.github.io/hospoda/ |
| Privacy policy | https://sdhnik.github.io/hospoda/privacy.html |
| Terms of service | https://sdhnik.github.io/hospoda/terms.html |

Якщо ядро почне робити з даними щось нове — оновіть `site/privacy.html` у тому ж коміті.

## Сервер входу (постійний вхід)

`auth/worker.js` — Cloudflare Worker, що міняє код зі вікна Google на токен і зашифрований ключ оновлення, а потім видає нові токени без вікон. Нічого не зберігає; секрет — лише `GOOGLE_CLIENT_SECRET`. Публікується з `.github/workflows/auth.yml` за секретами репозиторію `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `GOOGLE_CLIENT_SECRET`. Ядро вмикає його, коли в `src/config.js` задано `AUTH_SERVER`; без нього вхід, як і раніше, на годину з тихим продовженням (`keepSignedIn`).

Щоб ключ оновлення не спливав за 7 днів, застосунок у Google Cloud має бути в режимі **In production** (OAuth consent screen → Audience → Publish app).

## Розробка

```bash
npm install
npm test          # тести ядра (імітація Google API)
npm run dev       # сторінка перевірки на http://localhost:5173/hospoda/dev/
npm run build     # сайт + сторінка перевірки в _site/
```

Кожен пуш у `main`: тести → збірка → GitHub Pages (**Settings → Pages → Source: GitHub Actions**).

## Стан

- [x] Етап 1 — ядро: вхід, таблиця з усіма вкладками, читання за заголовками, черга змін
- [x] Етап 2 — міграція Комори й Печі на ядро (4 грудня 2026)
