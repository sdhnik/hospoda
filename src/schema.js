// Вкладки таблиці «Господа». Колонки читаються й пишуться за заголовками, тож порядок у таблиці
// може бути будь-яким. Схема лише доповнюється: ensureTabs додає відсутні вкладки й колонки
// в кінець і ніколи нічого не видаляє й не перейменовує.
//
// Назви вкладок Комори й Печі ті самі, що в нинішній таблиці на Apps Script, щоб міграція
// (етап 2) була простим копіюванням. Хто пише вкладку — у коментарі: інші її лише читають.

export const TABS = {
  // Комора
  products: [
    'id', 'name', 'icon', 'packType', 'packSize', 'unit', 'daysPerPack', 'perWeek', 'storage',
    'shelfLifeDays', 'archived', 'deleted', 'updatedAt', 'pantry',
    // етап 3: етикетки
    'barcode', 'kcal100', 'protein100', 'carbs100', 'fat100', 'nutritionSource',
    'gramsPerPiece', // вага штуки для штучного (pcs): Піч рахує калорії, Комора — грами з рецептів у штуки
    'nameEn', 'nameEl', // назви для магазину (англійська, грецька); порожньо — Комора бере зі словника
    'outsideRecipes', // 1.7: купую й поза рецептами — Комора лишає товар у списку, навіть коли його страв немає в меню тижня
    // 1.8: «купую й одразу з'їдаю» — дні тижня ISO через кому (6 = субота); порожньо — звичайний запас
    'buyDays',
    // 1.8: етикетка кожного штрихкоду (різні марки), JSON { код: { name, kcal100, protein100, carbs100, fat100, packSize } };
    // codeNow — марка, яку купили останньою: її цифри стоять у kcal100…fat100 товару, тож Піч і Безмін нічого не міняють
    'codeLabels', 'codeNow',
    'aisle', // 1.9: відділ магазину (produce, bread, meat, dairy, frozen, grocery, spices, sweet, drink, home, other); порожньо — Комора бере за іконкою
    // 1.10: для генератора меню (швидкопсувне — рівно на тиждень)
    'openDays', // скільки днів живе відкрита упаковка (кокосове молоко 3, томати в банці 4); порожньо — як shelfLifeDays
    'freezable', // залишок можна заморозити (м'ясо, риба, хліб): true / порожньо
  ],
  events: ['id', 'date', 'productId', 'type', 'value', 'createdAt', 'seq', 'by'], // Комора, лише дописується

  // Піч
  recipes: [
    'id', 'name', 'category', 'icon', 'stages', 'days', 'active', 'updatedAt',
    // етап 5: дані для генератора
    'slot', 'effort', 'family', 'minDaysBetween', 'rating',
  ],
  ingredients: ['recipeId', 'stage', 'order', 'productId', 'name', 'qty', 'note', 'grams', 'optional', 'role', 'scalable'],
  steps: ['recipeId', 'stage', 'order', 'text', 'tip', 'group', 'timerSec', 'timerLabel', 'kind', 'items'],
  sets: ['id', 'name', 'items', 'days', 'createdAt', 'updatedAt', 'deletedAt'],
  cooklog: ['id', 'at', 'recipeId', 'setId', 'missing', 'used', 'portion', 'rating',
    'kcal', 'protein'], // лише дописується; 1.6: калорії й білок страви (г), рахує Піч з етикеток Комори
  substitutions: ['id', 'fromProductId', 'toProductId', 'ratio', 'scope', 'allowed', 'updatedAt'],
  mealPlan: ['id', 'date', 'slot', 'recipeId', 'portion', 'status', 'locked', 'updatedAt'],
  buyRequests: ['id', 'productId', 'qty', 'reason', 'forWeek', 'status', 'createdAt', 'updatedAt', // пише Піч, статус — Комора
    'need'], // 1.11: потреба плану на тиждень (одиниці Комори); qty — скільки докупити до запасу на час розрахунку
  // 1.12: заморожені залишки — пише Піч («Заморозив»), Комора читає. grams — скільки пішло в морозилку,
  // date — коли; status frozen / thrown (викинули). Що з морозилки приготували — видно з cooklog.
  freezer: ['id', 'productId', 'grams', 'date', 'status', 'createdAt', 'updatedAt'],

  // Безмін
  weights: ['id', 'date', 'kg', 'snackYesterday', 'createdAt'],
  trainingWeek: ['id', 'weekday', 'load', 'updatedAt'],
  trainingOverrides: ['id', 'date', 'load', 'updatedAt'],
  dietTarget: ['id', 'weekStart', 'targetKcalDay', 'proteinMinG', 'loadBonus', 'phase', 'goalKg', 'ratePctWeek', 'updatedAt'],

  // Ядро
  settings: ['id', 'value', 'updatedAt'],
};

/** Вкладки як масив { name, cols } у сталому порядку. */
export const tabList = (tabs = TABS) => Object.entries(tabs).map(([name, cols]) => ({ name, cols }));
