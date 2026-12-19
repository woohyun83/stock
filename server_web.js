'use strict';

// Web UI server process.
// Serves Pug pages and static assets. Realtime traffic and /api are served by
// the separate API + Socket.IO process (server_api.js); the browser is told
// which Socket.IO/API URL to use via SOCKET_URL / API_URL (or derived from the
// request host + API_PORT) injected into the views.
//
// Run: node server_web.js   (or: npm run start:web)
// Env: WEB_HOST, WEB_PORT, SOCKET_URL, API_URL, REDIS_URL / REDIS_HOST / REDIS_PORT,
//      SESSION_SECRET

const http = require('http');
const config = require('./include/config.js');
const sessionLib = require('./include/session.js');
const redisLib = require('./include/redis.js');
const { createWebApp } = require('./include/web_app.js');
const defaultDb = require('./include/db.js');
const defaultStock = require('./include/stock.js');

function createWebServer(options = {}){
  const clientSession = options.clientSession || global.clientSession;
  if(clientSession) global.clientSession = clientSession;

  const webOptions = Object.assign({
    socketUrl: options.socketUrl !== undefined ? options.socketUrl : config.getSocketUrl(),
    apiUrl: options.apiUrl !== undefined ? options.apiUrl : config.getApiUrl(),
    apiPort: options.apiPort !== undefined ? options.apiPort : config.getApiPort(),
    combined: false
  }, options.web || {});

  const sessionMiddleware = options.sessionMiddleware || sessionLib.createSessionMiddleware({
    clientSession,
    store: options.store,
    secret: options.sessionSecret,
    cookie: options.cookie
  });

  const app = createWebApp({
    clientSession,
    db: options.db || defaultDb,
    stock: options.stock || defaultStock,
    sessionMiddleware,
    web: webOptions,
    trustProxy: options.trustProxy
  });

  const httpServer = options.httpServer || http.createServer(app);

  return {
    app,
    server: httpServer,
    httpServer,
    clientSession,
    sessionMiddleware,
    webOptions
  };
}

function listen(server, port, host){
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

async function startWebServer(options = {}){
  const host = options.host !== undefined ? options.host : config.getWebHost();
  const port = options.port !== undefined ? options.port : config.getWebPort();
  const redisUrl = options.redisUrl || config.getRedisUrl();

  let clientSession = options.clientSession || global.clientSession;
  let ownsRedisClient = false;
  let redisClient = null;

  if(!clientSession) {
    redisClient = await redisLib.createSessionClient(redisUrl);
    clientSession = redisClient;
    ownsRedisClient = true;
  }
  global.clientSession = clientSession;

  if(options.seedDefaults !== false) {
    await redisLib.seedDefaults(clientSession);
  }

  const instance = createWebServer(Object.assign({}, options, {
    clientSession,
    apiPort: options.apiPort !== undefined ? options.apiPort : config.getApiPort()
  }));

  try {
    await listen(instance.server, port, host);
  } catch (err) {
    try { instance.server.close(); } catch (e) { /* ignore */ }
    try { if(redisClient && redisClient.isOpen) await redisClient.quit(); } catch (e) { /* ignore */ }
    throw err;
  }

  const address = instance.server.address();
  instance.host = host;
  instance.port = address && typeof address === 'object' ? address.port : port;

  instance.close = async () => {
    try { await new Promise((resolve) => instance.server.close(() => resolve())); }
    catch (e) { /* ignore */ }
    if(ownsRedisClient && redisClient && redisClient.isOpen) {
      try { await redisClient.quit(); } catch (e) { /* ignore */ }
    }
  };

  return instance;
}

if(require.main === module) {
  startWebServer().then((instance) => {
    console.log(`[web] Web UI server listening on http://${instance.host}:${instance.port}`);
  }).catch((err) => {
    console.error('[web] failed to start server:', err && err.stack ? err.stack : err);
    process.exit(1);
  });
}

module.exports = {
  createWebServer,
  startWebServer
};
