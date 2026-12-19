'use strict';

// Socket.IO authentication tests (auth:me / auth:login / auth:logout).
// A pure WebSocket (Socket.IO) client should be able to check, create and
// clear the same express-session cookie session used by the REST API and the
// web UI.

const test = require('node:test');
const assert = require('node:assert/strict');
const expressSession = require('express-session');
const { io: createClient } = require('socket.io-client');

const { FakeRedis, seedStockData, seedUsers } = require('./fake_redis.js');
const { createApiServer } = require('../server_api.js');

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

function extractSid(res){
  const cookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
  for(const c of cookies){
    const pair = c.split(';')[0];
    if(pair.startsWith('connect.sid=')) return pair;
  }
  return null;
}

// Simulate a browser's very first Socket.IO handshake (no cookie yet): the
// server issues the connect.sid cookie on the handshake response so a
// WebSocket-only client can keep its session across reconnects/reloads.
async function requestHandshakeCookie(base){
  const res = await fetch(base + '/socket.io/?EIO=4&transport=polling');
  assert.equal(res.status, 200);
  const cookie = extractSid(res);
  await res.text();
  return cookie;
}

function connectSocket(base, cookie){
  return new Promise((resolve, reject) => {
    const socket = createClient(base, {
      transports: ['websocket'],
      withCredentials: true,
      reconnection: false,
      forceNew: true,
      extraHeaders: cookie ? { cookie } : undefined
    });
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error('socket connect timeout'));
    }, 5000);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function emitAck(socket, event, ...args){
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(event + ' ack timeout')), 5000);
    socket.emit(event, ...args, (result) => {
      clearTimeout(timer);
      resolve(result);
    });
  });
}

test('Socket.IO auth: auth:me, auth:login and auth:logout over the cookie session', async (t) => {
  const redis = new FakeRedis();
  await seedStockData(redis);
  await seedUsers(redis);
  global.clientSession = redis;

  const store = new expressSession.MemoryStore();
  const api = createApiServer({
    clientSession: redis,
    store,
    sessionSecret: 'socket-auth-test-secret',
    enableBackgroundSync: false
  });
  const port = await listenOnRandomPort(api.server);
  const base = `http://127.0.0.1:${port}`;
  const sockets = [];

  async function open(cookie){
    const socket = await connectSocket(base, cookie);
    sockets.push(socket);
    return socket;
  }

  let mainSocket = null;
  let handshakeCookie = null;

  try {
    await t.test('auth:me before login returns Unauthorized', async () => {
      mainSocket = await open();
      const res = await emitAck(mainSocket, 'auth:me');
      assert.deepEqual(res, { ok: false, error: 'Unauthorized' });
    });

    await t.test('auth:login rejects missing fields and invalid credentials', async () => {
      let res = await emitAck(mainSocket, 'auth:login', { id: '', password: '' });
      assert.deepEqual(res, { ok: false, error: 'id and password are required' });

      res = await emitAck(mainSocket, 'auth:login', { id: 'admin' });
      assert.equal(res.ok, false);
      assert.equal(res.error, 'id and password are required');

      res = await emitAck(mainSocket, 'auth:login', { id: 'admin', password: 'wrong-password' });
      assert.deepEqual(res, { ok: false, error: 'Invalid credentials' });

      res = await emitAck(mainSocket, 'auth:login', { id: 'no-such-user', password: 'x' });
      assert.deepEqual(res, { ok: false, error: 'Invalid credentials' });

      res = await emitAck(mainSocket, 'auth:me');
      assert.deepEqual(res, { ok: false, error: 'Unauthorized' });
    });

    await t.test('auth:login logs the user in and auth:me returns the sanitized user', async () => {
      const res = await emitAck(mainSocket, 'auth:login', { id: 'admin', password: 'admin' });
      assert.equal(res.ok, true);
      assert.equal(res.user.id, 'admin');
      assert.equal(res.user.name, '관리자');
      assert.equal(res.user.admin_yn, 'Y');
      assert.equal('password' in res.user, false, 'password must never be returned');

      const me = await emitAck(mainSocket, 'auth:me');
      assert.equal(me.ok, true);
      assert.equal(me.user.id, 'admin');
      assert.equal('password' in me.user, false);
    });

    await t.test('handshake issues a connect.sid cookie that keeps the login across reconnects', async () => {
      handshakeCookie = await requestHandshakeCookie(base);
      assert.ok(handshakeCookie && handshakeCookie.startsWith('connect.sid='), 'handshake response should set connect.sid');

      const first = await open(handshakeCookie);
      assert.deepEqual(await emitAck(first, 'auth:me'), { ok: false, error: 'Unauthorized' });

      const login = await emitAck(first, 'auth:login', { id: 'user1', password: 'pw1' });
      assert.equal(login.ok, true);
      assert.equal(login.user.id, 'user1');
      assert.equal(login.user.admin_yn, 'N');
      first.close();

      // A new connection with the same cookie (page reload / reconnect) is
      // still logged in because auth:login saved the session in the store.
      const second = await open(handshakeCookie);
      const me = await emitAck(second, 'auth:me');
      assert.equal(me.ok, true);
      assert.equal(me.user.id, 'user1');
      assert.equal(me.user.email, 'u@example.com');
    });

    await t.test('REST API shares the Socket.IO session and auth:logout clears it', async () => {
      const second = sockets[sockets.length - 1];

      let res = await fetch(base + '/api/auth/me', { headers: { cookie: handshakeCookie } });
      assert.equal(res.status, 200);
      let body = await res.json();
      assert.equal(body.user.id, 'user1');

      const logout = await emitAck(second, 'auth:logout');
      assert.deepEqual(logout, { ok: true });

      assert.deepEqual(await emitAck(second, 'auth:me'), { ok: false, error: 'Unauthorized' });

      res = await fetch(base + '/api/auth/me', { headers: { cookie: handshakeCookie } });
      assert.equal(res.status, 401);

      // A reconnect with the old cookie is logged out too.
      const third = await open(handshakeCookie);
      assert.deepEqual(await emitAck(third, 'auth:me'), { ok: false, error: 'Unauthorized' });
      third.close();

      // The same socket can log in again after logout and use other realtime
      // handlers (watchlist) that rely on the session.
      const relogin = await emitAck(second, 'auth:login', { id: 'admin', password: 'admin' });
      assert.equal(relogin.ok, true);
      assert.equal(relogin.user.id, 'admin');

      const watchlistPromise = new Promise((resolve) => second.once('res_watchlist_get', resolve));
      second.emit('req_watchlist_add', { code: '005930', name: '삼성전자' });
      assert.deepEqual(await watchlistPromise, { '005930': '삼성전자' });
    });

    await t.test('a session created by REST /api/auth/login is recognized by Socket.IO auth:me', async () => {
      const loginRes = await fetch(base + '/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'admin', password: 'admin' })
      });
      assert.equal(loginRes.status, 200);
      const restCookie = extractSid(loginRes);
      assert.ok(restCookie, 'REST login should set connect.sid');

      const socket = await open(restCookie);
      const me = await emitAck(socket, 'auth:me');
      assert.equal(me.ok, true);
      assert.equal(me.user.id, 'admin');
    });

    await t.test('auth handlers accept the mb_id/mb_password aliases used by the web form', async () => {
      const socket = await open();
      const res = await emitAck(socket, 'auth:login', { mb_id: 'user1', mb_password: 'pw1' });
      assert.equal(res.ok, true);
      assert.equal(res.user.id, 'user1');
    });
  } finally {
    for(const socket of sockets){
      try { socket.close(); } catch (e) { /* ignore */ }
    }
    await closeApi(api);
  }
});

test('attachSocketIO auth handlers work on a fake socket and clear session auth on logout', async () => {
  const redis = new FakeRedis();
  await seedUsers(redis);
  global.clientSession = redis;

  const socketHandlers = require('../include/socket_handlers.js');
  const db = require('../include/db.js');
  const stock = require('../include/stock.js');
  const stockService = require('../include/stock_service.js');

  let connHandler = null;
  const fakeIo = {
    engine: { use: () => {} },
    on: (ev, fn) => { if(ev === 'connection') connHandler = fn; },
    to: () => ({ emit: () => {} }),
    emit: () => {}
  };
  socketHandlers.attachSocketIO(fakeIo, {
    clientSession: redis,
    db,
    stock,
    stockService,
    enableBackgroundSync: false
  });

  const handlers = {};
  const session = {
    login: false,
    save(cb){ this.saved = true; cb && cb(); }
  };
  const fakeSocket = {
    id: 'socket-auth',
    request: { session },
    on: (ev, fn) => { handlers[ev] = fn; }
  };
  connHandler(fakeSocket);

  const callAck = (ev, ...args) => new Promise((resolve) => {
    handlers[ev](...args, resolve);
  });

  assert.deepEqual(await callAck('auth:me'), { ok: false, error: 'Unauthorized' });

  const login = await callAck('auth:login', { id: 'admin', password: 'admin' });
  assert.equal(login.ok, true);
  assert.equal(login.user.id, 'admin');
  assert.equal(session.login, true);
  assert.equal(session.userInfo.id, 'admin');

  const me = await callAck('auth:me');
  assert.equal(me.ok, true);
  assert.equal(me.user.id, 'admin');

  assert.deepEqual(await callAck('auth:logout'), { ok: true });
  assert.equal(session.login, false);
  assert.equal(session.userInfo, undefined);
  assert.deepEqual(await callAck('auth:me'), { ok: false, error: 'Unauthorized' });
});
