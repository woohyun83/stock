'use strict';

// JSON REST API router (/api/...) for mobile and web clients.
// Shares session/cookie auth with the existing Pug web app and reuses the same
// stock data logic (include/stock_service.js) as the Socket.IO handlers.

const express = require('express');
const defaultDb = require('./db.js');
const defaultStock = require('./stock.js');
const defaultStockService = require('./stock_service.js');

function sanitizeUser(userInfo) {
  if (!userInfo || typeof userInfo !== 'object') return null;
  return {
    id: userInfo.id,
    name: userInfo.name,
    email: userInfo.email,
    profile: userInfo.profile,
    admin_yn: userInfo.admin_yn
  };
}

function pickQuery(q, key) {
  const v = q ? q[key] : undefined;
  if (Array.isArray(v)) return v[v.length - 1];
  return v;
}

function parseMembers(q) {
  const raw = q ? q.members : undefined;
  if (raw === undefined || raw === null || raw === '') return undefined;
  const parts = [];
  const values = Array.isArray(raw) ? raw : [raw];
  for (const v of values) {
    for (const piece of String(v).split(',')) {
      const trimmed = piece.trim();
      if (trimmed) parts.push(trimmed);
    }
  }
  return parts.length ? parts : undefined;
}

function isTruthy(val) {
  if (val === true || val === 1) return true;
  const s = String(val).trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

function payloadFromQuery(q) {
  const payload = {
    date: pickQuery(q, 'date'),
    code: pickQuery(q, 'code'),
    market: pickQuery(q, 'market'),
    name: pickQuery(q, 'name'),
    members: parseMembers(q),
    page: pickQuery(q, 'page'),
    pageSize: pickQuery(q, 'pageSize'),
    sortKey: pickQuery(q, 'sortKey'),
    sortDir: pickQuery(q, 'sortDir')
  };
  const topN = pickQuery(q, 'topN');
  if (topN !== undefined) payload.topN = topN;
  const sortBy5d = pickQuery(q, 'sortBy5dSum');
  if (sortBy5d !== undefined) payload.sortBy5dSum = isTruthy(sortBy5d);
  return payload;
}

function createApiRouter(deps = {}) {
  const db = deps.db || defaultDb;
  const stockLib = deps.stock || defaultStock;
  const stockService = deps.stockService || defaultStockService;
  const router = express.Router();

  function getRedis() {
    return deps.clientSession || global.clientSession;
  }
  function getStockDeps() {
    return { clientSession: getRedis(), stock: stockLib };
  }

  // Wrap an async handler and map ServiceError / unexpected errors to JSON responses.
  const wrap = (fn) => (req, res, next) => {
    Promise.resolve()
      .then(() => fn(req, res, next))
      .catch((err) => {
        const status = err && (err.status || err.statusCode);
        if (status && status >= 400 && status < 500) {
          return res.status(status).json({ error: err.message || 'bad request' });
        }
        console.error('API error:', err && err.stack ? err.stack : err);
        return res.status(500).json({ error: 'internal server error' });
      });
  };

  function requireAuth(req, res, next) {
    if (req.session && req.session.login && req.session.userInfo && req.session.userInfo.id) {
      return next();
    }
    return res.status(401).json({ error: 'unauthorized' });
  }

  function requireAdmin(req, res, next) {
    if (req.session && req.session.login && req.session.userInfo && req.session.userInfo.admin_yn === 'Y') {
      return next();
    }
    return res.status(403).json({ error: 'forbidden' });
  }

  async function pingRedis() {
    const redis = getRedis();
    if (!redis || typeof redis.ping !== 'function') return false;
    try {
      const pong = await redis.ping();
      return pong === 'PONG' || pong === true || pong === 1;
    } catch (e) {
      return false;
    }
  }

  // ---------------- Health ----------------

  router.get('/health', wrap(async (req, res) => {
    const redisOk = await pingRedis();
    res.json({
      status: 'ok',
      time: new Date().toISOString(),
      uptime: process.uptime(),
      redis: redisOk ? 'ok' : 'unavailable'
    });
  }));

  // ---------------- Auth (same cookie session as the web app) ----------------

  router.post('/auth/login', wrap(async (req, res) => {
    const body = req.body || {};
    const id = body.id !== undefined ? body.id : (body.userId !== undefined ? body.userId : (body.mb_id !== undefined ? body.mb_id : body.user_id));
    const password = body.password !== undefined ? body.password : body.mb_password;
    if (id === undefined || id === null || String(id).trim() === '' || password === undefined || password === null || String(password) === '') {
      return res.status(400).json({ error: 'id and password are required' });
    }

    let userInfo;
    try {
      userInfo = await db.login(String(id), String(password));
    } catch (e) {
      userInfo = { result: false };
    }
    if (!userInfo || !userInfo.result) {
      return res.status(401).json({ error: 'invalid credentials' });
    }

    req.session.login = true;
    req.session.userInfo = userInfo;
    const respond = () => res.json({ result: true, user: sanitizeUser(userInfo) });
    if (typeof req.session.save === 'function') {
      req.session.save((err) => {
        if (err) {
          console.error('session save error:', err);
          return res.status(500).json({ error: 'internal server error' });
        }
        respond();
      });
    } else {
      respond();
    }
  }));

  router.post('/auth/logout', (req, res, next) => {
    if (!req.session || typeof req.session.destroy !== 'function') {
      return res.json({ result: true });
    }
    req.session.destroy((err) => {
      if (err) return next(err);
      try { res.clearCookie('connect.sid'); } catch (e) { /* ignore */ }
      return res.json({ result: true });
    });
  });

  router.get('/auth/me', requireAuth, wrap(async (req, res) => {
    const id = req.session.userInfo.id;
    let latest = null;
    try {
      const raw = await getRedis().get('user_' + id);
      if (raw) latest = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch (e) { latest = null; }
    if (latest) {
      req.session.userInfo = Object.assign({}, latest, { result: true });
    }
    const user = sanitizeUser(latest || req.session.userInfo);
    if (!user) return res.status(401).json({ error: 'unauthorized' });
    return res.json({ result: true, user });
  }));

  // ---------------- Stocks ----------------

  router.get('/stocks/dates', wrap(async (req, res) => {
    const dates = await stockService.getStockDates(getStockDeps());
    res.json({ dates, latest: dates.length ? dates[dates.length - 1] : null });
  }));

  router.get('/stocks/locate', wrap(async (req, res) => {
    const payload = payloadFromQuery(req.query);
    const result = await stockService.locateStock(payload, getStockDeps());
    res.json(result);
  }));

  router.get('/stocks', wrap(async (req, res) => {
    const payload = payloadFromQuery(req.query);
    const result = await stockService.queryStocks(payload, getStockDeps());
    res.json(result);
  }));

  router.get('/stocks/:code/history', wrap(async (req, res) => {
    const result = await stockService.getStockHistory(req.params.code, pickQuery(req.query, 'start'), pickQuery(req.query, 'end'), getStockDeps());
    res.json(result);
  }));

  router.get('/stocks/:code', wrap(async (req, res) => {
    const result = await stockService.getStockByCode(pickQuery(req.query, 'date'), req.params.code, getStockDeps());
    res.json(result);
  }));

  router.delete('/stocks/dates/:date', requireAuth, wrap(async (req, res) => {
    const date = String(req.params.date || '');
    if (!stockService.isValidDateStr(date)) {
      return res.status(400).json({ error: 'invalid date, expected YYYYMMDD' });
    }
    const result = await stockLib.delete_stock_date({ date });
    res.json(result);
  }));

  // ---------------- Industries / Themes ----------------

  router.get('/industries', wrap(async (req, res) => {
    const result = await stockService.getIndustryThemeList(pickQuery(req.query, 'date'), getStockDeps());
    res.json({ date: result.date, industries: result.industries });
  }));

  router.get('/themes', wrap(async (req, res) => {
    const result = await stockService.getIndustryThemeList(pickQuery(req.query, 'date'), getStockDeps());
    res.json({ date: result.date, themes: result.themes });
  }));

  // ---------------- Watchlist (per logged-in user) ----------------

  router.get('/watchlist', requireAuth, wrap(async (req, res) => {
    const map = await stockService.getWatchlist(req.session.userInfo.id, getStockDeps());
    res.json({ watchlist: stockService.watchlistToArray(map) });
  }));

  router.post('/watchlist', requireAuth, wrap(async (req, res) => {
    const body = req.body || {};
    const code = body.code !== undefined && body.code !== null ? String(body.code).trim() : '';
    if (!code) return res.status(400).json({ error: 'code is required' });
    if (!/^[0-9A-Za-z.]{1,12}$/.test(code)) return res.status(400).json({ error: 'invalid code' });
    const name = body.name !== undefined && body.name !== null ? String(body.name) : '';
    const map = await stockService.addWatchlist(req.session.userInfo.id, code, name, getStockDeps());
    res.json({ result: true, watchlist: stockService.watchlistToArray(map) });
  }));

  router.delete('/watchlist/:code', requireAuth, wrap(async (req, res) => {
    const code = String(req.params.code || '').trim();
    if (!code) return res.status(400).json({ error: 'invalid code' });
    const map = await stockService.removeWatchlist(req.session.userInfo.id, code, getStockDeps());
    res.json({ result: true, watchlist: stockService.watchlistToArray(map) });
  }));

  // ---------------- Lotto (logged-in users, same as /lotto web page) ----------------

  router.get('/lotto/week', requireAuth, wrap(async (req, res) => {
    const result = await db.get_lotto_week();
    res.json(result);
  }));

  router.get('/lotto', requireAuth, wrap(async (req, res) => {
    let year = pickQuery(req.query, 'year');
    let week = pickQuery(req.query, 'week');
    if (week === undefined || week === null || String(week).trim() === '') {
      const cur = await db.get_lotto_week();
      year = year || cur.year;
      week = cur.week;
    }
    if (year === undefined || year === null || String(year).trim() === '') {
      year = String(new Date().getFullYear());
    }
    if (!/^\d+$/.test(String(week))) {
      return res.status(400).json({ error: 'invalid week' });
    }
    const result = await db.get_lotto({ year: String(year), week: String(week) });
    res.json(result);
  }));

  router.post('/lotto/make', requireAuth, wrap(async (req, res) => {
    const result = await db.make_lotto();
    res.json(result);
  }));

  // ---------------- Config (admin) ----------------

  router.get('/config', requireAuth, wrap(async (req, res) => {
    const cfg = await db.get_config();
    res.json(cfg);
  }));

  router.post('/config', requireAuth, requireAdmin, wrap(async (req, res) => {
    const body = req.body || {};
    const cfg = {};
    if (body.websocketIp !== undefined) cfg.websocketIp = body.websocketIp;
    if (body.websocketPort !== undefined) cfg.websocketPort = body.websocketPort;
    if (body.filterUrl !== undefined) cfg.filterUrl = body.filterUrl;
    if (Object.keys(cfg).length === 0) {
      return res.status(400).json({ error: 'no config fields provided' });
    }
    const ok = await db.set_config(cfg);
    res.json({ result: !!ok });
  }));

  // Unknown /api routes -> JSON 404
  router.use((req, res) => {
    res.status(404).json({ error: 'not found' });
  });

  // Router-level error handler
  router.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    const status = err && (err.status || err.statusCode) || 500;
    if (status >= 500) console.error('API router error:', err && err.stack ? err.stack : err);
    res.status(status).json({ error: status >= 500 ? 'internal server error' : (err.message || 'bad request') });
  });

  return router;
}

module.exports = {
  createApiRouter,
  create: createApiRouter,
  sanitizeUser
};
