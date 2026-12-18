'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const session = require('express-session');

const { FakeRedis, seedStockData, seedUsers } = require('./fake_redis.js');
const db = require('../include/db.js');
const stock = require('../include/stock.js');
const stockService = require('../include/stock_service.js');
const { createApiRouter } = require('../include/api_router.js');

function buildTestApp(redis) {
  const app = express();
  app.use(bodyParser.urlencoded({ extended: true }));
  app.use(bodyParser.json());
  // same global CORS setup as app.js
  app.use(cors({ origin: true, credentials: true }));
  app.use(session({
    secret: 'test secret',
    resave: false,
    saveUninitialized: false
  }));
  app.use('/api', createApiRouter({ clientSession: redis, db, stock, stockService }));
  // mirror the /api JSON error handler in app.js
  app.use(function (err, req, res, next) {
    if (req.path && req.path.indexOf('/api') === 0) {
      const status = err && (err.status || err.statusCode) || 500;
      if (status === 400 || (err && err.type === 'entity.parse.failed')) {
        return res.status(400).json({ error: 'invalid request body' });
      }
      return res.status(status).json({ error: status >= 500 ? 'internal server error' : 'bad request' });
    }
    return next(err);
  });
  return app;
}

function extractSessionCookie(setCookies, previous) {
  const keep = [];
  for (const c of setCookies || []) {
    const pair = c.split(';')[0];
    if (pair.startsWith('connect.sid=')) keep.push(pair);
  }
  if (keep.length) return keep[keep.length - 1];
  return previous;
}

test('REST API integration with in-memory Redis stub', async (t) => {
  const redis = new FakeRedis();
  await seedStockData(redis);
  await seedUsers(redis);
  global.clientSession = redis;

  const app = buildTestApp(redis);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function api(path, opts = {}) {
    const headers = Object.assign({}, opts.headers || {});
    if (opts.cookie) headers.cookie = opts.cookie;
    let body;
    if (opts.body !== undefined) {
      if (typeof opts.body === 'string') {
        body = opts.body;
        headers['content-type'] = headers['content-type'] || 'application/json';
      } else {
        body = JSON.stringify(opts.body);
        headers['content-type'] = 'application/json';
      }
    }
    const res = await fetch(base + path, { method: opts.method || 'GET', headers, body, redirect: 'manual' });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) { json = { raw: text }; }
    const setCookies = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
    return { status: res.status, json, setCookies, headers: res.headers };
  }

  let adminCookie = null;
  let userCookie = null;

  try {
    await t.test('GET /api/health', async () => {
      const r = await api('/api/health', { headers: { origin: 'http://mobile.local' } });
      assert.equal(r.status, 200);
      assert.equal(r.json.status, 'ok');
      assert.equal(r.json.redis, 'ok');
      assert.ok(r.json.time);
      assert.equal(r.headers.get('access-control-allow-origin'), 'http://mobile.local');
      assert.equal(r.headers.get('access-control-allow-credentials'), 'true');
    });

    await t.test('CORS preflight for /api', async () => {
      const res = await fetch(base + '/api/stocks', {
        method: 'OPTIONS',
        headers: {
          origin: 'http://mobile.local',
          'access-control-request-method': 'GET'
        }
      });
      assert.ok(res.status === 204 || res.status === 200);
      assert.equal(res.headers.get('access-control-allow-origin'), 'http://mobile.local');
      assert.equal(res.headers.get('access-control-allow-credentials'), 'true');
    });

    await t.test('GET /api/auth/me without session -> 401', async () => {
      const r = await api('/api/auth/me');
      assert.equal(r.status, 401);
      assert.equal(r.json.error, 'unauthorized');
    });

    await t.test('POST /api/auth/login rejects bad credentials / unknown user', async () => {
      let r = await api('/api/auth/login', { method: 'POST', body: { mb_id: 'admin', mb_password: 'wrong' } });
      assert.equal(r.status, 401);
      assert.equal(r.json.error, 'invalid credentials');

      r = await api('/api/auth/login', { method: 'POST', body: { id: 'nobody', password: 'x' } });
      assert.equal(r.status, 401);

      r = await api('/api/auth/login', { method: 'POST', body: {} });
      assert.equal(r.status, 400);
    });

    await t.test('POST /api/auth/login (admin) sets session cookie and hides password', async () => {
      const r = await api('/api/auth/login', { method: 'POST', body: { mb_id: 'admin', mb_password: 'admin' } });
      assert.equal(r.status, 200);
      assert.equal(r.json.result, true);
      assert.equal(r.json.user.id, 'admin');
      assert.equal(r.json.user.admin_yn, 'Y');
      assert.equal(r.json.user.password, undefined);
      adminCookie = extractSessionCookie(r.setCookies, adminCookie);
      assert.ok(adminCookie, 'session cookie should be set');

      const me = await api('/api/auth/me', { cookie: adminCookie });
      assert.equal(me.status, 200);
      assert.equal(me.json.user.id, 'admin');
    });

    await t.test('GET /api/stocks/dates', async () => {
      const r = await api('/api/stocks/dates');
      assert.equal(r.status, 200);
      assert.deepEqual(r.json.dates, ['20250102', '20250103', '20250106', '20250107']);
      assert.equal(r.json.latest, '20250107');
    });

    await t.test('GET /api/stocks?date=20250107 default sort and enrichment', async () => {
      const r = await api('/api/stocks?date=20250107');
      assert.equal(r.status, 200);
      assert.equal(r.json.date, '20250107');
      assert.equal(r.json.page, 1);
      assert.equal(r.json.pageSize, 10);
      assert.equal(r.json.totalItems, 4);
      assert.equal(r.json.totalPages, 1);
      assert.equal(r.json.stocks.length, 4);

      const byCode = Object.fromEntries(r.json.stocks.map(s => [s.code, s]));
      assert.equal(byCode['005930'].prevTradeVolume, 150);
      assert.equal(byCode['005930'].pctChange, 33.33);
      assert.deepEqual(byCode['005930'].pctIncreases5, [20, 25]);
      assert.equal(byCode['000660'].pctChange, 100);
      assert.deepEqual(byCode['000660'].pctIncreases5, [10, -18]);
      assert.equal(byCode['035720'].pctChange, -50);
      assert.deepEqual(byCode['035720'].pctIncreases5, [0, 20]);
      assert.equal(byCode['247540'].pctChange, 100);
      assert.deepEqual(byCode['247540'].pctIncreases5, [100, -50]);
      // default sort by pctChange desc
      assert.equal(r.json.stocks[0].pctChange, 100);
      assert.equal(r.json.stocks[r.json.stocks.length - 1].code, '035720');
      // no temporary fields leaked
      for (const s of r.json.stocks) {
        assert.equal(s._pct, undefined);
        assert.equal(s._5dSum, undefined);
        assert.equal(s._pctIncreases5, undefined);
        assert.equal(s._sortVal, undefined);
      }
      // industry aggregation (prev day 20250106: 반도체 150+90=240, cur 200+180=380 => +58.33)
      const ind = Object.fromEntries(r.json.industryList.map(i => [i.induty_name, i]));
      assert.equal(ind['반도체'].tradeVolume, 380);
      assert.equal(ind['반도체'].prevTradeVolume, 240);
      assert.equal(ind['반도체'].pctChange, 58.33);
      assert.equal(r.json.industryList[0].induty_name, '2차전지');
      assert.equal(ind['서비스'].pctChange, -50);
      assert.ok(r.json.themeList.find(x => x.induty_name === 'AI'));
      assert.equal(r.json.themeList[0].induty_name, 'AI');
    });

    await t.test('GET /api/stocks without date defaults to latest', async () => {
      const r = await api('/api/stocks');
      assert.equal(r.status, 200);
      assert.equal(r.json.date, '20250107');
      assert.equal(r.json.totalItems, 4);
    });

    await t.test('GET /api/stocks filters (market, name, members) and pagination', async () => {
      let r = await api('/api/stocks?date=20250107&market=KOSDAQ');
      assert.equal(r.status, 200);
      assert.deepEqual(r.json.stocks.map(s => s.code).sort(), ['035720', '247540']);

      r = await api(`/api/stocks?date=20250107&name=${encodeURIComponent('삼성')}`);
      assert.equal(r.json.stocks.length, 1);
      assert.equal(r.json.stocks[0].code, '005930');

      r = await api('/api/stocks?date=20250107&members=005930,035720');
      assert.deepEqual(r.json.stocks.map(s => s.code).sort(), ['005930', '035720']);

      r = await api('/api/stocks?date=20250107&pageSize=2&page=2');
      assert.equal(r.status, 200);
      assert.equal(r.json.page, 2);
      assert.equal(r.json.pageSize, 2);
      assert.equal(r.json.totalPages, 2);
      assert.equal(r.json.stocks.length, 2);

      r = await api('/api/stocks?date=20250107&topN=1');
      assert.equal(r.json.pageSize, 1);
      assert.equal(r.json.stocks.length, 1);
    });

    await t.test('GET /api/stocks sorting (sortKey / sortBy5dSum)', async () => {
      let r = await api('/api/stocks?date=20250107&sortKey=closePrice&sortDir=asc');
      // closes: 035720=53000, 005930=73000, 247540=83000, 000660=123000
      assert.deepEqual(r.json.stocks.map(s => s.code), ['035720', '005930', '247540', '000660']);
      assert.equal(r.json.sortedBy, 'closePrice');
      assert.equal(r.json.sortedDir, 'asc');

      r = await api('/api/stocks?date=20250107&sortBy5dSum=1');
      assert.deepEqual(r.json.stocks.map(s => s.code), ['247540', '005930', '035720', '000660']);
      assert.equal(r.json.sortedBy, 'avg5d');
      const byCode = Object.fromEntries(r.json.stocks.map(s => [s.code, s]));
      assert.equal(byCode['005930'].avg5d, 45);
      assert.equal(byCode['247540'].avg5d, 50);
      assert.equal(byCode['000660'].avg5d, -8);

      r = await api('/api/stocks?date=20250107&sortBy5dSum=1&sortDir=asc');
      assert.deepEqual(r.json.stocks.map(s => s.code), ['000660', '035720', '005930', '247540']);
    });

    await t.test('GET /api/stocks invalid date -> 400', async () => {
      const r = await api('/api/stocks?date=2025-01-07');
      assert.equal(r.status, 400);
      assert.match(r.json.error, /invalid date/);
    });

    await t.test('stock_service string payload compatibility (socket style)', async () => {
      const result = await stockService.queryStocks('20250107', { clientSession: redis, stock });
      assert.equal(result.date, '20250107');
      assert.equal(result.pageSize, 50);
      assert.equal(result.totalItems, 4);
    });

    await t.test('GET /api/stocks/:code/history', async () => {
      let r = await api('/api/stocks/005930/history');
      assert.equal(r.status, 200);
      assert.equal(r.json.code, '005930');
      assert.deepEqual(r.json.history.map(h => h.date), ['20250102', '20250103', '20250106', '20250107']);
      assert.deepEqual(r.json.history.map(h => h.tradeVolume), [100, 120, 150, 200]);
      assert.equal(r.json.history[0].closePrice, 70000);

      r = await api('/api/stocks/005930/history?start=20250103&end=20250106');
      assert.deepEqual(r.json.history.map(h => h.date), ['20250103', '20250106']);

      r = await api('/api/stocks/bad%20code/history');
      assert.equal(r.status, 400);
      r = await api('/api/stocks/005930/history?start=20251340');
      assert.equal(r.status, 400);
    });

    await t.test('GET /api/stocks/:code single stock', async () => {
      let r = await api('/api/stocks/005930?date=20250107');
      assert.equal(r.status, 200);
      assert.equal(r.json.stock.code, '005930');
      assert.equal(r.json.stock.pctChange, 33.33);

      r = await api('/api/stocks/005930');
      assert.equal(r.status, 200);
      assert.equal(r.json.date, '20250107');

      r = await api('/api/stocks/999999');
      assert.equal(r.status, 404);
    });

    await t.test('GET /api/stocks/locate', async () => {
      let r = await api('/api/stocks/locate?date=20250107&code=035720&pageSize=2');
      assert.equal(r.status, 200);
      assert.equal(r.json.found, true);
      assert.equal(r.json.index, 3);
      assert.equal(r.json.page, 2);
      assert.equal(r.json.totalItems, 4);

      r = await api('/api/stocks/locate?date=20250107&code=999999');
      assert.equal(r.json.found, false);

      r = await api('/api/stocks/locate?date=bad&code=005930');
      assert.equal(r.status, 400);
    });

    await t.test('GET /api/industries and /api/themes', async () => {
      let r = await api('/api/industries?date=20250107');
      assert.equal(r.status, 200);
      assert.equal(r.json.date, '20250107');
      const ind = Object.fromEntries(r.json.industries.map(i => [i.induty_name, i]));
      assert.equal(ind['반도체'].pctChange, 58.33);
      assert.equal(ind['2차전지'].pctChange, 100);

      r = await api('/api/themes?date=20250107');
      assert.equal(r.status, 200);
      assert.equal(r.json.themes.length, 1);
      assert.equal(r.json.themes[0].induty_name, 'AI');
      assert.equal(r.json.themes[0].tradeVolume, 200 + 180 + 60);
      assert.equal(r.json.themes[0].prevTradeVolume, 150 + 90 + 120);

      r = await api('/api/industries');
      assert.equal(r.status, 200);
      assert.equal(r.json.date, '20250107');

      r = await api('/api/industries?date=bad');
      assert.equal(r.status, 400);
    });

    await t.test('Watchlist requires auth and supports GET/POST/DELETE per user', async () => {
      let r = await api('/api/watchlist');
      assert.equal(r.status, 401);

      r = await api('/api/watchlist', { cookie: adminCookie });
      assert.equal(r.status, 200);
      assert.deepEqual(r.json.watchlist, []);

      r = await api('/api/watchlist', { method: 'POST', cookie: adminCookie, body: { code: '005930', name: '삼성전자' } });
      assert.equal(r.status, 200);
      assert.deepEqual(r.json.watchlist, [{ code: '005930', name: '삼성전자' }]);

      r = await api('/api/watchlist', { method: 'POST', cookie: adminCookie, body: { code: '035720', name: '카카오' } });
      assert.deepEqual(r.json.watchlist.map(x => x.code), ['005930', '035720']);

      r = await api('/api/watchlist', { method: 'POST', cookie: adminCookie, body: { code: 'bad code!', name: 'x' } });
      assert.equal(r.status, 400);

      // another user does not see admin's watchlist
      const login2 = await api('/api/auth/login', { method: 'POST', body: { id: 'user1', password: 'pw1' } });
      assert.equal(login2.status, 200);
      userCookie = extractSessionCookie(login2.setCookies, userCookie);
      assert.ok(userCookie);
      r = await api('/api/watchlist', { cookie: userCookie });
      assert.deepEqual(r.json.watchlist, []);

      r = await api('/api/watchlist/005930', { method: 'DELETE', cookie: adminCookie });
      assert.equal(r.status, 200);
      assert.deepEqual(r.json.watchlist, [{ code: '035720', name: '카카오' }]);

      r = await api('/api/watchlist', { cookie: adminCookie });
      assert.deepEqual(r.json.watchlist, [{ code: '035720', name: '카카오' }]);
    });

    await t.test('Lotto endpoints require auth, make/get work', async () => {
      let r = await api('/api/lotto/week');
      assert.equal(r.status, 401);

      r = await api('/api/lotto/week', { cookie: adminCookie });
      assert.equal(r.status, 200);
      assert.ok(r.json.year);
      assert.ok(r.json.week);

      r = await api('/api/lotto/make', { method: 'POST', cookie: adminCookie });
      assert.equal(r.status, 200);
      assert.equal(r.json.result, true);
      assert.equal(r.json.lotto_list.length, 8);
      const total = r.json.lotto_list.reduce((a, arr) => a + arr.length, 0);
      assert.equal(total, 45);

      r = await api('/api/lotto', { cookie: adminCookie });
      assert.equal(r.status, 200);
      assert.equal(r.json.result, true);
      const total2 = r.json.lotto_list.reduce((a, arr) => a + arr.length, 0);
      assert.equal(total2, 45);

      r = await api('/api/lotto?year=2025&week=bad', { cookie: adminCookie });
      assert.equal(r.status, 400);
    });

    await t.test('Config GET auth, POST admin only', async () => {
      let r = await api('/api/config');
      assert.equal(r.status, 401);

      r = await api('/api/config', { cookie: adminCookie });
      assert.equal(r.status, 200);
      assert.equal(r.json.websocket_ip, '127.0.0.1');

      r = await api('/api/config', { method: 'POST', cookie: userCookie, body: { websocketIp: '10.0.0.1' } });
      assert.equal(r.status, 403);

      r = await api('/api/config', { method: 'POST', cookie: adminCookie, body: { websocketIp: '10.0.0.1' } });
      assert.equal(r.status, 200);
      assert.equal(r.json.result, true);

      r = await api('/api/config', { cookie: adminCookie });
      assert.equal(r.json.websocket_ip, '10.0.0.1');
    });

    await t.test('Malformed JSON body -> 400 JSON', async () => {
      const r = await api('/api/auth/login', { method: 'POST', body: '{bad json' });
      assert.equal(r.status, 400);
      assert.equal(r.json.error, 'invalid request body');
    });

    await t.test('Unknown API route -> 404 JSON', async () => {
      const r = await api('/api/does-not-exist');
      assert.equal(r.status, 404);
      assert.equal(r.json.error, 'not found');
    });

    await t.test('DELETE /api/stocks/dates/:date requires auth and deletes data', async () => {
      let r = await api('/api/stocks/dates/20250107', { method: 'DELETE' });
      assert.equal(r.status, 401);

      r = await api('/api/stocks/dates/bad', { method: 'DELETE', cookie: adminCookie });
      assert.equal(r.status, 400);

      r = await api('/api/stocks/dates/20250107', { method: 'DELETE', cookie: adminCookie });
      assert.equal(r.status, 200);
      assert.equal(r.json.result, true);

      r = await api('/api/stocks/dates');
      assert.deepEqual(r.json.dates, ['20250102', '20250103', '20250106']);
    });

    await t.test('POST /api/auth/logout invalidates session', async () => {
      const r = await api('/api/auth/logout', { method: 'POST', cookie: adminCookie });
      assert.equal(r.status, 200);
      assert.equal(r.json.result, true);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
