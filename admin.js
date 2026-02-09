require('dotenv').config();

// admin.js — Telegram-бот для управления FunPay ботом (ULTIMATE EDITION)
const TelegramBot = require('node-telegram-bot-api');
const Database = require('better-sqlite3');
const axios = require('axios');

// ══════════════════════════════════════════════════════════════
// НАСТРОЙКИ
// ══════════════════════════════════════════════════════════════
const CFG = {
  TG_TOKEN: process.env.TG_TOKEN,
  ADMIN_IDS: process.env.ADMIN_IDS.split(',').map(Number),
  TWIBOOST_KEY: process.env.TWIBOOST_KEY,
  DB_PATH: process.env.DB_PATH || './bot.sqlite',
  LOW_BALANCE_WARN: Number(process.env.LOW_BALANCE_WARN) || 300,
  CRITICAL_BALANCE: Number(process.env.CRITICAL_BALANCE) || 100,
  MONITOR_INTERVAL: Number(process.env.MONITOR_INTERVAL) || 5,
  BOT_VERSION: '2.1.0',
};

const START_TIME = Date.now();

// ══════════════════════════════════════════════════════════════
// БД
// ══════════════════════════════════════════════════════════════
const db = new Database(CFG.DB_PATH, { readonly: false });
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS finances (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fp_order_id TEXT,
    tw_order_id TEXT,
    product TEXT,
    quantity INTEGER DEFAULT 0,
    sell_price REAL DEFAULT 0,
    cost_price REAL DEFAULT 0,
    profit REAL DEFAULT 0,
    margin REAL DEFAULT 0,
    currency TEXT DEFAULT 'RUB',
    created_at INTEGER DEFAULT (unixepoch()),
    status TEXT DEFAULT 'pending'
  );
  CREATE TABLE IF NOT EXISTS daily_stats (
    date TEXT PRIMARY KEY,
    orders_count INTEGER DEFAULT 0,
    revenue REAL DEFAULT 0,
    costs REAL DEFAULT 0,
    profit REAL DEFAULT 0,
    avg_margin REAL DEFAULT 0,
    updated_at INTEGER DEFAULT (unixepoch())
  );
  CREATE TABLE IF NOT EXISTS bot_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    level TEXT DEFAULT 'info',
    message TEXT,
    created_at INTEGER DEFAULT (unixepoch())
  );
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  );
`);

const Q = {
  activeSessions:   db.prepare('SELECT * FROM sessions'),
  doneCount:        db.prepare('SELECT COUNT(*) as c FROM done_orders'),
  knownCount:       db.prepare('SELECT COUNT(*) as c FROM known_orders'),
  queuePending:     db.prepare("SELECT * FROM order_queue WHERE status='pending' ORDER BY created_at ASC"),
  queueAll:         db.prepare('SELECT * FROM order_queue ORDER BY created_at DESC LIMIT 30'),
  activeTw:         db.prepare("SELECT * FROM active_tw_orders WHERE status='processing'"),
  allTw:            db.prepare('SELECT * FROM active_tw_orders ORDER BY created_at DESC LIMIT 30'),
  completedTw:      db.prepare("SELECT * FROM active_tw_orders WHERE status='completed'"),
  sessionByNode:    db.prepare('SELECT * FROM sessions WHERE node_id=?'),
  delSession:       db.prepare('DELETE FROM sessions WHERE node_id=?'),
  delAllSessions:   db.prepare('DELETE FROM sessions'),
  clearQueue:       db.prepare("UPDATE order_queue SET status='canceled' WHERE status='pending'"),
  addFinance:       db.prepare('INSERT INTO finances (fp_order_id,tw_order_id,product,quantity,sell_price,cost_price,profit,margin,status) VALUES (?,?,?,?,?,?,?,?,?)'),
  financesAll:      db.prepare('SELECT * FROM finances ORDER BY created_at DESC'),
  financesLast:     db.prepare('SELECT * FROM finances ORDER BY created_at DESC LIMIT 20'),
  totalRevenue:     db.prepare("SELECT COALESCE(SUM(sell_price),0) as total FROM finances WHERE status='completed'"),
  totalCosts:       db.prepare("SELECT COALESCE(SUM(cost_price),0) as total FROM finances WHERE status='completed'"),
  totalProfit:      db.prepare("SELECT COALESCE(SUM(profit),0) as total FROM finances WHERE status='completed'"),
  todayRevenue:     db.prepare("SELECT COALESCE(SUM(sell_price),0) as total FROM finances WHERE status='completed' AND created_at >= unixepoch('now','start of day')"),
  todayCosts:       db.prepare("SELECT COALESCE(SUM(cost_price),0) as total FROM finances WHERE status='completed' AND created_at >= unixepoch('now','start of day')"),
  todayProfit:      db.prepare("SELECT COALESCE(SUM(profit),0) as total FROM finances WHERE status='completed' AND created_at >= unixepoch('now','start of day')"),
  todayCount:       db.prepare("SELECT COUNT(*) as c FROM finances WHERE created_at >= unixepoch('now','start of day')"),
  weekRevenue:      db.prepare("SELECT COALESCE(SUM(sell_price),0) as total FROM finances WHERE status='completed' AND created_at >= unixepoch('now','-7 days')"),
  weekCosts:        db.prepare("SELECT COALESCE(SUM(cost_price),0) as total FROM finances WHERE status='completed' AND created_at >= unixepoch('now','-7 days')"),
  weekProfit:       db.prepare("SELECT COALESCE(SUM(profit),0) as total FROM finances WHERE status='completed' AND created_at >= unixepoch('now','-7 days')"),
  weekCount:        db.prepare("SELECT COUNT(*) as c FROM finances WHERE created_at >= unixepoch('now','-7 days')"),
  monthRevenue:     db.prepare("SELECT COALESCE(SUM(sell_price),0) as total FROM finances WHERE status='completed' AND created_at >= unixepoch('now','-30 days')"),
  monthCosts:       db.prepare("SELECT COALESCE(SUM(cost_price),0) as total FROM finances WHERE status='completed' AND created_at >= unixepoch('now','-30 days')"),
  monthProfit:      db.prepare("SELECT COALESCE(SUM(profit),0) as total FROM finances WHERE status='completed' AND created_at >= unixepoch('now','-30 days')"),
  monthCount:       db.prepare("SELECT COUNT(*) as c FROM finances WHERE created_at >= unixepoch('now','-30 days')"),
  avgMargin:        db.prepare("SELECT COALESCE(AVG(margin),0) as avg FROM finances WHERE status='completed' AND margin > 0"),
  topProducts:      db.prepare("SELECT product, COUNT(*) as cnt, SUM(profit) as total_profit, AVG(margin) as avg_margin FROM finances WHERE status='completed' GROUP BY product ORDER BY total_profit DESC LIMIT 10"),
  addLog:           db.prepare('INSERT INTO bot_log (level, message) VALUES (?, ?)'),
  lastLogs:         db.prepare('SELECT * FROM bot_log ORDER BY created_at DESC LIMIT 20'),
  getSetting:       db.prepare('SELECT value FROM settings WHERE key=?'),
  setSetting:       db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)'),
  doneRecent:       db.prepare('SELECT * FROM done_orders ORDER BY rowid DESC LIMIT 20'),
};

// ══════════════════════════════════════════════════════════════
// TWIBOOST API
// ══════════════════════════════════════════════════════════════
const twClient = axios.create({ baseURL: 'https://twiboost.com/api/v2', timeout: 15000 });

async function twRequest(params) {
  params.key = CFG.TWIBOOST_KEY;
  try {
    const { data } = await twClient.post('', new URLSearchParams(params).toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    if (typeof data === 'string') try { return JSON.parse(data); } catch { return { error: data }; }
    return data;
  } catch (e) { return { error: e.message }; }
}

async function getBalance() {
  const r = await twRequest({ action: 'balance' });
  const usd = parseFloat(r.balance) || 0;
  return { usd, rub: usd * CFG.USD_TO_RUB };
}

async function getTwStatus(orderId) {
  return twRequest({ action: 'status', order: String(orderId) });
}

// ══════════════════════════════════════════════════════════════
// TELEGRAM BOT
// ══════════════════════════════════════════════════════════════
const bot = new TelegramBot(CFG.TG_TOKEN, { polling: true });

function isAdmin(msg) { return CFG.ADMIN_IDS.includes(msg.from.id); }
function isAdminCb(cb) { return CFG.ADMIN_IDS.includes(cb.from.id); }

// ══════════════════════════════════════════════════════════════
// ФОРМАТИРОВАНИЕ
// ══════════════════════════════════════════════════════════════
function esc(text) {
  if (text === null || text === undefined) return '';
  return String(text).replace(/[_*\[\]()~`>#+=|{}.!\\-]/g, '\\$&');
}

function formatDate(ts) {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', hour12: false });
}

function formatDuration(seconds) {
  if (seconds < 0) seconds = 0;
  if (seconds < 60) return seconds + 's';
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's';
  var h = Math.floor(seconds / 3600);
  var m = Math.floor((seconds % 3600) / 60);
  return m > 0 ? h + 'h ' + m + 'm' : h + 'h';
}

function formatMoney(amount, currency) {
  if (!currency) currency = 'RUB';
  if (!amount && amount !== 0) return '0 ' + currency;
  return Number(amount).toFixed(2) + ' ' + currency;
}

function formatPercent(value) {
  if (!value && value !== 0) return '0%';
  return Number(value).toFixed(1) + '%';
}

function progressBar(current, max, length) {
  if (!length) length = 10;
  if (max === 0) return '\u2591'.repeat(length);
  var filled = Math.round((current / max) * length);
  return '\u2588'.repeat(Math.min(filled, length)) + '\u2591'.repeat(Math.max(length - filled, 0));
}

function getUptime() {
  return formatDuration(Math.floor((Date.now() - START_TIME) / 1000));
}

function getStatusEmoji(status) {
  var map = {
    'processing': '\uD83D\uDD04', 'completed': '\u2705', 'partial': '\u26A0\uFE0F',
    'canceled': '\u274C', 'pending': '\u23F3', 'In progress': '\uD83D\uDD04',
    'Completed': '\u2705', 'Pending': '\u23F3', 'Partial': '\u26A0\uFE0F',
    'Canceled': '\u274C', 'cancelled': '\u274C',
  };
  return map[status] || '\u2753';
}

// ══════════════════════════════════════════════════════════════
// КЛАВИАТУРЫ
// ══════════════════════════════════════════════════════════════
function mainMenu() {
  return {
    inline_keyboard: [
      [
        { text: '\uD83D\uDCCA Dashboard', callback_data: 'dashboard' },
        { text: '\uD83D\uDCB0 Финансы', callback_data: 'finances' },
      ],
      [
        { text: '\uD83D\uDCE6 Заказы', callback_data: 'orders_menu' },
        { text: '\uD83D\uDCAC Сессии', callback_data: 'sessions' },
      ],
      [
        { text: '\uD83D\uDD04 TwiBoost', callback_data: 'tw_menu' },
        { text: '\uD83D\uDCC8 Аналитика', callback_data: 'analytics' },
      ],
      [
        { text: '\u2699\uFE0F Управление', callback_data: 'manage' },
        { text: '\uD83D\uDCDD Логи', callback_data: 'logs' },
      ],
    ],
  };
}

function financesMenu() {
  return {
    inline_keyboard: [
      [
        { text: 'Сегодня', callback_data: 'fin_today' },
        { text: 'Неделя', callback_data: 'fin_week' },
        { text: 'Месяц', callback_data: 'fin_month' },
      ],
      [
        { text: 'Прибыль', callback_data: 'fin_profit' },
        { text: 'Маржа', callback_data: 'fin_margin' },
      ],
      [
        { text: 'Топ товаров', callback_data: 'fin_top' },
        { text: 'Последние', callback_data: 'fin_recent' },
      ],
      [
        { text: '+ Добавить продажу', callback_data: 'fin_add' },
      ],
      [{ text: '<< Назад', callback_data: 'back' }],
    ],
  };
}

function ordersMenu() {
  return {
    inline_keyboard: [
      [
        { text: 'Очередь', callback_data: 'queue' },
        { text: 'Активные', callback_data: 'active_orders' },
      ],
      [
        { text: 'Выполненные', callback_data: 'done_orders' },
      ],
      [{ text: '<< Назад', callback_data: 'back' }],
    ],
  };
}

function twMenu() {
  return {
    inline_keyboard: [
      [
        { text: 'Баланс TW', callback_data: 'tw_balance' },
        { text: 'Активные TW', callback_data: 'tw_active' },
      ],
      [
        { text: 'История TW', callback_data: 'tw_history' },
        { text: 'Проверить статусы', callback_data: 'tw_check' },
      ],
      [{ text: '<< Назад', callback_data: 'back' }],
    ],
  };
}

function manageMenu() {
  return {
    inline_keyboard: [
      [
        { text: 'Очистить очередь', callback_data: 'clear_queue' },
        { text: 'Сброс сессий', callback_data: 'confirm_clear_sessions' },
      ],
      [
        { text: 'Курс доллара', callback_data: 'set_rate' },
        { text: 'Экспорт CSV', callback_data: 'export_data' },
      ],
      [
        { text: 'Рестарт', callback_data: 'confirm_restart' },
      ],
      [{ text: '<< Назад', callback_data: 'back' }],
    ],
  };
}

function backBtn() {
  return { inline_keyboard: [[{ text: '<< Главное меню', callback_data: 'back' }]] };
}

function backToFinBtn() {
  return {
    inline_keyboard: [
      [{ text: '<< Финансы', callback_data: 'finances' }],
      [{ text: '<< Главное меню', callback_data: 'back' }],
    ],
  };
}

function backToOrdersBtn() {
  return {
    inline_keyboard: [
      [{ text: '<< Заказы', callback_data: 'orders_menu' }],
      [{ text: '<< Главное меню', callback_data: 'back' }],
    ],
  };
}

function backToTwBtn() {
  return {
    inline_keyboard: [
      [{ text: 'Обновить', callback_data: 'tw_check' }],
      [{ text: '<< TwiBoost', callback_data: 'tw_menu' }],
      [{ text: '<< Главное меню', callback_data: 'back' }],
    ],
  };
}

// ══════════════════════════════════════════════════════════════
// ГЕНЕРАЦИЯ ТЕКСТОВ (HTML parse mode — никаких проблем с экранированием)
// ══════════════════════════════════════════════════════════════
function h(text) {
  // HTML escape
  if (text === null || text === undefined) return '';
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function getDashboardText() {
  var bal = await getBalance();
  var sessions = Q.activeSessions.all();
  var done = Q.doneCount.get().c;
  var pending = Q.queuePending.all();
  var activeTw = Q.activeTw.all();
  var completed = Q.completedTw.all();
  var todayPrf = Q.todayProfit.get().total;
  var todayRev = Q.todayRevenue.get().total;
  var todayCnt = Q.todayCount.get().c;
  var avgMarg = Q.avgMargin.get().avg;

  var balStatus = bal.usd < CFG.CRITICAL_BALANCE ? '🔴' : bal.usd < CFG.LOW_BALANCE_WARN ? '🟡' : '🟢';

  var lines = [
    '🤖 <b>FUNPAY BOT — DASHBOARD</b>',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '',
    balStatus + ' <b>Баланс TW:</b> $' + h(bal.usd.toFixed(2)) + ' (' + h(bal.rub.toFixed(0)) + ' ₽)',
    '',
    '📦 <b>Заказы сейчас:</b>',
    '   ⏳ Очередь: ' + pending.length,
    '   🔄 В работе: ' + activeTw.length,
    '   💬 Диалоги: ' + sessions.length,
    '',
    '💵 <b>Сегодня:</b>',
    '   📈 Продажи: ' + h(formatMoney(todayRev)),
    '   💰 Прибыль: ' + h(formatMoney(todayPrf)),
    '   📊 Заказов: ' + todayCnt,
    '',
    '📊 <b>Всего:</b>',
    '   ✅ Выполнено: ' + done,
    '   ✨ TW завершено: ' + completed.length,
    '   📈 Ср. маржа: ' + h(formatPercent(avgMarg)),
    '',
    '⏱ Аптайм: ' + h(getUptime()) + ' | v' + CFG.BOT_VERSION,
    '🕐 ' + h(formatDate(Math.floor(Date.now() / 1000))),
  ];
  return lines.join('\n');
}

async function getFinancesOverview() {
  var todayR = Q.todayRevenue.get().total;
  var todayC = Q.todayCosts.get().total;
  var todayP = Q.todayProfit.get().total;
  var todayN = Q.todayCount.get().c;
  var weekR = Q.weekRevenue.get().total;
  var weekP = Q.weekProfit.get().total;
  var weekN = Q.weekCount.get().c;
  var monthR = Q.monthRevenue.get().total;
  var monthP = Q.monthProfit.get().total;
  var monthN = Q.monthCount.get().c;
  var totalR = Q.totalRevenue.get().total;
  var totalC = Q.totalCosts.get().total;
  var totalP = Q.totalProfit.get().total;
  var avgM = Q.avgMargin.get().avg;

  var todayMargin = todayR > 0 ? (todayP / todayR * 100) : 0;
  var weekMargin = weekR > 0 ? (weekP / weekR * 100) : 0;
  var monthMargin = monthR > 0 ? (monthP / monthR * 100) : 0;

  var lines = [
    '💰 <b>ФИНАНСЫ</b>',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '',
    '📅 <b>Сегодня:</b>',
    '   💵 Продажи: ' + h(formatMoney(todayR)),
    '   💸 Расходы: ' + h(formatMoney(todayC)),
    '   💰 Прибыль: ' + h(formatMoney(todayP)) + (todayP > 0 ? ' 📈' : todayP < 0 ? ' 📉' : ' ➖'),
    '   📊 Маржа: ' + h(formatPercent(todayMargin)) + ' | Заказов: ' + todayN,
    '',
    '📆 <b>За неделю:</b>',
    '   💵 ' + h(formatMoney(weekR)) + ' → 💰 ' + h(formatMoney(weekP)),
    '   📊 Маржа: ' + h(formatPercent(weekMargin)) + ' | Заказов: ' + weekN,
    '',
    '📆 <b>За месяц:</b>',
    '   💵 ' + h(formatMoney(monthR)) + ' → 💰 ' + h(formatMoney(monthP)),
    '   📊 Маржа: ' + h(formatPercent(monthMargin)) + ' | Заказов: ' + monthN,
    '',
    '📊 <b>Всё время:</b>',
    '   💵 Оборот: ' + h(formatMoney(totalR)),
    '   💸 Затраты: ' + h(formatMoney(totalC)),
    '   💰 Прибыль: ' + h(formatMoney(totalP)),
    '   📈 Ср. маржа: ' + h(formatPercent(avgM)),
  ];
  return lines.join('\n');
}

function getProfitDetailText() {
  var todayP = Q.todayProfit.get().total;
  var weekP = Q.weekProfit.get().total;
  var monthP = Q.monthProfit.get().total;
  var totalP = Q.totalProfit.get().total;
  var dailyAvg = monthP / 30;
  var projMonth = dailyAvg * 30;
  var projYear = dailyAvg * 365;

  var lines = [
    '💵 <b>ПРИБЫЛЬ — ДЕТАЛЬНО</b>',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '',
    '📅 Сегодня:    ' + h(formatMoney(todayP)) + (todayP >= 0 ? ' ✅' : ' ❌'),
    '📆 Неделя:     ' + h(formatMoney(weekP)) + (weekP >= 0 ? ' ✅' : ' ❌'),
    '📆 Месяц:      ' + h(formatMoney(monthP)) + (monthP >= 0 ? ' ✅' : ' ❌'),
    '📊 Всё время:  ' + h(formatMoney(totalP)) + (totalP >= 0 ? ' ✅' : ' ❌'),
    '',
    '📈 <b>Прогноз:</b>',
    '   Ср. в день:  ' + h(formatMoney(dailyAvg)),
    '   Прогноз/мес: ' + h(formatMoney(projMonth)),
    '   Прогноз/год: ' + h(formatMoney(projYear)),
    '',
    '<i>Прогноз на основе последних 30 дней</i>',
  ];
  return lines.join('\n');
}

function getMarginDetailText() {
  var avgM = Q.avgMargin.get().avg;
  var todayR = Q.todayRevenue.get().total;
  var todayP = Q.todayProfit.get().total;
  var todayMargin = todayR > 0 ? (todayP / todayR * 100) : 0;
  var weekR = Q.weekRevenue.get().total;
  var weekP = Q.weekProfit.get().total;
  var weekMargin = weekR > 0 ? (weekP / weekR * 100) : 0;
  var monthR = Q.monthRevenue.get().total;
  var monthP = Q.monthProfit.get().total;
  var monthMargin = monthR > 0 ? (monthP / monthR * 100) : 0;

  var bar = function(m) { return progressBar(Math.max(0, Math.min(100, m)), 100, 10); };

  var lines = [
    '📊 <b>МАРЖИНАЛЬНОСТЬ</b>',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '',
    '📅 Сегодня:  ' + h(formatPercent(todayMargin)),
    '   ' + bar(todayMargin),
    '',
    '📆 Неделя:   ' + h(formatPercent(weekMargin)),
    '   ' + bar(weekMargin),
    '',
    '📆 Месяц:    ' + h(formatPercent(monthMargin)),
    '   ' + bar(monthMargin),
    '',
    '📊 Средняя:  ' + h(formatPercent(avgM)),
    '   ' + bar(avgM),
    '',
    '<b>Расшифровка:</b>',
    '   🔴 &lt; 20% — низкая',
    '   🟡 20-40% — нормально',
    '   🟢 40-60% — хорошо',
    '   🔵 &gt; 60% — отлично',
  ];
  return lines.join('\n');
}

function getTopProductsText() {
  var top = Q.topProducts.all();
  if (!top.length) {
    return '🏆 <b>ТОП ТОВАРОВ</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n📭 Нет данных';
  }
  var medals = ['🥇', '🥈', '🥉', '4.', '5.', '6.', '7.', '8.', '9.', '10.'];
  var text = '🏆 <b>ТОП ТОВАРОВ ПО ПРИБЫЛИ</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n';
  for (var i = 0; i < top.length; i++) {
    var p = top[i];
    text += (medals[i] || (i+1)+'.') + ' <b>' + h(p.product) + '</b>\n';
    text += '   💰 Прибыль: ' + h(formatMoney(p.total_profit)) + '\n';
    text += '   📦 Продаж: ' + p.cnt + '\n';
    text += '   📊 Ср. маржа: ' + h(formatPercent(p.avg_margin)) + '\n\n';
  }
  return text;
}

function getRecentFinancesText() {
  var recent = Q.financesLast.all();
  if (!recent.length) {
    return '📋 <b>ПОСЛЕДНИЕ ПРОДАЖИ</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n📭 Нет записей';
  }
  var text = '📋 <b>ПОСЛЕДНИЕ ПРОДАЖИ</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n';
  for (var i = 0; i < recent.length; i++) {
    var f = recent[i];
    var icon = f.profit > 0 ? '💚' : f.profit < 0 ? '❤️' : '🤍';
    text += icon + ' <b>' + h(f.product || 'N/A') + '</b> x' + f.quantity + '\n';
    text += '   💵 ' + h(formatMoney(f.sell_price)) + ' → 💰 ' + h(formatMoney(f.profit)) + ' (' + h(formatPercent(f.margin)) + ')\n';
    text += '   🕐 ' + h(formatDate(f.created_at)) + '\n\n';
  }
  return text;
}

function getSessionsText() {
  var sessions = Q.activeSessions.all();
  if (!sessions.length) {
    return '💬 <b>АКТИВНЫЕ СЕССИИ</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n🔹 Нет активных диалогов';
  }
  var stageNames = { 1: '📎 Ожидание ссылки', 2: '⏱ Растяжка?', 3: '⚙️ Настройка', 4: '✅ Подтверждение', 99: '🔄 Fallback' };
  var text = '💬 <b>АКТИВНЫЕ СЕССИИ (' + sessions.length + ')</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n';
  for (var i = 0; i < sessions.length; i++) {
    var s = sessions[i];
    var data;
    try { data = JSON.parse(s.data); } catch (e) { data = {}; }
    var stage = stageNames[data.stage] || ('Stage ' + data.stage);
    var age = Math.floor((Date.now() / 1000 - s.updated_at));
    text += '👤 <b>Node:</b> <code>' + h(s.node_id) + '</code>\n';
    text += '   📦 ' + h(data.product || '?') + ' — ' + (data.quantity || '?') + ' шт.\n';
    text += '   🆔 #' + h(data.order_id || '?') + '\n';
    text += '   📍 ' + stage + '\n';
    if (data.link) text += '   🔗 ' + h(data.link) + '\n';
    text += '   ⏱ ' + h(formatDuration(age)) + ' назад\n\n';
  }
  return text;
}

function getQueueText() {
  var pending = Q.queuePending.all();
  if (!pending.length) {
    return '📋 <b>ОЧЕРЕДЬ ЗАКАЗОВ</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n✅ Очередь пуста';
  }
  var text = '📋 <b>ОЧЕРЕДЬ (' + pending.length + ' заказов)</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n';
  for (var i = 0; i < pending.length; i++) {
    var q = pending[i];
    var age = Math.floor(Date.now() / 1000 - (q.created_at || 0));
    text += (i + 1) + '. <b>#' + h(q.order_id) + '</b>\n';
    text += '   📦 ' + h(q.product) + ' — ' + q.quantity + ' шт.\n';
    text += '   👤 ' + h(q.buyer) + '\n';
    text += '   ⏱ ' + h(formatDuration(age)) + ' в очереди\n\n';
  }
  return text;
}

function getActiveOrdersText() {
  var activeTw = Q.activeTw.all();
  if (!activeTw.length) {
    return '📦 <b>АКТИВНЫЕ ЗАКАЗЫ</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n✅ Нет активных заказов';
  }
  var text = '📦 <b>АКТИВНЫЕ ЗАКАЗЫ (' + activeTw.length + ')</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n';
  for (var i = 0; i < activeTw.length; i++) {
    var o = activeTw[i];
    var age = Math.floor((Date.now() / 1000 - o.created_at));
    text += '🔄 <b>TW#' + h(o.tw_order_id) + '</b>\n';
    text += '   📦 ' + h(o.product) + ' — ' + o.quantity + ' шт.\n';
    text += '   🔗 ' + h(o.link) + '\n';
    text += '   🆔 FP: #' + h(o.fp_order_id) + '\n';
    text += '   ⏱ ' + h(formatDuration(age)) + ' назад\n\n';
  }
  return text;
}

function getTwHistoryText() {
  var all = Q.allTw.all();
  if (!all.length) {
    return '🔄 <b>ИСТОРИЯ TW</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n📭 Заказов нет';
  }
  var text = '🔄 <b>ИСТОРИЯ TW (последние 30)</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n';
  for (var i = 0; i < all.length; i++) {
    var o = all[i];
    var icon = getStatusEmoji(o.status);
    text += icon + ' <b>' + h(o.tw_order_id) + '</b> — ' + h(o.status) + '\n';
    text += '   ' + h(o.product) + ' ' + o.quantity + ' шт.\n';
    text += '   ' + h(formatDate(o.created_at)) + '\n\n';
  }
  return text;
}

async function getTwBalanceText() {
  var bal = await getBalance();
  var activeTw = Q.activeTw.all();
  var balPercent = Math.min((bal.usd / 50) * 100, 100);
  var bar = progressBar(balPercent, 100, 12);
  var status = bal.usd < CFG.CRITICAL_BALANCE ? '🔴 КРИТИЧЕСКИЙ' :
               bal.usd < CFG.LOW_BALANCE_WARN ? '🟡 НИЗКИЙ' :
               bal.usd < 10 ? '🟢 НОРМАЛЬНЫЙ' : '🔵 ОТЛИЧНЫЙ';

  var lines = [
    '💰 <b>БАЛАНС TWIBOOST</b>',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '',
    '💵 <b>Доллары:</b>  $' + h(bal.usd.toFixed(2)),
    '🇷🇺 <b>Рубли:</b>    ' + h(formatMoney(bal.rub)),
    '',
    '📊 ' + bar,
    '',
    '📍 Статус: ' + status,
    '💱 Курс: 1$ = ' + CFG.USD_TO_RUB + ' ₽',
    '🔄 Активных заказов: ' + activeTw.length,
    '',
    bal.usd < CFG.LOW_BALANCE_WARN ? '⚠️ <b>Рекомендуется пополнить!</b>' : '✅ Баланс достаточный',
  ];
  return lines.join('\n');
}

async function checkAllTwStatuses() {
  var active = Q.activeTw.all();
  if (!active.length) return '✅ Нет активных TW заказов для проверки';

  var text = '🔍 <b>ПРОВЕРКА СТАТУСОВ TW</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n';
  var completedCnt = 0;
  var inProgressCnt = 0;
  var errorsCnt = 0;

  for (var i = 0; i < active.length; i++) {
    var o = active[i];
    try {
      var res = await getTwStatus(o.tw_order_id);
      var st = res.status || 'unknown';
      var remains = res.remains || 0;
      var charge = res.charge || '?';
      var icon = getStatusEmoji(st);

      if (st === 'Completed') completedCnt++;
      else inProgressCnt++;

      text += icon + ' <b>TW#' + h(o.tw_order_id) + '</b>\n';
      text += '   📦 ' + h(o.product) + ' — ' + o.quantity + ' шт.\n';
      text += '   📍 ' + h(st);
      if (remains > 0) text += ' (осталось: ' + remains + ')';
      text += '\n';
      if (charge !== '?') text += '   💰 Стоимость: $' + h(String(charge)) + '\n';
      text += '\n';
    } catch (e) {
      errorsCnt++;
      text += '❌ <b>TW#' + h(o.tw_order_id) + '</b> — ошибка\n\n';
    }
  }

  text += '━━━━━━━━━━━━━━━━━━━━━━━━━━\n';
  text += '✅ ' + completedCnt + ' | 🔄 ' + inProgressCnt + ' | ❌ ' + errorsCnt;
  return text;
}

function getAnalyticsText() {
  var todayN = Q.todayCount.get().c;
  var weekN = Q.weekCount.get().c;
  var monthN = Q.monthCount.get().c;
  var todayP = Q.todayProfit.get().total;
  var monthP = Q.monthProfit.get().total;
  var todayR = Q.todayRevenue.get().total;
  var weekR = Q.weekRevenue.get().total;
  var monthR = Q.monthRevenue.get().total;
  var avgOrderMonth = monthN > 0 ? monthR / monthN : 0;
  var avgProfitPerOrder = monthN > 0 ? monthP / monthN : 0;
  var dailyAvgOrders = monthN / 30;
  var dailyAvgProfit = monthP / 30;
  var done = Q.doneCount.get().c;
  var sessions = Q.activeSessions.all().length;
  var convRate = done > 0 ? (done / (done + sessions)) * 100 : 0;

  var lines = [
    '📈 <b>АНАЛИТИКА</b>',
    '━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '',
    '📦 <b>Объём заказов:</b>',
    '   Сегодня: ' + todayN + ' | Неделя: ' + weekN + ' | Месяц: ' + monthN,
    '   Ср. в день: ' + dailyAvgOrders.toFixed(1),
    '',
    '💰 <b>Средний чек:</b> ' + h(formatMoney(avgOrderMonth)),
    '💵 <b>Прибыль/заказ:</b> ' + h(formatMoney(avgProfitPerOrder)),
    '📊 <b>Прибыль/день:</b> ' + h(formatMoney(dailyAvgProfit)),
    '',
    '📊 <b>Конверсия:</b>',
    '   ' + progressBar(convRate, 100, 10) + ' ' + h(formatPercent(convRate)),
    '',
    '<b>Рекомендации:</b>',
    avgProfitPerOrder < 50 ? '   ⚠️ Низкая прибыль — проверьте цены' : '   ✅ Прибыль в норме',
    dailyAvgOrders < 3 ? '   ⚠️ Мало заказов — увеличьте трафик' : '   ✅ Поток стабильный',
  ];
  return lines.join('\n');
}

function getLogsText() {
  var logs = Q.lastLogs.all();
  if (!logs.length) {
    return '📝 <b>ЛОГИ</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n📭 Логов нет';
  }
  var icons = { info: 'ℹ️', warn: '⚠️', error: '❌', success: '✅' };
  var text = '📝 <b>ЛОГИ (последние 20)</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n';
  for (var i = 0; i < logs.length; i++) {
    var l = logs[i];
    text += (icons[l.level] || '📌') + ' ' + h(formatDate(l.created_at)) + '\n';
    text += '   ' + h(l.message) + '\n\n';
  }
  return text;
}

function exportFinancesCSV() {
  var all = Q.financesAll.all();
  if (!all.length) return null;
  var csv = 'ID,FP_Order,TW_Order,Product,Qty,Sell,Cost,Profit,Margin,Date,Status\n';
  for (var i = 0; i < all.length; i++) {
    var f = all[i];
    csv += f.id + ',"' + (f.fp_order_id||'') + '","' + (f.tw_order_id||'') + '","' + (f.product||'') + '",' + f.quantity + ',' + f.sell_price + ',' + f.cost_price + ',' + f.profit + ',' + f.margin + ',"' + formatDate(f.created_at) + '",' + f.status + '\n';
  }
  return csv;
}

// ══════════════════════════════════════════════════════════════
// СОСТОЯНИЯ ВВОДА
// ══════════════════════════════════════════════════════════════
var userStates = new Map();

// ══════════════════════════════════════════════════════════════
// КОМАНДЫ
// ══════════════════════════════════════════════════════════════
bot.onText(/\/start/, async function(msg) {
  if (!isAdmin(msg)) return bot.sendMessage(msg.chat.id, '⛔ Доступ запрещён');
  userStates.delete(msg.from.id);
  await bot.sendMessage(msg.chat.id,
    '🤖 <b>FUNPAY BOT — ПАНЕЛЬ УПРАВЛЕНИЯ</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\nДобро пожаловать! Выберите раздел:',
    { parse_mode: 'HTML', reply_markup: mainMenu() }
  );
});

bot.onText(/\/menu/, async function(msg) {
  if (!isAdmin(msg)) return;
  userStates.delete(msg.from.id);
  await bot.sendMessage(msg.chat.id, '📌 <b>Главное меню</b>', { parse_mode: 'HTML', reply_markup: mainMenu() });
});

bot.onText(/\/stats/, async function(msg) {
  if (!isAdmin(msg)) return;
  var text = await getDashboardText();
  await bot.sendMessage(msg.chat.id, text, { parse_mode: 'HTML', reply_markup: backBtn() });
});

bot.onText(/\/balance/, async function(msg) {
  if (!isAdmin(msg)) return;
  var text = await getTwBalanceText();
  await bot.sendMessage(msg.chat.id, text, { parse_mode: 'HTML', reply_markup: backBtn() });
});

bot.onText(/\/profit/, async function(msg) {
  if (!isAdmin(msg)) return;
  await bot.sendMessage(msg.chat.id, getProfitDetailText(), { parse_mode: 'HTML', reply_markup: backToFinBtn() });
});

bot.onText(/\/margin/, async function(msg) {
  if (!isAdmin(msg)) return;
  await bot.sendMessage(msg.chat.id, getMarginDetailText(), { parse_mode: 'HTML', reply_markup: backToFinBtn() });
});

bot.onText(/\/export/, async function(msg) {
  if (!isAdmin(msg)) return;
  var csv = exportFinancesCSV();
  if (!csv) return bot.sendMessage(msg.chat.id, '📭 Нет данных для экспорта');
  var buf = Buffer.from(csv, 'utf8');
  await bot.sendDocument(msg.chat.id, buf, { caption: '📤 Экспорт финансов' }, { filename: 'finances_' + new Date().toISOString().slice(0, 10) + '.csv', contentType: 'text/csv' });
});

bot.onText(/\/sell (.+)/, async function(msg, match) {
  if (!isAdmin(msg)) return;
  var parts = match[1].split('|').map(function(s) { return s.trim(); });
  if (parts.length < 4) {
    return bot.sendMessage(msg.chat.id,
      '📝 Формат: <code>/sell Название | кол-во | цена продажи | себестоимость</code>\nПример: <code>/sell Подписчики | 1000 | 500 | 150</code>',
      { parse_mode: 'HTML' }
    );
  }
  var product = parts[0];
  var quantity = parseInt(parts[1]) || 0;
  var sellPrice = parseFloat(parts[2]) || 0;
  var costPrice = parseFloat(parts[3]) || 0;
  var profit = sellPrice - costPrice;
  var margin = sellPrice > 0 ? (profit / sellPrice * 100) : 0;

  Q.addFinance.run(null, null, product, quantity, sellPrice, costPrice, profit, margin, 'completed');
  Q.addLog.run('success', 'Продажа: ' + product + ' x' + quantity + ' = ' + formatMoney(sellPrice) + ', прибыль: ' + formatMoney(profit));

  var icon = profit > 0 ? '💚' : profit < 0 ? '❤️' : '🤍';
  await bot.sendMessage(msg.chat.id,
    icon + ' <b>Продажа добавлена!</b>\n\n' +
    '📦 ' + h(product) + ' x' + quantity + '\n' +
    '💵 Цена: ' + h(formatMoney(sellPrice)) + '\n' +
    '💸 Себест.: ' + h(formatMoney(costPrice)) + '\n' +
    '💰 Прибыль: ' + h(formatMoney(profit)) + '\n' +
    '📊 Маржа: ' + h(formatPercent(margin)),
    { parse_mode: 'HTML', reply_markup: backToFinBtn() }
  );
});

// ══════════════════════════════════════════════════════════════
// ОБРАБОТКА ТЕКСТОВЫХ ВВОДОВ
// ══════════════════════════════════════════════════════════════
bot.on('message', async function(msg) {
  if (!isAdmin(msg)) return;
  if (msg.text && msg.text.startsWith('/')) return;

  var state = userStates.get(msg.from.id);
  if (!state) return;
  var chatId = msg.chat.id;

  try {
    if (state.action === 'add_sale_product') {
      state.product = msg.text;
      state.action = 'add_sale_qty';
      userStates.set(msg.from.id, state);
      return bot.sendMessage(chatId, '📦 <b>Введите количество:</b>', { parse_mode: 'HTML' });
    }
    if (state.action === 'add_sale_qty') {
      state.quantity = parseInt(msg.text) || 0;
      state.action = 'add_sale_price';
      userStates.set(msg.from.id, state);
      return bot.sendMessage(chatId, '💵 <b>Введите цену продажи (₽):</b>', { parse_mode: 'HTML' });
    }
    if (state.action === 'add_sale_price') {
      state.sellPrice = parseFloat(msg.text) || 0;
      state.action = 'add_sale_cost';
      userStates.set(msg.from.id, state);
      return bot.sendMessage(chatId, '💸 <b>Введите себестоимость (₽):</b>', { parse_mode: 'HTML' });
    }
    if (state.action === 'add_sale_cost') {
      var costPrice = parseFloat(msg.text) || 0;
      var product = state.product;
      var quantity = state.quantity;
      var sellPrice = state.sellPrice;
      var profit = sellPrice - costPrice;
      var margin = sellPrice > 0 ? (profit / sellPrice * 100) : 0;

      Q.addFinance.run(null, null, product, quantity, sellPrice, costPrice, profit, margin, 'completed');
      Q.addLog.run('success', 'Продажа: ' + product + ' x' + quantity + ', прибыль: ' + profit.toFixed(2));
      userStates.delete(msg.from.id);

      var icon = profit > 0 ? '💚' : profit < 0 ? '❤️' : '🤍';
      return bot.sendMessage(chatId,
        icon + ' <b>Продажа записана!</b>\n\n' +
        '📦 <b>' + h(product) + '</b> x' + quantity + '\n' +
        '💵 Продажа: ' + h(formatMoney(sellPrice)) + '\n' +
        '💸 Себест.: ' + h(formatMoney(costPrice)) + '\n' +
        '💰 Прибыль: ' + h(formatMoney(profit)) + '\n' +
        '📊 Маржа: ' + h(formatPercent(margin)),
        { parse_mode: 'HTML', reply_markup: backToFinBtn() }
      );
    }
    if (state.action === 'set_rate') {
      var rate = parseFloat(msg.text);
      if (isNaN(rate) || rate <= 0) {
        return bot.sendMessage(chatId, '❌ Введите корректный курс (число)');
      }
      CFG.USD_TO_RUB = rate;
      Q.setSetting.run('usd_to_rub', String(rate));
      userStates.delete(msg.from.id);
      Q.addLog.run('info', 'Курс доллара обновлён: ' + rate + ' ₽');
      return bot.sendMessage(chatId, '✅ <b>Курс обновлён</b>\n\n💱 1$ = ' + rate + ' ₽', { parse_mode: 'HTML', reply_markup: backBtn() });
    }
  } catch (e) {
    console.error('State handler error:', e);
    userStates.delete(msg.from.id);
    await bot.sendMessage(chatId, '❌ Ошибка. Попробуйте снова.', { reply_markup: backBtn() });
  }
});

// ══════════════════════════════════════════════════════════════
// CALLBACK КНОПКИ
// ══════════════════════════════════════════════════════════════
bot.on('callback_query', async function(cb) {
  if (!isAdminCb(cb)) {
    return bot.answerCallbackQuery(cb.id, { text: '⛔ Доступ запрещён', show_alert: true });
  }

  var action = cb.data;
  var chatId = cb.message.chat.id;
  var msgId = cb.message.message_id;

  try {
    var text = '';
    var keyboard = backBtn();

    switch (action) {

      case 'back':
        userStates.delete(cb.from.id);
        text = '🤖 <b>FUNPAY BOT — ПАНЕЛЬ УПРАВЛЕНИЯ</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\nВыберите раздел:';
        keyboard = mainMenu();
        break;

      case 'dashboard':
        await bot.answerCallbackQuery(cb.id, { text: '📊 Загрузка...' });
        text = await getDashboardText();
        keyboard = { inline_keyboard: [[{ text: '🔄 Обновить', callback_data: 'dashboard' }], [{ text: '<< Меню', callback_data: 'back' }]] };
        break;

      case 'finances':
        text = await getFinancesOverview();
        keyboard = financesMenu();
        break;

      case 'fin_today':
        var tR = Q.todayRevenue.get().total;
        var tC = Q.todayCosts.get().total;
        var tP = Q.todayProfit.get().total;
        var tN = Q.todayCount.get().c;
        var tM = tR > 0 ? (tP / tR * 100) : 0;
        text = '📅 <b>ФИНАНСЫ — СЕГОДНЯ</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n' +
          '📦 Заказов: ' + tN + '\n' +
          '💵 Выручка: ' + h(formatMoney(tR)) + '\n' +
          '💸 Расходы: ' + h(formatMoney(tC)) + '\n' +
          '💰 Прибыль: ' + h(formatMoney(tP)) + (tP > 0 ? ' 📈' : tP < 0 ? ' 📉' : ' ➖') + '\n' +
          '📊 Маржа: ' + h(formatPercent(tM)) + '\n\n' +
          progressBar(tM, 100, 12) + '\n\n' +
          (tN > 0 ? '💡 Ср. чек: ' + h(formatMoney(tR / tN)) : '💡 Пока нет заказов');
        keyboard = backToFinBtn();
        break;

      case 'fin_week':
        var wR = Q.weekRevenue.get().total;
        var wC = Q.weekCosts.get().total;
        var wP = Q.weekProfit.get().total;
        var wN = Q.weekCount.get().c;
        var wM = wR > 0 ? (wP / wR * 100) : 0;
        text = '📆 <b>ФИНАНСЫ — НЕДЕЛЯ</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n' +
          '📦 Заказов: ' + wN + '\n' +
          '💵 Выручка: ' + h(formatMoney(wR)) + '\n' +
          '💸 Расходы: ' + h(formatMoney(wC)) + '\n' +
          '💰 Прибыль: ' + h(formatMoney(wP)) + (wP > 0 ? ' 📈' : wP < 0 ? ' 📉' : ' ➖') + '\n' +
          '📊 Маржа: ' + h(formatPercent(wM)) + '\n\n' +
          progressBar(wM, 100, 12);
        keyboard = backToFinBtn();
        break;

      case 'fin_month':
        var mR = Q.monthRevenue.get().total;
        var mC = Q.monthCosts.get().total;
        var mP = Q.monthProfit.get().total;
        var mN = Q.monthCount.get().c;
        var mM = mR > 0 ? (mP / mR * 100) : 0;
        var mDailyAvg = mP / 30;
        text = '📆 <b>ФИНАНСЫ — МЕСЯЦ</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n' +
          '📦 Заказов: ' + mN + '\n' +
          '💵 Выручка: ' + h(formatMoney(mR)) + '\n' +
          '💸 Расходы: ' + h(formatMoney(mC)) + '\n' +
          '💰 Прибыль: ' + h(formatMoney(mP)) + (mP > 0 ? ' 📈' : mP < 0 ? ' 📉' : ' ➖') + '\n' +
          '📊 Маржа: ' + h(formatPercent(mM)) + '\n\n' +
          progressBar(mM, 100, 12) + '\n\n' +
          '📈 Ср. в день: ' + h(formatMoney(mDailyAvg)) + '\n' +
          '📈 Прогноз/год: ' + h(formatMoney(mDailyAvg * 365));
        keyboard = backToFinBtn();
        break;

      case 'fin_profit':
        text = getProfitDetailText();
        keyboard = backToFinBtn();
        break;

      case 'fin_margin':
        text = getMarginDetailText();
        keyboard = backToFinBtn();
        break;

      case 'fin_top':
        text = getTopProductsText();
        keyboard = backToFinBtn();
        break;

      case 'fin_recent':
        text = getRecentFinancesText();
        keyboard = backToFinBtn();
        break;

      case 'fin_add':
        userStates.set(cb.from.id, { action: 'add_sale_product' });
        text = '➕ <b>ДОБАВИТЬ ПРОДАЖУ</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n📦 <b>Введите название товара:</b>\n\n<i>Или: /sell Товар | кол-во | цена | себест.</i>';
        keyboard = { inline_keyboard: [[{ text: '❌ Отмена', callback_data: 'finances' }]] };
        break;

      case 'orders_menu':
        text = '📦 <b>ЗАКАЗЫ</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\nВыберите раздел:';
        keyboard = ordersMenu();
        break;

      case 'queue':
        text = getQueueText();
        keyboard = Q.queuePending.all().length > 0
          ? { inline_keyboard: [[{ text: '🗑 Очистить', callback_data: 'clear_queue' }], [{ text: '🔄', callback_data: 'queue' }], [{ text: '<< Заказы', callback_data: 'orders_menu' }]] }
          : backToOrdersBtn();
        break;

      case 'active_orders':
        text = getActiveOrdersText();
        keyboard = Q.activeTw.all().length > 0
          ? { inline_keyboard: [[{ text: '🔍 Проверить', callback_data: 'tw_check' }], [{ text: '🔄', callback_data: 'active_orders' }], [{ text: '<< Заказы', callback_data: 'orders_menu' }]] }
          : backToOrdersBtn();
        break;

      case 'done_orders':
        var doneCount = Q.doneCount.get().c;
        text = '✅ <b>ВЫПОЛНЕННЫЕ</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n📦 Всего выполнено: <b>' + doneCount + '</b>';
        keyboard = backToOrdersBtn();
        break;

      case 'sessions':
        text = getSessionsText();
        keyboard = Q.activeSessions.all().length > 0
          ? { inline_keyboard: [[{ text: '🧹 Сбросить все', callback_data: 'confirm_clear_sessions' }], [{ text: '🔄', callback_data: 'sessions' }], [{ text: '<< Меню', callback_data: 'back' }]] }
          : backBtn();
        break;

      case 'tw_menu':
        text = '🔄 <b>TWIBOOST</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\nВыберите раздел:';
        keyboard = twMenu();
        break;

      case 'tw_balance':
        await bot.answerCallbackQuery(cb.id, { text: '💰 Загрузка...' });
        text = await getTwBalanceText();
        keyboard = backToTwBtn();
        break;

      case 'tw_active':
        text = getActiveOrdersText();
        keyboard = backToTwBtn();
        break;

      case 'tw_history':
        text = getTwHistoryText();
        keyboard = { inline_keyboard: [[{ text: '<< TwiBoost', callback_data: 'tw_menu' }], [{ text: '<< Меню', callback_data: 'back' }]] };
        break;

      case 'tw_check':
        await bot.answerCallbackQuery(cb.id, { text: '🔍 Проверяю...' });
        text = await checkAllTwStatuses();
        keyboard = backToTwBtn();
        break;

      case 'analytics':
        text = getAnalyticsText();
        keyboard = { inline_keyboard: [[{ text: '🔄 Обновить', callback_data: 'analytics' }], [{ text: '🏆 Топ товаров', callback_data: 'fin_top' }], [{ text: '<< Меню', callback_data: 'back' }]] };
        break;

      case 'manage':
        text = '⚙️ <b>УПРАВЛЕНИЕ</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n🤖 v' + CFG.BOT_VERSION + ' | ⏱ Аптайм: ' + h(getUptime()) + '\n\nВыберите действие:';
        keyboard = manageMenu();
        break;

      case 'clear_queue':
        var pendingCount = Q.queuePending.all().length;
        Q.clearQueue.run();
        Q.addLog.run('warn', 'Очередь очищена: ' + pendingCount);
        text = '✅ <b>Очередь очищена</b>\n\n🗑 Отменено: ' + pendingCount;
        await bot.answerCallbackQuery(cb.id, { text: '✅ Очищено ' + pendingCount });
        keyboard = manageMenu();
        break;

      case 'confirm_clear_sessions':
        var scnt = Q.activeSessions.all().length;
        text = '⚠️ <b>Подтверждение</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\nСбросить <b>' + scnt + '</b> активных сессий?\nВсе диалоги будут прерваны.';
        keyboard = { inline_keyboard: [[{ text: '✅ Да', callback_data: 'clear_sessions' }, { text: '❌ Отмена', callback_data: 'manage' }]] };
        break;

      case 'clear_sessions':
        var scount = Q.activeSessions.all().length;
        Q.delAllSessions.run();
        Q.addLog.run('warn', 'Сессии сброшены: ' + scount);
        text = '✅ <b>Сессии сброшены</b>\n\n🧹 Удалено: ' + scount;
        await bot.answerCallbackQuery(cb.id, { text: '✅ Удалено ' + scount });
        keyboard = manageMenu();
        break;

      case 'set_rate':
        userStates.set(cb.from.id, { action: 'set_rate' });
        text = '💱 <b>КУРС ДОЛЛАРА</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\nТекущий: 1$ = ' + CFG.USD_TO_RUB + ' ₽\n\n📝 Введите новый курс:';
        keyboard = { inline_keyboard: [[{ text: '❌ Отмена', callback_data: 'manage' }]] };
        break;

      case 'export_data':
        var csv = exportFinancesCSV();
        if (!csv) {
          text = '📭 <b>Нет данных для экспорта</b>';
          keyboard = manageMenu();
        } else {
          await bot.answerCallbackQuery(cb.id, { text: '📤 Экспорт...' });
          var buf = Buffer.from(csv, 'utf8');
          await bot.sendDocument(chatId, buf, { caption: '📤 Экспорт финансов' }, { filename: 'finances_' + new Date().toISOString().slice(0, 10) + '.csv', contentType: 'text/csv' });
          return;
        }
        break;

      case 'confirm_restart':
        text = '⚠️ <b>Перезапуск бота?</b>\n\nPM2/systemd перезапустит автоматически.';
        keyboard = { inline_keyboard: [[{ text: '✅ Да', callback_data: 'do_restart' }, { text: '❌ Отмена', callback_data: 'manage' }]] };
        break;

      case 'do_restart':
        await bot.editMessageText('🔄 <b>Перезапуск...</b>', { chat_id: chatId, message_id: msgId, parse_mode: 'HTML' });
        Q.addLog.run('warn', 'Бот перезапущен через админ-панель');
        setTimeout(function() { process.exit(0); }, 1000);
        return;

      case 'logs':
        text = getLogsText();
        keyboard = { inline_keyboard: [[{ text: '🔄 Обновить', callback_data: 'logs' }], [{ text: '<< Меню', callback_data: 'back' }]] };
        break;

      default:
        text = '❓ Неизвестная команда';
    }

    await bot.editMessageText(text, {
      chat_id: chatId,
      message_id: msgId,
      parse_mode: 'HTML',
      reply_markup: keyboard,
      disable_web_page_preview: true,
    });

  } catch (e) {
    if (e.message && e.message.includes('message is not modified')) {
      return bot.answerCallbackQuery(cb.id, { text: '✅ Данные актуальны' });
    }
    console.error('CB error:', e.message);
    try { await bot.answerCallbackQuery(cb.id, { text: '❌ Ошибка', show_alert: true }); } catch (e2) {}
  }
});

// ══════════════════════════════════════════════════════════════
// УВЕДОМЛЕНИЯ
// ══════════════════════════════════════════════════════════════
async function notifyAdmins(text) {
  for (var i = 0; i < CFG.ADMIN_IDS.length; i++) {
    try {
      await bot.sendMessage(CFG.ADMIN_IDS[i], text, { parse_mode: 'HTML', disable_web_page_preview: true });
    } catch (e) {
      console.error('Notify ' + CFG.ADMIN_IDS[i] + ': ' + e.message);
    }
  }
}

module.exports = {
  notifyAdmins: notifyAdmins,
  addSale: function(fpOrderId, twOrderId, product, quantity, sellPrice, costPrice) {
    var profit = sellPrice - costPrice;
    var margin = sellPrice > 0 ? (profit / sellPrice * 100) : 0;
    Q.addFinance.run(fpOrderId, twOrderId, product, quantity, sellPrice, costPrice, profit, margin, 'completed');
    Q.addLog.run('success', 'Автопродажа: ' + product + ' x' + quantity + ', прибыль: ' + profit.toFixed(2));
    var icon = profit > 0 ? '💚' : '❤️';
    notifyAdmins(icon + ' <b>Новая продажа!</b>\n\n📦 ' + h(product) + ' x' + quantity + '\n💵 ' + h(formatMoney(sellPrice)) + ' → 💰 ' + h(formatMoney(profit)) + '\n📊 Маржа: ' + h(formatPercent(margin)));
  },
  logEvent: function(level, message) {
    Q.addLog.run(level, message);
  },
};

// ══════════════════════════════════════════════════════════════
// МОНИТОРИНГ
// ══════════════════════════════════════════════════════════════
var lastBalanceWarn = 0;

setInterval(async function() {
  try {
    var bal = await getBalance();
    var now = Date.now();
    if (bal.usd < CFG.CRITICAL_BALANCE && now - lastBalanceWarn > 30 * 60 * 1000) {
      lastBalanceWarn = now;
      await notifyAdmins('🔴 <b>КРИТИЧЕСКИЙ БАЛАНС!</b>\n\n💵 $' + h(bal.usd.toFixed(2)) + ' (' + h(bal.rub.toFixed(0)) + ' ₽)\n\n⚠️ Срочно пополните Twiboost!');
    } else if (bal.usd < CFG.LOW_BALANCE_WARN && now - lastBalanceWarn > 60 * 60 * 1000) {
      lastBalanceWarn = now;
      await notifyAdmins('🟡 <b>Низкий баланс</b>\n\n💵 $' + h(bal.usd.toFixed(2)) + '\n💡 Рекомендуется пополнить');
    }

    var sessions = Q.activeSessions.all();
    for (var i = 0; i < sessions.length; i++) {
      var age = Math.floor(Date.now() / 1000 - sessions[i].updated_at);
      if (age > 30 * 60) {
        Q.addLog.run('warn', 'Зависшая сессия node=' + sessions[i].node_id + ', ' + formatDuration(age));
      }
    }
  } catch (e) {
    console.error('Monitor error:', e.message);
  }
}, CFG.MONITOR_INTERVAL * 60 * 1000);

// ══════════════════════════════════════════════════════════════
// СТАРТ
// ══════════════════════════════════════════════════════════════
try {
  var savedRate = Q.getSetting.get('usd_to_rub');
  if (savedRate) CFG.USD_TO_RUB = parseFloat(savedRate.value) || CFG.USD_TO_RUB;
} catch (e) {}

Q.addLog.run('info', 'Админ-панель запущена v' + CFG.BOT_VERSION);

(async function() {
  try {
    var bal = await getBalance();
    var done = Q.doneCount.get().c;
    var sess = Q.activeSessions.all().length;
    await notifyAdmins(
      '🟢 <b>Админ-панель запущена</b>\n━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n' +
      '🤖 Версия: v' + CFG.BOT_VERSION + '\n' +
      '💰 Баланс: $' + h(bal.usd.toFixed(2)) + ' (' + h(bal.rub.toFixed(0)) + ' ₽)\n' +
      '✅ Выполнено: ' + done + '\n' +
      '💬 Сессий: ' + sess + '\n\n' +
      '📊 /start — открыть панель'
    );
  } catch (e) {
    console.error('Start notify:', e.message);
  }
})();

console.log('🤖 Telegram админ-бот v' + CFG.BOT_VERSION + ' запущен');