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
const { logger, shutdownLogger } = require('./include/logger.js');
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

  logger.info('[api] starting host=%s port=%s redis=%s pid=%s', host, port, redisUrl, process.pid);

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
        logger.error('[api] startup industry/theme build error: %s', err && err.stack ? err.stack : err);
      }
    });
  }

  try {
    await listen(instance.server, port, host);
  } catch (err) {
    logger.error('[api] failed to listen on %s:%s: %s', host, port, err && err.stack ? err.stack : err);
    try { if(instance.io) instance.io.close(); } catch (e) { /* ignore */ }
    try { if(redisClient && redisClient.isOpen) await redisClient.quit(); } catch (e) { /* ignore */ }
    throw err;
  }

  const address = instance.server.address();
  instance.host = host;
  instance.port = address && typeof address === 'object' ? address.port : port;
  logger.info('[api] listening on http://%s:%s', instance.host, instance.port);

  instance.close = async () => {
    logger.info('[api] closing server pid=%s', process.pid);
    try { await new Promise((resolve) => instance.io.close(() => resolve())); }
    catch (e) { try { instance.server.close(); } catch (e2) { /* ignore */ } }
    try { if(instance.adapterClients) {
      if(instance.adapterClients.pubClient && instance.adapterClients.pubClient.isOpen) await instance.adapterClients.pubClient.quit();
      if(instance.adapterClients.subClient && instance.adapterClients.subClient.isOpen) await instance.adapterClients.subClient.quit();
    } } catch (e) { /* ignore */ }
    if(ownsRedisClient && redisClient && redisClient.isOpen) {
      try { await redisClient.quit(); } catch (e) { /* ignore */ }
    }
    logger.info('[api] server closed pid=%s', process.pid);
  };

  return instance;
}

if(require.main === module) {
  let instance = null;
  let shuttingDown = false;

  const shutdown = (signal, exitCode = 0) => {
    if(shuttingDown) return;
    shuttingDown = true;
    logger.info('[api] received %s, shutting down pid=%s', signal, process.pid);
    Promise.resolve()
      .then(() => (instance && instance.close ? instance.close() : null))
      .catch((err) => logger.error('[api] shutdown error: %s', err && err.stack ? err.stack : err))
      .then(() => shutdownLogger())
      .catch((err) => console.error('[api] logger shutdown error:', err && err.message ? err.message : err))
      .then(() => process.exit(exitCode));
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('uncaughtException', (err) => {
    logger.error('[api] uncaughtException: %s', err && err.stack ? err.stack : err);
    shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (reason) => {
    logger.error('[api] unhandledRejection: %s', reason && reason.stack ? reason.stack : reason);
  });

  startApiServer().then((started) => {
    instance = started;
    logger.info('[api] API + Socket.IO server listening on http://%s:%s', instance.host, instance.port);
  }).catch((err) => {
    logger.error('[api] failed to start server: %s', err && err.stack ? err.stack : err);
    shutdownLogger()
      .catch(() => {})
      .then(() => process.exit(1));
  });
}

module.exports = {
  createApiServer,
  startApiServer
};
