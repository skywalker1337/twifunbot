require('dotenv').config();
const axios = require('axios');
const cheerio = require('cheerio');
const { CookieJar } = require('tough-cookie');
const { wrapper } = require('axios-cookiejar-support');
const Database = require('better-sqlite3');

// ══════════════════════════════════════════
// НАСТРОЙКИ
// ══════════════════════════════════════════
const CFG = {
  FUNPAY_KEY: process.env.FUNPAY_KEY,
  TWIBOOST_KEY: process.env.TWIBOOST_KEY,
  TG_TOKEN: process.env.TG_TOKEN,
  ADMIN_IDS: (process.env.ADMIN_IDS || '').split(',').map(function(id) { return parseInt(id.trim()); }).filter(Boolean),

  PRODUCTS: {
    'RU ПОДПИСЧИКИ': { service_id: 3771, min: 10, max: 100000, price_per: 0.20 }
  },
  PRODUCT_KEYWORDS: {
    'RU ПОДПИСЧИКИ': ['подписчик']
  },

  VALID_STATUSES: ['оплачен'],
  SKIP_STATUSES: ['возврат', 'закрыт', 'отменён', 'отменен'],

  POLL_MS: 5000,
  CHAT_POLL_MS: 4000,
  STATUS_CHECK_MS: 60000,
  SESSION_TTL_MS: 30 * 60 * 1000,

  DB_PATH: process.env.DB_PATH || './bot.sqlite',
  LOW_BALANCE_LEVEL: Number(process.env.LOW_BALANCE_WARN) || 300,
};

// Проверка .env
if (!CFG.FUNPAY_KEY || !CFG.TWIBOOST_KEY) {
  console.error('ОШИБКА: Нет FUNPAY_KEY или TWIBOOST_KEY в .env');
  process.exit(1);
}

var ts = function() { return new Date().toLocaleTimeString('ru-RU', { hour12: false }); };
var log = function(lvl) {
  var args = Array.prototype.slice.call(arguments, 1);
  console.log.apply(console, [ts() + ' | ' + lvl.toUpperCase().padEnd(5) + ' |'].concat(args));
};
var sleep = function(ms) { return new Promise(function(r) { setTimeout(r, ms); }); };

async function retry(fn, n, d) {
  if (!n) n = 3;
  if (!d) d = 2000;
  for (var i = 1; i <= n; i++) {
    try { return await fn(); }
    catch (e) {
      if (i === n) throw e;
      log('warn', 'Попытка ' + i + '/' + n + ': ' + e.message);
      await sleep(d * i); // увеличиваем задержку с каждой попыткой
    }
  }
}

// ══════════════════════════════════════════
// TELEGRAM (только отправка, без polling)
// ══════════════════════════════════════════
var tgAxios = axios.create({ baseURL: 'https://api.telegram.org/bot' + (CFG.TG_TOKEN || 'dummy'), timeout: 10000 });

async function notifyAdmin(text) {
  if (!CFG.TG_TOKEN || !CFG.ADMIN_IDS.length) return;
  var msg = '🤖 <b>FP Bot</b>\n\n' + text;
  for (var i = 0; i < CFG.ADMIN_IDS.length; i++) {
    try {
      await tgAxios.post('/sendMessage', { chat_id: CFG.ADMIN_IDS[i], text: msg, parse_mode: 'HTML', disable_web_page_preview: true });
    } catch (e) {
      log('error', 'TG: ' + e.message);
    }
  }
}

// ══════════════════════════════════════════
// БД
// ══════════════════════════════════════════
var db = new Database(CFG.DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');

db.exec(
  'CREATE TABLE IF NOT EXISTS sessions (node_id INTEGER PRIMARY KEY, data TEXT, updated_at REAL);' +
  'CREATE TABLE IF NOT EXISTS done_orders (order_id TEXT PRIMARY KEY);' +
  'CREATE TABLE IF NOT EXISTS known_orders (order_id TEXT PRIMARY KEY, seen_at REAL);' +
  'CREATE TABLE IF NOT EXISTS chat_offset (node_id INTEGER PRIMARY KEY, last_msg_id INTEGER DEFAULT 0);' +
  'CREATE TABLE IF NOT EXISTS buyer_nodes (buyer_id TEXT PRIMARY KEY, node_id INTEGER);' +
  'CREATE TABLE IF NOT EXISTS order_queue (' +
  '  id INTEGER PRIMARY KEY AUTOINCREMENT,' +
  '  order_id TEXT UNIQUE,' +
  '  node_id INTEGER, product TEXT, quantity INTEGER, buyer TEXT,' +
  '  status TEXT DEFAULT \'pending\', created_at REAL' +
  ');' +
  'CREATE TABLE IF NOT EXISTS active_tw_orders (' +
  '  tw_order_id TEXT PRIMARY KEY,' +
  '  fp_order_id TEXT, node_id INTEGER, product TEXT,' +
  '  quantity INTEGER, link TEXT,' +
  '  status TEXT DEFAULT \'processing\', created_at REAL' +
  ');' +
  'CREATE TABLE IF NOT EXISTS sent_msg_ids (node_id INTEGER, msg_id INTEGER, PRIMARY KEY(node_id, msg_id));'
);

var ST = {
  getS: db.prepare('SELECT data, updated_at FROM sessions WHERE node_id=?'),
  setS: db.prepare('INSERT OR REPLACE INTO sessions VALUES(?,?,?)'),
  delS: db.prepare('DELETE FROM sessions WHERE node_id=?'),
  allS: db.prepare('SELECT node_id, updated_at FROM sessions'),
  isDone: db.prepare('SELECT 1 FROM done_orders WHERE order_id=?'),
  done: db.prepare('INSERT OR IGNORE INTO done_orders VALUES(?)'),
  isKnown: db.prepare('SELECT 1 FROM known_orders WHERE order_id=?'),
  addKnown: db.prepare('INSERT OR IGNORE INTO known_orders VALUES(?,?)'),
  getM: db.prepare('SELECT last_msg_id FROM chat_offset WHERE node_id=?'),
  setM: db.prepare('INSERT OR REPLACE INTO chat_offset VALUES(?,?)'),
  getBN: db.prepare('SELECT node_id FROM buyer_nodes WHERE buyer_id=?'),
  setBN: db.prepare('INSERT OR REPLACE INTO buyer_nodes VALUES(?,?)'),
  addQueue: db.prepare('INSERT OR IGNORE INTO order_queue (order_id,node_id,product,quantity,buyer,status,created_at) VALUES(?,?,?,?,?,?,?)'),
  getQueue: db.prepare("SELECT * FROM order_queue WHERE node_id=? AND status='pending' ORDER BY created_at ASC LIMIT 1"),
  updateQS: db.prepare('UPDATE order_queue SET status=? WHERE order_id=?'),
  addTw: db.prepare('INSERT OR REPLACE INTO active_tw_orders VALUES(?,?,?,?,?,?,?,?)'),
  activeTw: db.prepare("SELECT * FROM active_tw_orders WHERE status='processing'"),
  updateTw: db.prepare('UPDATE active_tw_orders SET status=? WHERE tw_order_id=?'),
  addSent: db.prepare('INSERT OR IGNORE INTO sent_msg_ids VALUES(?,?)'),
  isSent: db.prepare('SELECT 1 FROM sent_msg_ids WHERE node_id=? AND msg_id=?'),
};

function getSession(id) {
  var r = ST.getS.get(id);
  if (!r) return null;
  var age = Date.now() - (r.updated_at * 1000);
  if (age > CFG.SESSION_TTL_MS) {
    log('info', 'Сессия ' + id + ' истекла (' + (age / 60000).toFixed(0) + ' мин)');
    ST.delS.run(id);
    return null;
  }
  try { return JSON.parse(r.data); } catch(e) { ST.delS.run(id); return null; }
}
function saveSession(id, d) { ST.setS.run(id, JSON.stringify(d), Date.now() / 1000); }
function delSession(id) { ST.delS.run(id); }
function isDone(id) { return !!ST.isDone.get(id); }
function markDone(id) { ST.done.run(id); }
function isKnown(id) { return !!ST.isKnown.get(id); }
function addKnown(id) { ST.addKnown.run(id, Date.now() / 1000); }
function getLastMsg(id) { var r = ST.getM.get(id); return r ? r.last_msg_id : 0; }
function setLastMsg(id, m) { ST.setM.run(id, m); }

var locks = new Map();
async function withLock(nodeId, fn) {
  var attempts = 0;
  while (locks.get(nodeId)) {
    await sleep(100);
    attempts++;
    if (attempts > 300) { log('warn', 'Lock timeout ' + nodeId); return; } // 30 сек макс
  }
  locks.set(nodeId, true);
  try { return await fn(); }
  finally { locks.delete(nodeId); }
}

// ══════════════════════════════════════════
// TWIBOOST
// ══════════════════════════════════════════
var twClient = axios.create({ baseURL: 'https://twiboost.com/api/v2', timeout: 30000 });

async function twRequest(params) {
  params.key = CFG.TWIBOOST_KEY;
  try {
    var resp = await twClient.post('', new URLSearchParams(params).toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    if (resp.status >= 400) return { error: 'HTTP ' + resp.status };
    var data = resp.data;
    if (typeof data === 'string') try { return JSON.parse(data); } catch(e) { return { error: data.slice(0, 200) }; }
    return data;
  } catch (e) { return { error: e.message }; }
}

async function twBalance() {
  var r = await twRequest({ action: 'balance' });
  return parseFloat(r.balance) || 0;
}

async function twOrder(sid, link, qty, runs, interval) {
  var p = { action: 'add', service: String(sid), link: link, quantity: String(qty) };
  if (runs != null && interval != null) { p.runs = String(runs); p.interval = String(interval); }
  log('info', 'TW: s=' + sid + ' q=' + qty + ' link=' + link + (runs ? ' runs=' + runs + ' int=' + interval : ''));
  return retry(function() { return twRequest(p); }, 2, 3000);
}

async function twStatus(orderId) {
  return twRequest({ action: 'status', order: String(orderId) });
}

// ══════════════════════════════════════════
// FUNPAY HTTP
// ══════════════════════════════════════════
var jar = new CookieJar();
jar.setCookieSync('golden_key=' + CFG.FUNPAY_KEY + '; Domain=funpay.com; Path=/', 'https://funpay.com');

var fp = wrapper(axios.create({
  baseURL: 'https://funpay.com', timeout: 20000, jar: jar, withCredentials: true,
  headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  },
}));

var userId = null, csrfToken = null, username = '';
var lastCsrfRefresh = 0;

async function fpGet(url) {
  return retry(async function() {
    var resp = await fp.get(url);
    if (resp.status >= 400) throw new Error('HTTP ' + resp.status + ' on ' + url);
    return resp.data;
  }, 3, 2000);
}

function grabCsrf($) {
  var raw = $('body').attr('data-app-data');
  if (!raw) return;
  try {
    var d = JSON.parse(raw);
    var t = d['csrf-token'] || d.csrfToken;
    if (t) { csrfToken = t; lastCsrfRefresh = Date.now(); }
  } catch(e) {}
}

function getOrderStatus($item) { return $item.find('.tc-status').text().trim().toLowerCase(); }

async function sendMsg(nodeId, text) {
  if (!csrfToken) {
    await refreshCsrf();
    if (!csrfToken) return false;
  }

  // Автообновление CSRF если старше 10 мин
  if (Date.now() - lastCsrfRefresh > 10 * 60 * 1000) {
    await refreshCsrf();
  }

  var lastMsg = getLastMsg(nodeId);
  var body = new URLSearchParams({
    objects: JSON.stringify([]),
    request: JSON.stringify({
      action: 'chat_message',
      data: { node: nodeId, last_message: lastMsg, content: text }
    }),
    csrf_token: csrfToken,
  }).toString();

  try {
    var resp = await fp.post('/runner/', body, {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        'Accept': 'application/json, text/javascript, */*; q=0.01',
        'Referer': 'https://funpay.com/chat/?node=' + nodeId,
        'Origin': 'https://funpay.com',
      },
    });

    if (resp.status !== 200) { log('error', 'Send HTTP ' + resp.status); return false; }

    var parsed = resp.data;
    if (typeof parsed === 'string') try { parsed = JSON.parse(parsed); } catch(e) {}
    if (parsed && parsed.response === false) { log('error', 'Send response=false'); return false; }

    if (parsed && parsed.response && parsed.response.html) {
      var $r = cheerio.load(parsed.response.html);
      $r('.chat-msg-item').each(function(_, el) {
        var m = ($r(el).attr('id') || '').match(/message-(\d+)/);
        if (m) {
          var mid = parseInt(m[1]);
          ST.addSent.run(nodeId, mid);
          setLastMsg(nodeId, Math.max(lastMsg, mid));
        }
      });
    }

    log('info', '[' + nodeId + '] -> "' + text.slice(0, 60) + '"');
    return true;
  } catch (e) {
    if (e.response && e.response.status === 403) {
      log('warn', 'Send 403, обновляю CSRF');
      await refreshCsrf();
      // Одна повторная попытка после обновления CSRF
      try { return await sendMsg(nodeId, text); } catch(e2) {}
    }
    log('error', 'Send: ' + e.message);
    return false;
  }
}

async function refreshCsrf() {
  try {
    var h = await fpGet('/chat/');
    if (h) grabCsrf(cheerio.load(h));
    log('info', 'CSRF обновлён');
  } catch(e) {
    log('error', 'CSRF refresh: ' + e.message);
  }
}

// ══════════════════════════════════════════
// ИНИЦИАЛИЗАЦИЯ
// ══════════════════════════════════════════
async function fpInit() {
  log('info', 'Подключение к FunPay...');
  var html = await fpGet('/');
  var $ = cheerio.load(html);
  var rawData = $('body').attr('data-app-data');
  if (!rawData) throw new Error('Нет data-app-data — проверь FUNPAY_KEY');

  var ad;
  try { ad = JSON.parse(rawData); } catch(e) { throw new Error('Битый data-app-data'); }

  userId = ad.userId || ad.user_id;
  csrfToken = ad['csrf-token'] || ad.csrfToken;
  lastCsrfRefresh = Date.now();

  if (!userId || !csrfToken) throw new Error('Нет userId/CSRF — ключ невалидный');

  username = ($('.user-link-name').first().text().trim()) || ('ID:' + userId);
  log('info', 'FunPay OK: ' + username + ' (' + userId + ')');

  // Индексируем существующие заказы
  try {
    var h2 = await fpGet('/orders/trade');
    if (h2) {
      var $2 = cheerio.load(h2); grabCsrf($2);
      var skipped = 0;
      $2('.tc-item').each(function(_, el) {
        var m = ($2(el).attr('href') || '').match(/\/orders\/(\w+)/);
        if (!m) return;
        var st = getOrderStatus($2(el));
        if (isDone(m[1]) || isKnown(m[1]) || CFG.SKIP_STATUSES.some(function(s) { return st.includes(s); })) {
          addKnown(m[1]); skipped++;
        }
      });
      log('info', 'Пропущено старых: ' + skipped);
    }
  } catch(e) { log('warn', 'Index orders: ' + e.message); }

  await indexChats();
}

async function indexChats() {
  try {
    var html = await fpGet('/chat/');
    if (!html) return;
    var $ = cheerio.load(html); grabCsrf($);
    var count = 0;
    $('.contact-item').each(function(_, el) {
      var $c = $(el);
      var nodeId = parseInt($c.attr('data-id'));
      if (!nodeId) return;
      var um = ($c.html() || '').match(/\/users\/(\d+)/);
      if (um) { ST.setBN.run(um[1], nodeId); count++; }
      var name = $c.find('.media-user-name').text().trim();
      if (name) ST.setBN.run('name:' + name.toLowerCase(), nodeId);
    });
    log('info', 'Чатов: ' + count);
  } catch(e) { log('warn', 'Index chats: ' + e.message); }
}

// ══════════════════════════════════════════
// ЗАКАЗЫ
// ══════════════════════════════════════════
function matchProduct(text) {
  var lower = text.toLowerCase();
  for (var name in CFG.PRODUCT_KEYWORDS) {
    var keywords = CFG.PRODUCT_KEYWORDS[name];
    for (var i = 0; i < keywords.length; i++) {
      if (lower.includes(keywords[i].toLowerCase())) return name;
    }
  }
  return null;
}

function parseOrderItem($, el) {
  var $item = $(el);
  var hm = ($item.attr('href') || '').match(/\/orders\/(\w+)/);
  if (!hm) return null;
  var oid = hm[1], st = getOrderStatus($item);
  if (CFG.SKIP_STATUSES.some(function(s) { return st.includes(s); })) return null;
  if (!CFG.VALID_STATUSES.some(function(s) { return st.includes(s); })) return null;

  var buyer = $item.find('.media-user-name span').first().text().trim() || 'Unknown';
  var um = ($item.html() || '').match(/\/users\/(\d+)/);
  var bid = um ? um[1] : null;
  var title = $item.find('.order-desc > div').first().text().trim();
  if (!title) return null;

  var qty = 0;
  var qm = title.match(/(\d+)\s*шт/i);
  if (qm) qty = parseInt(qm[1]);

  var price = 0;
  var pm = $item.find('.tc-price').text().replace(/\s/g, '').replace(',', '.').match(/([\d.]+)/);
  if (pm) price = parseFloat(pm[1]) || 0;

  var prod = matchProduct(title);
  if (!prod) return null;
  var pd = CFG.PRODUCTS[prod];

  if (!qty && price > 0) qty = Math.floor(price / pd.price_per);
  qty = Math.min(Math.max(qty, pd.min), pd.max);

  var nodeId = null;
  if (bid) { var c = ST.getBN.get(bid); if (c) nodeId = c.node_id; }
  if (!nodeId) { var c2 = ST.getBN.get('name:' + buyer.toLowerCase()); if (c2) nodeId = c2.node_id; }

  return { order_id: oid, title: prod, quantity: qty, node_id: nodeId, buyer: buyer, buyer_id: bid, price: price };
}

async function getNodeIdFromOrder(orderId) {
  try {
    var html = await fpGet('/orders/' + orderId + '/');
    if (!html) return null;
    grabCsrf(cheerio.load(html));
    var m = html.match(/\/chat\/\?node=(\d+)/);
    return m ? parseInt(m[1]) : null;
  } catch(e) { return null; }
}

async function getNewOrders() {
  try {
    var html = await fpGet('/orders/trade');
    if (!html) return [];
    var $ = cheerio.load(html); grabCsrf($);
    var res = [];
    $('.tc-item').each(function(_, el) {
      var o = parseOrderItem($, el);
      if (!o || isKnown(o.order_id) || isDone(o.order_id)) return;
      res.push(o);
    });
    for (var i = 0; i < res.length; i++) {
      if (!res[i].node_id) {
        var nid = await getNodeIdFromOrder(res[i].order_id);
        if (nid) {
          res[i].node_id = nid;
          if (res[i].buyer_id) ST.setBN.run(res[i].buyer_id, nid);
        }
        await sleep(500);
      }
    }
    return res.filter(function(o) { return o.node_id; });
  } catch (e) { log('error', 'Orders: ' + e.message); return []; }
}

// ══════════════════════════════════════════
// ЧАТ
// ══════════════════════════════════════════
async function getNewMessages() {
  var sessions = ST.allS.all();
  if (!sessions.length) return [];

  var now = Date.now();
  var activeNodes = [];
  for (var i = 0; i < sessions.length; i++) {
    if (now - (sessions[i].updated_at * 1000) > CFG.SESSION_TTL_MS) {
      log('info', 'Сессия ' + sessions[i].node_id + ' истекла');
      ST.delS.run(sessions[i].node_id);
    } else {
      activeNodes.push(sessions[i].node_id);
    }
  }
  if (!activeNodes.length) return [];

  // Обновляем CSRF заодно
  try {
    var html = await fpGet('/chat/');
    if (html) grabCsrf(cheerio.load(html));
  } catch(e) {}

  var msgs = [];
  for (var j = 0; j < activeNodes.length; j++) {
    var nodeId = activeNodes[j];
    await withLock(nodeId, async function() {
      try { var m = await loadChat(nodeId); msgs.push.apply(msgs, m); } catch(e) {}
    });
    await sleep(600);
  }
  return msgs;
}

async function loadChat(nodeId) {
  var html = await fpGet('/chat/?node=' + nodeId);
  if (!html) return [];
  var $ = cheerio.load(html); grabCsrf($);
  var last = getLastMsg(nodeId);
  var mx = last;
  var res = [];

  $('.chat-msg-item').each(function(_, el) {
    var $item = $(el);
    var idMatch = ($item.attr('id') || '').match(/message-(\d+)/);
    if (!idMatch) return;
    var mid = parseInt(idMatch[1]);
    if (mid <= last) return;
    mx = Math.max(mx, mid);

    // Пропуск системных
    if ($item.find('.chat-msg-author-label').length > 0) return;
    // Пропуск своих (помеченных)
    if (ST.isSent.get(nodeId, mid)) return;
    // Пропуск своих (по userId)
    var authorLink = $item.find('.chat-msg-author-link');
    if (authorLink.length) {
      var href = authorLink.attr('href') || '';
      var authorMatch = href.match(/\/users\/(\d+)/);
      if (authorMatch && authorMatch[1] === String(userId)) return;
    }

    var text = $item.find('.chat-msg-text').text().trim();
    if (text) res.push({ node_id: nodeId, text: text });
  });

  if (mx > last) setLastMsg(nodeId, mx);
  return res;
}

async function initChatOffset(nodeId) {
  try {
    var html = await fpGet('/chat/?node=' + nodeId);
    if (!html) return;
    var $ = cheerio.load(html); grabCsrf($);
    var mx = 0;
    $('.chat-msg-item').each(function(_, el) {
      var m = ($(el).attr('id') || '').match(/message-(\d+)/);
      if (m) mx = Math.max(mx, parseInt(m[1]));
    });
    setLastMsg(nodeId, mx);
  } catch(e) {}
}

// ══════════════════════════════════════════
// ЛОГИКА
// ══════════════════════════════════════════
var S = { LINK: 1, INTERVAL: 2, SETUP: 3, CONFIRM: 4, FALLBACK: 99 };
var YES = ['да', 'yes', '+', 'ок', 'ok', 'давай', 'конечно', 'го'];
var NO = ['нет', 'no', '-', 'не', 'неа'];
var CANCEL = ['отмена', 'cancel', 'стоп', 'stop', 'сброс', 'reset'];

async function onNewOrder(o) {
  if (isDone(o.order_id) || isKnown(o.order_id)) return;
  addKnown(o.order_id);

  notifyAdmin('💰 <b>Новый заказ!</b>\n#' + o.order_id + ': ' + o.title + ' x' + o.quantity + '\nПокупатель: ' + o.buyer + '\nЦена: ' + o.price + ' ₽');

  await withLock(o.node_id, async function() {
    var existingSession = getSession(o.node_id);
    if (existingSession) {
      ST.addQueue.run(o.order_id, o.node_id, o.title, o.quantity, o.buyer, 'pending', Date.now() / 1000);
      log('info', '[' + o.order_id + '] В очередь');
      await sendMsg(o.node_id,
        '📦 Получен ещё один заказ!\n' +
        '🆔 #' + o.order_id + '\n' +
        o.title + ' — ' + o.quantity + ' шт.\n\n' +
        'Будет обработан после текущего.'
      );
      return;
    }

    var pd = CFG.PRODUCTS[o.title]; if (!pd) return;
    if (o.quantity < pd.min) {
      await sendMsg(o.node_id, 'Минимум для "' + o.title + '" — ' + pd.min + ' шт.');
      markDone(o.order_id); return;
    }

    await initChatOffset(o.node_id);
    saveSession(o.node_id, {
      stage: S.LINK, order_id: o.order_id,
      product: o.title, quantity: o.quantity, link: null,
    });

    await sendMsg(o.node_id,
      '━━━━━━━━━━━━━━━━━━━━━\n' +
      '🎉 Заказ получен!\n' +
      '━━━━━━━━━━━━━━━━━━━━━\n\n' +
      '🆔 #' + o.order_id + '\n' +
      '📦 ' + o.title + '\n' +
      '🔢 ' + o.quantity + ' шт.\n\n' +
      '📎 Отправьте ссылку на канал (t.me/...)\n' +
      '💡 «отмена» — отменить'
    );
    log('info', '[' + o.order_id + '] Сессия создана');
  });
}

async function processQueue(nodeId) {
  while (true) {
    var next = ST.getQueue.get(nodeId);
    if (!next) break;

    log('info', 'Очередь: ' + next.order_id);
    ST.updateQS.run('processing', next.order_id);

    var pd = CFG.PRODUCTS[next.product];
    if (!pd || next.quantity < pd.min) {
      await sendMsg(nodeId, 'Заказ #' + next.order_id + ': минимум ' + (pd ? pd.min : '?') + ' шт.');
      markDone(next.order_id);
      ST.updateQS.run('skipped', next.order_id);
      continue;
    }

    saveSession(nodeId, {
      stage: S.LINK, order_id: next.order_id,
      product: next.product, quantity: next.quantity, link: null,
    });

    await sendMsg(nodeId,
      '━━━━━━━━━━━━━━━━━━━━━\n' +
      '📋 Следующий заказ\n' +
      '━━━━━━━━━━━━━━━━━━━━━\n\n' +
      '🆔 #' + next.order_id + '\n' +
      next.product + ' — ' + next.quantity + ' шт.\n\n' +
      '📎 Отправьте ссылку (t.me/...)'
    );
    break;
  }
}

async function onMessage(nodeId, text) {
  await withLock(nodeId, async function() {
    var s = getSession(nodeId); if (!s) return;
    text = text.trim(); if (!text) return;
    log('info', '[' + nodeId + '] stage=' + s.stage + ' "' + text.slice(0, 60) + '"');

    if (CANCEL.includes(text.toLowerCase())) {
      await sendMsg(nodeId, '🚫 Заказ #' + s.order_id + ' отменён.');
      markDone(s.order_id);
      ST.updateQS.run('canceled', s.order_id);
      delSession(nodeId);
      notifyAdmin('🚫 Заказ #' + s.order_id + ' отменён покупателем');
      await processQueue(nodeId);
      return;
    }

    if (s.stage === S.FALLBACK) {
      var l = text.toLowerCase();
      if (YES.includes(l)) { await executeOrder(nodeId, s, false); }
      else if (NO.includes(l)) {
        s.stage = S.LINK; s.link = null; saveSession(nodeId, s);
        await sendMsg(nodeId, '📎 Отправьте ссылку заново.');
      } else { await sendMsg(nodeId, 'ДА или НЕТ?'); }
      return;
    }

    if (s.stage === S.LINK) {
      var m = text.match(/(https?:\/\/)?(t\.me\/[\w_/+]+)/i);
      if (m) {
        s.link = 'https://' + m[2]; s.stage = S.INTERVAL; saveSession(nodeId, s);
        await sendMsg(nodeId,
          '✅ Ссылка: ' + s.link + '\n\n' +
          '⏱ Растянуть по времени?\n' +
          '  ДА — настроить интервалы\n' +
          '  НЕТ — запустить сразу'
        );
      } else {
        await sendMsg(nodeId, 'Не распознал ссылку. Формат: t.me/название');
      }

    } else if (s.stage === S.INTERVAL) {
      var ll = text.toLowerCase();
      if (YES.includes(ll)) {
        s.stage = S.SETUP; saveSession(nodeId, s);
        var pd2 = CFG.PRODUCTS[s.product];
        var minPer = pd2 ? pd2.min : 10;
        var suggest = Math.min(s.quantity, Math.max(minPer, Math.ceil(s.quantity / 5)));
        await sendMsg(nodeId,
          '⚙️ Введите: [кол-во за раз] [пауза мин]\n' +
          'Всего: ' + s.quantity + ' шт. | Мин: ' + minPer + '\n' +
          'Пример: ' + suggest + ' 30'
        );
      } else if (NO.includes(ll)) {
        await executeOrder(nodeId, s, false);
      } else { await sendMsg(nodeId, 'ДА или НЕТ?'); }

    } else if (s.stage === S.SETUP) {
      var p = text.split(/[\s,;]+/);
      var perRun = parseInt(p[0]), interval = parseInt(p[1]);
      var pd3 = CFG.PRODUCTS[s.product];
      var minQ = pd3 ? pd3.min : 10;

      if (p.length < 2 || !perRun || !interval) {
        await sendMsg(nodeId, 'Нужно два числа. Пример: ' + Math.min(s.quantity, 100) + ' 60');
      } else if (perRun < minQ) {
        await sendMsg(nodeId, 'Минимум: ' + minQ + ' за раз.');
      } else if (perRun > s.quantity) {
        await sendMsg(nodeId, 'Максимум: ' + s.quantity + ' за раз.');
      } else if (interval < 1) {
        await sendMsg(nodeId, 'Пауза минимум 1 мин.');
      } else {
        s.per_run = perRun; s.interval = interval; s.stage = S.CONFIRM; saveSession(nodeId, s);
        var runs = Math.ceil(s.quantity / perRun);
        var totalMin = runs * interval;
        await sendMsg(nodeId,
          '━━━━━━━━━━━━━━━━━━━━━\n' +
          '📋 Подтвердите\n' +
          '━━━━━━━━━━━━━━━━━━━━━\n\n' +
          s.quantity + ' шт. по ' + perRun + ' / ' + interval + ' мин.\n' +
          'Запусков: ' + runs + '\n' +
          'Время: ~' + totalMin + ' мин (' + (totalMin / 60).toFixed(1) + ' ч.)\n\n' +
          'ДА / НЕТ?'
        );
      }

    } else if (s.stage === S.CONFIRM) {
      var lll = text.toLowerCase();
      if (YES.includes(lll)) { await executeOrder(nodeId, s, true); }
      else if (NO.includes(lll)) {
        s.stage = S.SETUP; saveSession(nodeId, s);
        await sendMsg(nodeId, '🔄 Введите заново: [кол-во] [пауза мин]');
      } else { await sendMsg(nodeId, 'ДА или НЕТ?'); }
    }
  });
}

async function executeOrder(nodeId, s, drip) {
  var pd = CFG.PRODUCTS[s.product];
  if (!pd) { delSession(nodeId); return; }

  await sendMsg(nodeId,
    '⏳ Создаю заказ...\n' +
    s.product + ' — ' + s.quantity + ' шт.\n' +
    '🔗 ' + s.link + '\n' +
    (drip ? '⏱ По ' + s.per_run + ' / ' + s.interval + ' мин.' : '⚡ Моментальный')
  );

  var res;
  if (drip) {
    var runs = Math.ceil(s.quantity / s.per_run);
    res = await twOrder(pd.service_id, s.link, s.quantity, runs, s.interval);
  } else {
    res = await twOrder(pd.service_id, s.link, s.quantity);
  }

  if (res && res.order) {
    log('info', 'TW#' + res.order + ' создан');
    ST.addTw.run(String(res.order), s.order_id, nodeId, s.product, s.quantity, s.link, 'processing', Date.now() / 1000);

    await sendMsg(nodeId,
      '━━━━━━━━━━━━━━━━━━━━━\n' +
      '🚀 Заказ запущен!\n' +
      '━━━━━━━━━━━━━━━━━━━━━\n\n' +
      '🆔 ' + res.order + '\n' +
      s.product + ' — ' + s.quantity + ' шт.\n' +
      '🔗 ' + s.link + '\n' +
      (drip ? '⏱ По ' + s.per_run + ' / ' + s.interval + ' мин.\n' : '⚡ Моментальный\n') +
      '\n📊 Статус: В процессе\n' +
      '💡 Уведомлю о завершении.\n' +
      '❗ Не удаляйте канал до окончания.'
    );

    notifyAdmin('🚀 <b>Заказ запущен!</b>\nFP: #' + s.order_id + '\nTW: #' + res.order + '\n' + s.product + ' x' + s.quantity + '\n🔗 ' + s.link);

    markDone(s.order_id);
    ST.updateQS.run('done', s.order_id);
    delSession(nodeId);
    await processQueue(nodeId);

  } else {
    var errMsg = (res && res.error) ? res.error : JSON.stringify(res) || 'Неизвестная ошибка';
    log('error', 'TW fail: ' + errMsg);
    notifyAdmin('⚠️ <b>Ошибка TW!</b>\nFP: #' + s.order_id + '\n' + errMsg);

    if (drip) {
      await sendMsg(nodeId,
        '⚠️ Растяжка не сработала: ' + errMsg + '\n\n' +
        'Запустить всё сразу (' + s.quantity + ')?\nДА / НЕТ'
      );
      s.stage = S.FALLBACK; s.per_run = null; s.interval = null;
      saveSession(nodeId, s);
    } else {
      await sendMsg(nodeId, '⚠️ Ошибка: ' + errMsg + '\n📎 Попробуйте другую ссылку.');
      s.stage = S.LINK; s.link = null; saveSession(nodeId, s);
    }
  }
}

// ══════════════════════════════════════════
// СТАТУСЫ TW
// ══════════════════════════════════════════
async function checkTwStatuses() {
  var active = ST.activeTw.all();
  if (!active.length) return;

  for (var i = 0; i < active.length; i++) {
    var order = active[i];
    try {
      var res = await twStatus(order.tw_order_id);
      if (!res || res.error) continue;
      var status = (res.status || '').toLowerCase();
      var remains = res.remains || 0;

      if (status === 'completed') {
        ST.updateTw.run('completed', order.tw_order_id);
        await sendMsg(order.node_id,
          '━━━━━━━━━━━━━━━━━━━━━\n' +
          '✅ Заказ выполнен!\n' +
          '━━━━━━━━━━━━━━━━━━━━━\n\n' +
          order.product + ' — ' + order.quantity + ' шт.\n' +
          '🔗 ' + order.link + '\n\n' +
          '✨ Подписчики добавлены!\n' +
          '💎 Гарантия 30 дней.\n' +
          'Спасибо за покупку! 🙏'
        );
        notifyAdmin('✅ <b>Завершён!</b>\nTW#' + order.tw_order_id + '\n' + order.product + ' x' + order.quantity);
        log('info', 'TW#' + order.tw_order_id + ' завершён');
      } else if (status === 'partial') {
        ST.updateTw.run('partial', order.tw_order_id);
        await sendMsg(order.node_id, '⚠️ Заказ ' + order.tw_order_id + ' частично выполнен. Осталось: ' + remains + '. Средства за остаток возвращены.');
        notifyAdmin('⚠️ <b>Частично</b>\nTW#' + order.tw_order_id + ' осталось: ' + remains);
      } else if (status === 'canceled' || status === 'cancelled' || status === 'refunded') {
        ST.updateTw.run('canceled', order.tw_order_id);
        await sendMsg(order.node_id, '❌ Заказ ' + order.tw_order_id + ' отменён. Средства возвращены.');
        notifyAdmin('❌ <b>Отменён</b>\nTW#' + order.tw_order_id);
      }
    } catch (e) { log('error', 'StatusCheck: ' + e.message); }
    await sleep(1000);
  }
}

// ══════════════════════════════════════════
// ПЕРИОДИЧЕСКАЯ ПРОВЕРКА ЗДОРОВЬЯ
// ══════════════════════════════════════════
var healthErrors = 0;

async function healthCheck() {
  try {
    var html = await fpGet('/');
    if (!html || !html.includes('data-app-data')) {
      healthErrors++;
      log('error', 'Health: FunPay не отвечает (' + healthErrors + ')');
      if (healthErrors >= 3) {
        notifyAdmin('🔴 <b>FunPay не отвечает!</b>\nОшибок подряд: ' + healthErrors + '\nВозможно ключ слетел.');
      }
    } else {
      if (healthErrors > 0) log('info', 'Health: FunPay восстановлен');
      healthErrors = 0;
      grabCsrf(cheerio.load(html));
    }
  } catch(e) {
    healthErrors++;
    log('error', 'Health: ' + e.message);
  }
}

// ══════════════════════════════════════════
// ЗАПУСК
// ══════════════════════════════════════════
async function main() {
  await fpInit();

  var balance = await twBalance();
  log('info', 'Twiboost: ' + balance.toFixed(2) + ' ₽');

  if (balance < CFG.LOW_BALANCE_LEVEL) {
    notifyAdmin('⚠️ <b>Низкий баланс Twiboost!</b>\n' + balance.toFixed(2) + ' ₽');
  }

  await notifyAdmin(
    '🟢 <b>Бот запущен!</b>\n' +
    '👤 ' + username + '\n' +
    '💰 Баланс TW: ' + balance.toFixed(2) + ' ₽'
  );

  // CSRF обновление каждые 4 мин
  setInterval(function() { refreshCsrf().catch(function(){}); }, 240000);

  // Health check каждые 3 мин
  setInterval(function() { healthCheck().catch(function(){}); }, 180000);

  // Проверка баланса каждые 15 мин
  setInterval(async function() {
    try {
      var bal = await twBalance();
      if (bal < CFG.LOW_BALANCE_LEVEL) {
        notifyAdmin('⚠️ <b>Низкий баланс!</b>\n' + bal.toFixed(2) + ' ₽');
      }
    } catch(e) {}
  }, 15 * 60 * 1000);

  // Переиндексация чатов каждые 10 мин
  setInterval(function() { indexChats().catch(function(){}); }, 600000);

  log('info', '🟢 Бот работает!\n');

  // Заказы
  (async function() { while (true) {
    try {
      var orders = await getNewOrders();
      for (var i = 0; i < orders.length; i++) {
        log('info', '📦 ' + orders[i].title + ' x' + orders[i].quantity + ' от ' + orders[i].buyer + ' [' + orders[i].order_id + '] ' + orders[i].price + ' ₽');
        await onNewOrder(orders[i]);
      }
    } catch (e) { log('error', 'O: ' + e.message); }
    await sleep(CFG.POLL_MS);
  }})();

  // Чат
  (async function() { while (true) {
    try {
      var messages = await getNewMessages();
      for (var i = 0; i < messages.length; i++) {
        log('info', '💬 [' + messages[i].node_id + ']: "' + messages[i].text.slice(0, 80) + '"');
        await onMessage(messages[i].node_id, messages[i].text);
      }
    } catch (e) { log('error', 'C: ' + e.message); }
    await sleep(CFG.CHAT_POLL_MS);
  }})();

  // Статусы TW
  (async function() { while (true) {
    try { await checkTwStatuses(); }
    catch (e) { log('error', 'S: ' + e.message); }
    await sleep(CFG.STATUS_CHECK_MS);
  }})();
}

process.on('SIGINT', function() { log('info', '🛑 Стоп'); db.close(); process.exit(0); });
process.on('uncaughtException', function(e) {
  log('error', 'UNCAUGHT: ' + e.message);
  notifyAdmin('🔥 <b>CRASH!</b>\n' + e.message);
});
process.on('unhandledRejection', function(e) {
  log('error', 'REJECTION: ' + e);
});

main().catch(function(e) {
  log('error', 'FATAL: ' + e.message);
  notifyAdmin('🔥 <b>FATAL!</b>\n' + e.message);
  process.exit(1);
});