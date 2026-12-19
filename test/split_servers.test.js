'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const expressSession = require('express-session');

const { FakeRedis, seedStockData, seedUsers } = require('./fake_redis.js');
const config = require('../include/config.js');
const { createApiServer } = require('../server_api.js');
const { startApiServer } = require('../server_api.js');
const { createWebServer } = require('../server_web.js');
const { startWebServer } = require('../server_web.js');
const { createCombinedServer } = require('../app.js');
const socketHandlers = require('../include/socket_handlers.js');
const db = require('../include/db.js');
const stock = require('../include/stock.js');
const stockService = require('../include/stock_service.js');

const ENV_KEYS = [
  'API_HOST', 'API_PORT', 'PORT', 'WEB_HOST', 'WEB_PORT',
  'SOCKET_URL', 'API_URL', 'CORS_ORIGIN', 'REDIS_URL', 'REDIS_HOST', 'REDIS_PORT',
  'SESSION_SECRET', 'SESSION_COOKIE_SECURE', 'SESSION_COOKIE_SAMESITE'
];

function snapshotEnv(){
  const snap = {};
  for(const k of ENV_KEYS) snap[k] = process.env[k];
  return snap;
}
function restoreEnv(snap){
  for(const k of ENV_KEYS) {
    if(snap[k] === undefined) delete process.env[k];
    else process.env[k] = snap[k];
  }
}
function clearConfigEnv(){
  for(const k of ENV_KEYS) delete process.env[k];
}

function listenOnRandomPort(server){
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

function closeApi(inst){
  return new Promise((resolve) => {
    try {
      inst.io.close(() => resolve());
    } catch (e) {
      try { inst.server.close(() => resolve()); } catch (e2) { resolve(); }
    }
  });
}

function closeHttp(server){
  return new Promise((resolve) => {
    try { server.close(() => resolve()); } catch (e) { resolve(); }
  });
}

async function setupRedis(){
  const redis = new FakeRedis();
  await seedStockData(redis);
  await seedUsers(redis);
  global.clientSession = redis;
  return redis;
}

function getSetCookies(res){
  if(typeof res.headers.getSetCookie === 'function') return res.headers.getSetCookie();
  const raw = res.headers.get('set-cookie');
  return raw ? [raw] : [];
}
function extractSid(res){
  const cookies = getSetCookies(res);
  for(const c of cookies) {
    const pair = c.split(';')[0];
    if(pair.startsWith('connect.sid=')) return pair;
  }
  return null;
}

test('config helpers: defaults, env overrides, CORS and URL resolution', async (t) => {
  const snap = snapshotEnv();
  try {
    await t.test('defaults', () => {
      clearConfigEnv();
      assert.equal(config.getApiHost(), '0.0.0.0');
      assert.equal(config.getApiPort(), 3001);
      assert.equal(config.getWebHost(), '0.0.0.0');
      assert.equal(config.getWebPort(), 3000);
      assert.equal(config.getRedisUrl(), 'redis://127.0.0.1:6379');
      assert.equal(config.getSessionSecret(), 'my key');
      assert.equal(config.getSocketUrl(), '');
      assert.equal(config.getApiUrl(), '');
      const cors = config.getCorsOptions();
      assert.equal(cors.origin, true);
      assert.equal(cors.credentials, true);
    });

    await t.test('env overrides', () => {
      clearConfigEnv();
      process.env.API_HOST = '127.0.0.1';
      process.env.API_PORT = '3101';
      process.env.WEB_HOST = '127.0.0.1';
      process.env.WEB_PORT = '3100';
      process.env.SOCKET_URL = ' http://10.0.0.5:3101/ ';
      process.env.API_URL = ' http://10.0.0.5:3101/api/ ';
      process.env.REDIS_HOST = 'redis.local';
      process.env.REDIS_PORT = '6380';
      process.env.SESSION_SECRET = 's3cr3t';

      assert.equal(config.getApiHost(), '127.0.0.1');
      assert.equal(config.getApiPort(), 3101);
      assert.equal(config.getWebHost(), '127.0.0.1');
      assert.equal(config.getWebPort(), 3100);
      assert.equal(config.getSocketUrl(), 'http://10.0.0.5:3101');
      assert.equal(config.getApiUrl(), 'http://10.0.0.5:3101/api');
      assert.equal(config.getRedisUrl(), 'redis://redis.local:6380');
      assert.equal(config.getRedisHost(), 'redis.local');
      assert.equal(config.getRedisPort(), 6380);
      assert.equal(config.getSessionSecret(), 's3cr3t');
    });

    await t.test('PORT fallback for API port and REDIS_URL precedence', () => {
      clearConfigEnv();
      process.env.PORT = '4321';
      process.env.REDIS_URL = 'redis://user:pass@cache.local:6399/1';
      assert.equal(config.getApiPort(), 4321);
      assert.equal(config.getWebPort(), 3000);
      assert.equal(config.getRedisUrl(), 'redis://user:pass@cache.local:6399/1');
      assert.equal(config.getRedisHost(), 'cache.local');
      assert.equal(config.getRedisPort(), 6399);

      process.env.API_PORT = '5555';
      assert.equal(config.getApiPort(), 5555);
    });

    await t.test('CORS_ORIGIN allowlist function', () => {
      clearConfigEnv();
      process.env.CORS_ORIGIN = 'https://a.example, https://b.example';
      const cors = config.getCorsOptions();
      assert.equal(typeof cors.origin, 'function');
      assert.equal(cors.credentials, true);

      const check = (origin) => new Promise((resolve) => cors.origin(origin, (err, ok) => resolve({ err, ok })));
      return (async () => {
        assert.equal((await check('https://a.example')).ok, true);
        assert.equal((await check('https://b.example')).ok, true);
        assert.equal((await check('https://evil.example')).ok, false);
        assert.equal((await check(undefined)).ok, true);

        process.env.CORS_ORIGIN = '*';
        const wildcard = config.getCorsOptions();
        assert.equal(wildcard.origin, true);
        assert.equal(wildcard.credentials, true);
      })();
    });

    await t.test('resolveSocketUrl / resolveApiUrl', () => {
      clearConfigEnv();
      const req = { headers: {}, hostname: '192.168.1.20', protocol: 'http' };
      assert.equal(config.resolveSocketUrl(req, { apiPort: 3001 }), 'http://192.168.1.20:3001');
      assert.equal(config.resolveApiUrl(req, { apiPort: 3001 }), 'http://192.168.1.20:3001');

      const proxyReq = { headers: { 'x-forwarded-proto': 'https' }, hostname: 'stock.example', protocol: 'http' };
      assert.equal(config.resolveSocketUrl(proxyReq, { apiPort: 8443 }), 'https://stock.example:8443');

      // combined legacy mode falls back to same-origin (empty string)
      assert.equal(config.resolveSocketUrl(req, { combined: true }), '');
      assert.equal(config.resolveApiUrl(req, { combined: true }), '');

      process.env.SOCKET_URL = 'http://socket.example:4001/';
      process.env.API_URL = 'http://api.example:4002/';
      assert.equal(config.resolveSocketUrl(req, { apiPort: 3001 }), 'http://socket.example:4001');
      assert.equal(config.resolveApiUrl(req, { apiPort: 3001 }), 'http://api.example:4002');

      delete process.env.SOCKET_URL;
      // only API_URL set -> socket URL falls back to API_URL
      assert.equal(config.resolveSocketUrl(req, { apiPort: 3001 }), 'http://api.example:4002');
    });

    await t.test('package.json scripts', () => {
      const pkg = require('../package.json');
      assert.match(pkg.scripts['start:api'], /server_api\.js/);
      assert.match(pkg.scripts['start:web'], /server_web\.js/);
      assert.match(pkg.scripts.start, /app\.js/);
      assert.ok(pkg.scripts.test);
    });
  } finally {
    restoreEnv(snap);
  }
});

test('split API + Web servers: wiring, CORS, Socket URL injection and shared session', async (t) => {
  const snap = snapshotEnv();
  clearConfigEnv();

  const redis = await setupRedis();
  const store = new expressSession.MemoryStore();
  const sessionSecret = 'split-test-secret';

  const api = createApiServer({
    clientSession: redis,
    store,
    sessionSecret,
    enableBackgroundSync: false
  });
  const apiPort = await listenOnRandomPort(api.server);
  const apiBase = `http://127.0.0.1:${apiPort}`;

  const web = createWebServer({
    clientSession: redis,
    store,
    sessionSecret,
    apiPort
  });
  const webPort = await listenOnRandomPort(web.server);
  const webBase = `http://127.0.0.1:${webPort}`;

  let adminCookie = null;

  try {
    await t.test('API server serves /api/health with CORS credentials', async () => {
      const res = await fetch(apiBase + '/api/health', { headers: { origin: 'http://web.local:3000' } });
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.status, 'ok');
      assert.equal(json.redis, 'ok');
      assert.equal(res.headers.get('access-control-allow-origin'), 'http://web.local:3000');
      assert.equal(res.headers.get('access-control-allow-credentials'), 'true');
    });

    await t.test('API server CORS preflight for /api', async () => {
      const res = await fetch(apiBase + '/api/stocks', {
        method: 'OPTIONS',
        headers: {
          origin: 'http://web.local:3000',
          'access-control-request-method': 'GET'
        }
      });
      assert.ok(res.status === 204 || res.status === 200);
      assert.equal(res.headers.get('access-control-allow-origin'), 'http://web.local:3000');
      assert.equal(res.headers.get('access-control-allow-credentials'), 'true');
    });

    await t.test('API server exposes Socket.IO with CORS and session middleware wired', async () => {
      assert.ok(api.io.engine.middlewares.includes(api.sessionMiddleware), 'express-session middleware should be attached to engine.io');
      assert.equal(api.io.listenerCount('connection'), 1, 'socket connection handler should be registered');

      // Socket.IO client bundle is served by the API server
      const jsRes = await fetch(apiBase + '/socket.io/socket.io.js');
      assert.equal(jsRes.status, 200);
      const jsText = await jsRes.text();
      assert.ok(jsText.length > 1000);

      // Engine.IO polling handshake (HTTP part of Socket.IO) with Origin
      const res = await fetch(apiBase + '/socket.io/?EIO=4&transport=polling', {
        headers: { origin: 'http://web.local:3000' }
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('access-control-allow-origin'), 'http://web.local:3000');
      assert.equal(res.headers.get('access-control-allow-credentials'), 'true');
      const text = await res.text();
      assert.match(text, /^0\{.*"sid"/);
    });

    await t.test('Web server injects derived socket_url/api_url (request host + API_PORT)', async () => {
      const res = await fetch(webBase + '/check');
      assert.equal(res.status, 200);
      const html = await res.text();
      const expected = `http://127.0.0.1:${apiPort}`;
      assert.ok(html.includes(`var socket_url = "${expected}";`), 'socket_url should be injected');
      assert.ok(html.includes(`var api_url = "${expected}";`), 'api_url should be injected');
      assert.ok(html.includes(`var websocket_host = "${expected}";`), 'websocket_host should match socket_url');
      assert.ok(html.includes(`script src="${expected}/socket.io/socket.io.js"`), 'socket.io client script should load from API server');
    });

    await t.test('Web server serves static assets; connect.js uses socket_url with credentials', async () => {
      const res = await fetch(webBase + '/static/js/connect.js');
      assert.equal(res.status, 200);
      const js = await res.text();
      assert.ok(js.includes('withCredentials: true'));
      assert.ok(js.includes('socket_url'));
    });

    await t.test('Servers are actually separated (web has no /api or /socket.io)', async () => {
      const apiOnWeb = await fetch(webBase + '/api/health');
      assert.equal(apiOnWeb.status, 404);

      const socketOnWeb = await fetch(webBase + '/socket.io/?EIO=4&transport=polling');
      assert.equal(socketOnWeb.status, 404);
    });

    await t.test('Login on web server creates a session shared with API server', async () => {
      // unauthenticated API call
      let res = await fetch(apiBase + '/api/auth/me');
      assert.equal(res.status, 401);

      const login = await fetch(webBase + '/check', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'mb_id=admin&mb_password=admin',
        redirect: 'manual'
      });
      assert.equal(login.status, 302);
      assert.equal(login.headers.get('location'), '/');
      adminCookie = extractSid(login);
      assert.ok(adminCookie && adminCookie.startsWith('connect.sid='), 'session cookie should be set by web server');

      // Same cookie accepted by the separate API server (same secret + shared store)
      res = await fetch(apiBase + '/api/auth/me', { headers: { cookie: adminCookie } });
      assert.equal(res.status, 200);
      const me = await res.json();
      assert.equal(me.user.id, 'admin');

      res = await fetch(apiBase + '/api/config', { headers: { cookie: adminCookie } });
      assert.equal(res.status, 200);
      const cfg = await res.json();
      assert.equal(cfg.websocket_ip, '127.0.0.1');
    });

    await t.test('Web pages render with socket_url after login', async () => {
      const expected = `http://127.0.0.1:${apiPort}`;
      for(const page of ['/stock', '/lotto', '/manage-config']) {
        const res = await fetch(webBase + page, { headers: { cookie: adminCookie } });
        assert.equal(res.status, 200, page + ' should render');
        const html = await res.text();
        assert.ok(html.includes(`var socket_url = "${expected}";`), page + ' should inject socket_url');
        assert.ok(html.includes(`script src="${expected}/socket.io/socket.io.js"`), page + ' should load socket.io from API server');
      }
    });

    await t.test('Socket.IO handshake on API server sees the web login session', async () => {
      // Wrap the session middleware to capture what engine.io sees during handshake.
      const baseSession = require('../include/session.js').createSessionMiddleware({
        clientSession: redis,
        store,
        secret: sessionSecret
      });
      let captured = null;
      const wrapped = function(req, res, next){
        baseSession(req, res, (err) => {
          captured = req.session;
          next(err);
        });
      };
      const api2 = createApiServer({
        clientSession: redis,
        sessionMiddleware: wrapped,
        enableBackgroundSync: false
      });
      const port2 = await listenOnRandomPort(api2.server);
      try {
        const res = await fetch(`http://127.0.0.1:${port2}/socket.io/?EIO=4&transport=polling`, {
          headers: { cookie: adminCookie }
        });
        assert.equal(res.status, 200);
        await res.text();
        assert.ok(captured, 'session middleware should run for socket handshake');
        assert.equal(captured.login, true);
        assert.equal(captured.userInfo && captured.userInfo.id, 'admin');
      } finally {
        await closeApi(api2);
      }
    });

    await t.test('Logout destroys the shared session for the API server too', async () => {
      const logout = await fetch(webBase + '/logout', {
        headers: { cookie: adminCookie },
        redirect: 'manual'
      });
      assert.equal(logout.status, 302);
      assert.equal(logout.headers.get('location'), '/check');

      const res = await fetch(apiBase + '/api/auth/me', { headers: { cookie: adminCookie } });
      assert.equal(res.status, 401);
    });
  } finally {
    await closeApi(api);
    await closeHttp(web.server);
    restoreEnv(snap);
  }
});

test('CORS_ORIGIN allowlist restricts API responses to configured origins', async (t) => {
  const snap = snapshotEnv();
  clearConfigEnv();
  process.env.CORS_ORIGIN = 'http://allowed.example';

  const redis = await setupRedis();
  const api = createApiServer({ clientSession: redis, enableBackgroundSync: false });
  const port = await listenOnRandomPort(api.server);
  const base = `http://127.0.0.1:${port}`;
  try {
    let res = await fetch(base + '/api/health', { headers: { origin: 'http://allowed.example' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), 'http://allowed.example');
    assert.equal(res.headers.get('access-control-allow-credentials'), 'true');

    res = await fetch(base + '/api/health', { headers: { origin: 'http://evil.example' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    assert.equal(res.headers.get('access-control-allow-credentials'), null);

    // Non-browser clients without Origin can still call the API
    res = await fetch(base + '/api/health');
    assert.equal(res.status, 200);
  } finally {
    await closeApi(api);
    restoreEnv(snap);
  }
});

test('Web server SOCKET_URL / API_URL env injection', async (t) => {
  const snap = snapshotEnv();
  clearConfigEnv();
  process.env.SOCKET_URL = 'http://socket.example:4001/';
  process.env.API_URL = 'http://api.example:4002/';

  const redis = await setupRedis();
  const store = new expressSession.MemoryStore();
  const web = createWebServer({
    clientSession: redis,
    store,
    sessionSecret: 'test',
    apiPort: 3001
  });
  const port = await listenOnRandomPort(web.server);
  const base = `http://127.0.0.1:${port}`;
  try {
    const res = await fetch(base + '/check');
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('var socket_url = "http://socket.example:4001";'));
    assert.ok(html.includes('var api_url = "http://api.example:4002";'));
    assert.ok(html.includes('var websocket_host = "http://socket.example:4001";'));
    assert.ok(html.includes('script src="http://socket.example:4001/socket.io/socket.io.js"'));
  } finally {
    await closeHttp(web.server);
    restoreEnv(snap);
  }
});

test('Combined legacy app.js still serves web UI, /api and Socket.IO on one port', async (t) => {
  const snap = snapshotEnv();
  clearConfigEnv();
  const redis = await setupRedis();
  const store = new expressSession.MemoryStore();

  const inst = createCombinedServer({
    clientSession: redis,
    store,
    sessionSecret: 'combined-test',
    enableBackgroundSync: false
  });
  const port = await listenOnRandomPort(inst.server);
  const base = `http://127.0.0.1:${port}`;

  try {
    await t.test('check page uses same-origin socket.io script and legacy websocket_host', async () => {
      const res = await fetch(base + '/check');
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.ok(html.includes('var socket_url = "";'));
      assert.ok(html.includes('var websocket_host = "http://127.0.0.1:3000";'));
      assert.ok(html.includes('script src="/socket.io/socket.io.js"'));
    });

    await t.test('/api/health works in combined mode', async () => {
      const res = await fetch(base + '/api/health');
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.status, 'ok');
    });

    await t.test('Socket.IO handshake works on combined server', async () => {
      assert.equal(inst.io.listenerCount('connection'), 1);
      const res = await fetch(base + '/socket.io/?EIO=4&transport=polling');
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.match(text, /^0\{.*"sid"/);
    });

    await t.test('web login + /stock still works in combined mode', async () => {
      const login = await fetch(base + '/check', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'mb_id=admin&mb_password=admin',
        redirect: 'manual'
      });
      assert.equal(login.status, 302);
      const cookie = extractSid(login);
      assert.ok(cookie);
      const res = await fetch(base + '/stock', { headers: { cookie } });
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.ok(html.includes('var currentUserId = "admin";'));
    });
  } finally {
    await closeApi(inst);
    restoreEnv(snap);
  }
});

test('startApiServer / startWebServer startup wrappers close cleanly with injected stub clients', async () => {
  const snap = snapshotEnv();
  clearConfigEnv();
  const redis = await setupRedis();
  const store = new expressSession.MemoryStore();

  const api = await startApiServer({
    clientSession: redis,
    store,
    sessionSecret: 'start-test',
    host: '127.0.0.1',
    port: 0,
    enableBackgroundSync: false,
    enableRedisAdapter: false,
    seedDefaults: false,
    runStartupTasks: false
  });
  const web = await startWebServer({
    clientSession: redis,
    store,
    sessionSecret: 'start-test',
    host: '127.0.0.1',
    port: 0,
    apiPort: api.port,
    seedDefaults: false
  });

  try {
    assert.ok(api.port > 0);
    assert.ok(web.port > 0);
    const health = await fetch(`http://127.0.0.1:${api.port}/api/health`);
    assert.equal(health.status, 200);
    const page = await fetch(`http://127.0.0.1:${web.port}/check`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes(`var socket_url = "http://127.0.0.1:${api.port}";`));
  } finally {
    await api.close();
    await web.close();
    restoreEnv(snap);
  }
});

test('attachSocketIO registers session middleware and realtime handlers', async () => {
  const redis = await setupRedis();
  const used = [];
  const emitted = [];
  let connHandler = null;
  const fakeIo = {
    engine: { use: (fn) => { used.push(fn); } },
    on: (ev, fn) => { if(ev === 'connection') connHandler = fn; },
    to: (id) => ({ emit: (ev, payload) => emitted.push({ id, ev, payload }) }),
    emit: () => {}
  };
  const dummySession = (req, res, next) => next();
  socketHandlers.attachSocketIO(fakeIo, {
    sessionMiddleware: dummySession,
    clientSession: redis,
    db,
    stock,
    stockService,
    enableBackgroundSync: false
  });

  assert.equal(used.length, 2);
  assert.equal(used[0], dummySession);
  assert.equal(used[1], socketHandlers.ensureSocketSessionCookie);
  assert.equal(typeof connHandler, 'function');

  const handlers = {};
  const fakeSocket = {
    id: 'socket-1',
    request: { session: { login: true, userInfo: { id: 'admin', admin_yn: 'Y' } } },
    on: (ev, fn) => { handlers[ev] = fn; }
  };
  connHandler(fakeSocket);

  for(const ev of ['req_stock_data', 'req_stock_history', 'req_locate_stock', 'req_watchlist_get', 'req_watchlist_add', 'req_watchlist_remove', 'req_make_lotto', 'req_get_lotto', 'req_delete_stock_date', 'auth:me', 'auth:login', 'auth:logout']) {
    assert.equal(typeof handlers[ev], 'function', ev + ' handler should be registered');
  }

  await stockService.addWatchlist('admin', '005930', '삼성전자', { clientSession: redis });
  await handlers.req_watchlist_get();
  const last = emitted[emitted.length - 1];
  assert.equal(last.ev, 'res_watchlist_get');
  assert.deepEqual(last.payload, { '005930': '삼성전자' });
});
