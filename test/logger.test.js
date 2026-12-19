'use strict';

// log4js daily-rotated logging tests: logs/app-YYYY-MM-DD.log (info+),
// logs/error-YYYY-MM-DD.log (error+ only), and no secrets in the log files.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const expressSession = require('express-session');
const { io: createClient } = require('socket.io-client');

const loggerModule = require('../include/logger.js');
const { logger, setupLogger, shutdownLogger, getLogFiles } = loggerModule;
const { FakeRedis, seedStockData, seedUsers } = require('./fake_redis.js');
const { createApiServer } = require('../server_api.js');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function listenOnRandomPort(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

function closeApi(inst) {
  return new Promise((resolve) => {
    try {
      inst.io.close(() => resolve());
    } catch (e) {
      try { inst.server.close(() => resolve()); } catch (e2) { resolve(); }
    }
  });
}

function connectSocket(base) {
  return new Promise((resolve, reject) => {
    const socket = createClient(base, {
      transports: ['websocket'],
      withCredentials: true,
      reconnection: false,
      forceNew: true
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

function emitAck(socket, event, ...args) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(event + ' ack timeout')), 5000);
    socket.emit(event, ...args, (result) => {
      clearTimeout(timer);
      resolve(result);
    });
  });
}

test('logger writes daily app and error log files separately under the log directory', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-logger-'));
  const logDir = path.join(base, 'logs', 'nested');
  try {
    assert.equal(fs.existsSync(logDir), false);

    setupLogger({ logDir, console: false });
    assert.equal(fs.existsSync(logDir), true, 'setupLogger must create the logs directory');

    logger.info('marker-info-1');
    logger.warn('marker-warn-1');
    logger.error('marker-error-1 %s', 'detail');
    await shutdownLogger();

    const files = getLogFiles(logDir, new Date());
    assert.equal(files.date, loggerModule.formatDate(new Date()));
    assert.match(path.basename(files.app), /^app-\d{4}-\d{2}-\d{2}\.log$/);
    assert.match(path.basename(files.error), /^error-\d{4}-\d{2}-\d{2}\.log$/);
    assert.equal(files.dir, logDir);
    assert.equal(fs.existsSync(files.app), true, 'daily app log must exist');
    assert.equal(fs.existsSync(files.error), true, 'daily error log must exist');

    const appText = fs.readFileSync(files.app, 'utf8');
    const errorText = fs.readFileSync(files.error, 'utf8');

    assert.match(appText, /\[INFO\] default - marker-info-1/);
    assert.match(appText, /\[WARN\] default - marker-warn-1/);
    assert.match(appText, /\[ERROR\] default - marker-error-1 detail/);

    assert.match(errorText, /\[ERROR\] default - marker-error-1 detail/);
    assert.doesNotMatch(errorText, /marker-info-1/, 'info logs must not go to the error file');
    assert.doesNotMatch(errorText, /marker-warn-1/, 'warn logs must not go to the error file');

    assert.deepEqual(fs.readdirSync(logDir).sort(), [path.basename(files.app), path.basename(files.error)].sort());
  } finally {
    await shutdownLogger().catch(() => {});
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('socket events are logged (connection, auth, disconnect) and passwords never reach the log files', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-logger-socket-'));
  const logDir = path.join(base, 'logs');
  let api = null;
  let socket = null;
  try {
    setupLogger({ logDir, console: false });

    const redis = new FakeRedis();
    await seedStockData(redis);
    await seedUsers(redis);
    global.clientSession = redis;

    const store = new expressSession.MemoryStore();
    api = createApiServer({
      clientSession: redis,
      store,
      sessionSecret: 'logger-test-secret',
      enableBackgroundSync: false
    });
    const port = await listenOnRandomPort(api.server);
    const baseUrl = `http://127.0.0.1:${port}`;

    socket = await connectSocket(baseUrl);
    const meBefore = await emitAck(socket, 'auth:me');
    assert.equal(meBefore.ok, false);

    const wrong = await emitAck(socket, 'auth:login', { id: 'admin', password: 'super-secret-pw-marker-XYZ' });
    assert.equal(wrong.ok, false);

    const ok = await emitAck(socket, 'auth:login', { id: 'admin', password: 'admin' });
    assert.equal(ok.ok, true);

    const meAfter = await emitAck(socket, 'auth:me');
    assert.equal(meAfter.ok, true);

    const logout = await emitAck(socket, 'auth:logout');
    assert.deepEqual(logout, { ok: true });

    socket.close();
    socket = null;
    await delay(250);

    await closeApi(api);
    api = null;
    await shutdownLogger();

    const files = getLogFiles(logDir, new Date());
    const appText = fs.readFileSync(files.app, 'utf8');
    const errorText = fs.existsSync(files.error) ? fs.readFileSync(files.error, 'utf8') : '';

    assert.match(appText, /\[socket\] connected id=/);
    assert.match(appText, /\[socket\] auth:me id=\S+ result=unauthorized/);
    assert.match(appText, /\[socket\] auth:login failed id=\S+ user="admin" reason=invalid-credentials/);
    assert.match(appText, /\[socket\] auth:login success id=\S+ user="admin"/);
    assert.match(appText, /\[socket\] auth:me id=\S+ result=ok user="admin"/);
    assert.match(appText, /\[socket\] auth:logout id=\S+ user="admin"/);
    assert.match(appText, /\[socket\] disconnected id=\S+ reason=/);

    const combined = appText + '\n' + errorText;
    assert.ok(!combined.includes('super-secret-pw-marker-XYZ'), 'password must never be written to logs');
    assert.ok(!/password/i.test(appText), 'login payload fields must not be written to logs');
  } finally {
    if (socket) { try { socket.close(); } catch (e) { /* ignore */ } }
    if (api) await closeApi(api).catch(() => {});
    await shutdownLogger().catch(() => {});
    fs.rmSync(base, { recursive: true, force: true });
  }
});
