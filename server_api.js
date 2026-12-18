'use strict';

// API + Socket.IO server process.
// Serves /api/* JSON endpoints and the realtime (Socket.IO) namespace, and owns
// the KRX background stock sync triggered by realtime connections.
//
// Run: node server_api.js   (or: npm run start:api)
// Env: API_HOST, API_PORT (fallback PORT), CORS_ORIGIN, REDIS_URL / REDIS_HOST / REDIS_PORT,
//      SESSION_SECRET

const http = require('http');
const { Server } = require('socket.io');
const config = require('./include/config.js');
const sessionLib = require('./include/session.js');
const redisLib = require('./include/redis.js');
const { createApiApp } = require('./include/api_app.js');
const socketHandlers = require('./include/socket_handlers.js');
const defaultDb = require('./include/db.js');
const defaultStock = require('./include/stock.js');
const defaultStockService = require('./include/stock_service.js');

function createApiServer(options = {}){
  const clientSession = options.clientSession || global.clientSession;
  const db = options.db || defaultDb;
  const stock = options.stock || defaultStock;
  const stockService = options.stockService || defaultStockService;
  const corsOptions = options.corsOptions !== undefined ? options.corsOptions : config.getCorsOptions();

  // db.js / stock.js read the shared client from global.clientSession.
  if(clientSession) global.clientSession = clientSession;

  const sessionMiddleware = options.sessionMiddleware || sessionLib.createSessionMiddleware({
    clientSession,
    store: options.store,
    secret: options.sessionSecret
  });

  const app = createApiApp({
    clientSession,
    db,
    stock,
    stockService,
    corsOptions,
    sessionMiddleware,
    trustProxy: options.trustProxy
  });

  const httpServer = options.httpServer || http.createServer(app);
  const io = options.io || new Server(httpServer, Object.assign({
    cors: corsOptions
  }, options.socketServerOptions || {}));

  socketHandlers.attachSocketIO(io, {
    sessionMiddleware,
    clientSession,
    db,
    stock,
    stockService,
    enableBackgroundSync: options.enableBackgroundSync !== false
  });

  return {
    app,
    server: httpServer,
    httpServer,
    io,
    clientSession,
    sessionMiddleware,
    corsOptions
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

async function startApiServer(options = {}){
  const host = options.host !== undefined ? options.host : config.getApiHost();
  const port = options.port !== undefined ? options.port : config.getApiPort();
  const redisUrl = options.redisUrl || config.getRedisUrl();
  const injectedClient = Boolean(options.clientSession);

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

  const instance = createApiServer(Object.assign({}, options, { clientSession }));

  // Multi-process / multi-instance Socket.IO broadcasting via Redis pub/sub.
  let adapterClients = null;
  const shouldEnableAdapter = options.enableRedisAdapter !== undefined
    ? options.enableRedisAdapter
    : ownsRedisClient;
  if(shouldEnableAdapter) {
    adapterClients = await redisLib.setupRedisAdapter(instance.io, redisUrl);
  }
  instance.adapterClients = adapterClients;

  // Startup data jobs (previously in app.js master). Disabled automatically
  // when a caller injects its own client (tests) unless explicitly requested.
  const shouldRunStartupTasks = options.runStartupTasks !== undefined
    ? options.runStartupTasks
    : !injectedClient;
  if(shouldRunStartupTasks) {
    setImmediate(() => {
      try {
        const industry_theme_map = require('./include/industry_theme_map.js');
        industry_theme_map.industry_build(clientSession);
        industry_theme_map.theme_build(clientSession);
      } catch (err) {
        console.error('startup industry/theme build error:', err && err.message ? err.message : err);
      }
    });
  }

  try {
    await listen(instance.server, port, host);
  } catch (err) {
    try { if(instance.io) instance.io.close(); } catch (e) { /* ignore */ }
    try { if(redisClient && redisClient.isOpen) await redisClient.quit(); } catch (e) { /* ignore */ }
    throw err;
  }

  const address = instance.server.address();
  instance.host = host;
  instance.port = address && typeof address === 'object' ? address.port : port;

  instance.close = async () => {
    try { await new Promise((resolve) => instance.io.close(() => resolve())); }
    catch (e) { try { instance.server.close(); } catch (e2) { /* ignore */ } }
    try { if(instance.adapterClients) {
      if(instance.adapterClients.pubClient && instance.adapterClients.pubClient.isOpen) await instance.adapterClients.pubClient.quit();
      if(instance.adapterClients.subClient && instance.adapterClients.subClient.isOpen) await instance.adapterClients.subClient.quit();
    } } catch (e) { /* ignore */ }
    if(ownsRedisClient && redisClient && redisClient.isOpen) {
      try { await redisClient.quit(); } catch (e) { /* ignore */ }
    }
  };

  return instance;
}

if(require.main === module) {
  startApiServer().then((instance) => {
    console.log(`[api] API + Socket.IO server listening on http://${instance.host}:${instance.port}`);
  }).catch((err) => {
    console.error('[api] failed to start server:', err && err.stack ? err.stack : err);
    process.exit(1);
  });
}

module.exports = {
  createApiServer,
  startApiServer
};
