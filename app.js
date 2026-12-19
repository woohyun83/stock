'use strict';

// Legacy combined mode: serves Web UI, /api and Socket.IO from a single Node
// process (backward compatible `node app.js`). For the split deployment run
// `npm run start:api` (server_api.js) and `npm run start:web` (server_web.js).

const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const cluster = require('cluster');

const config = require('./include/config.js');
const sessionLib = require('./include/session.js');
const redisLib = require('./include/redis.js');
const { createWebApp } = require('./include/web_app.js');
const { createApiRouter } = require('./include/api_router.js');
const { apiErrorHandler } = require('./include/api_app.js');
const socketHandlers = require('./include/socket_handlers.js');
const industry_theme_map = require('./include/industry_theme_map.js');
const db = require('./include/db.js');
const stock = require('./include/stock.js');
const stock_service = require('./include/stock_service.js');

function createCombinedServer(options = {}){
  const clientSession = options.clientSession || global.clientSession;
  if(clientSession) global.clientSession = clientSession;

  const corsOptions = options.corsOptions !== undefined ? options.corsOptions : config.getCorsOptions();
  const sessionMiddleware = options.sessionMiddleware || sessionLib.createSessionMiddleware({
    clientSession,
    store: options.store,
    secret: options.sessionSecret
  });
  const webOptions = Object.assign({
    combined: true,
    socketUrl: config.getSocketUrl(),
    apiUrl: config.getApiUrl()
  }, options.web || {});

  const app = createWebApp({
    clientSession,
    db,
    stock,
    sessionMiddleware,
    web: webOptions
  });

  // JSON REST API on the same app (shares session cookie auth and stock_service logic).
  app.use(cors(corsOptions));
  app.use('/api', createApiRouter({ clientSession, db, stock, stockService: stock_service }));
  app.use(apiErrorHandler);

  const httpServer = http.createServer(app);
  const io = new Server(httpServer, { cors: corsOptions });

  socketHandlers.attachSocketIO(io, {
    sessionMiddleware,
    clientSession,
    db,
    stock,
    stockService: stock_service,
    enableBackgroundSync: options.enableBackgroundSync !== false
  });

  return {
    app,
    server: httpServer,
    httpServer,
    io,
    sessionMiddleware,
    clientSession,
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

async function startWorker(){
  try {
    const clientSession = await redisLib.createSessionClient(config.getRedisUrl());
    global.clientSession = clientSession;
    await redisLib.seedDefaults(clientSession);

    const instance = createCombinedServer({ clientSession });

    // Setup modern Redis adapter for socket.io using @socket.io/redis-adapter.
    // Create separate pub/sub clients and connect them asynchronously.
    redisLib.setupRedisAdapter(instance.io, config.getRedisUrl());

    let port = await clientSession.get('websocket_port');
    if(!port) port = "3000";

    try {
      await listen(instance.server, port);
    } catch (err) {
      console.error('HTTP server error on listen:', err && err.stack ? err.stack : err);
      if(err && err.code === 'EADDRINUSE') {
        console.error('Port', port, 'is already in use. Another process is listening on this port.');
      }
      try { process.exit(1); } catch (e) { /* ignore */ }
      return;
    }

    global.__basedir = __dirname;
    global.clientSession = clientSession;
    const pid = (cluster.worker && cluster.worker.process && cluster.worker.process.pid) || process.pid;
    console.log('http load Success! work process pid : ' + pid);

    // Also expose the resolved port for diagnostics.
    instance.port = instance.server.address() && instance.server.address().port;
  } catch (err) {
    console.error('Combined server worker startup error:', err && err.stack ? err.stack : err);
    try { process.exit(1); } catch (e) { /* ignore */ }
  }
}

async function startMaster(){
  try {
    const clientSession = await redisLib.createSessionClient(config.getRedisUrl());
    await redisLib.seedDefaults(clientSession);
    try {
      industry_theme_map.industry_build(clientSession);
      industry_theme_map.theme_build(clientSession);
    } catch (err) {
      console.error('startup industry/theme build error:', err && err.message ? err.message : err);
    }
  } catch (err) {
    console.error('Master Redis connection error:', err && err.message ? err.message : err);
  }
}

if(require.main === module) {
  const numCPUs = require('os').cpus().length;
  cluster.schedulingPolicy = cluster.SCHED_RR;

  if(cluster.isPrimary || cluster.isMaster) {
    for(let i = 0; i < numCPUs; i++) {
      cluster.fork();
    }
    cluster.on('exit', function(worker, code, signal){
      if(code == 200 || code == 1){
        // preserve legacy behavior
        cluster.fork();
      }
    });
    startMaster();
  } else {
    startWorker();
  }
}

module.exports = {
  createCombinedServer
};
