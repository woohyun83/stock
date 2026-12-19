'use strict';

const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const config = require('./config.js');
const defaultDb = require('./db.js');
const defaultStock = require('./stock.js');
const defaultStockService = require('./stock_service.js');
const defaultApiRouter = require('./api_router.js');

// JSON error handler for /api bodies (e.g. malformed JSON from body-parser).
// Can be mounted on the dedicated API app or on the combined legacy app.
function apiErrorHandler(err, req, res, next){
  const isApiPath = req.path && req.path.indexOf('/api') === 0;
  if(isApiPath){
    const status = (err && (err.status || err.statusCode)) || 500;
    if(status === 400 || (err && err.type === 'entity.parse.failed')){
      return res.status(400).json({ error: 'invalid request body' });
    }
    if(status >= 500) console.error('API request error:', err && err.stack ? err.stack : err);
    return res.status(status).json({ error: status >= 500 ? 'internal server error' : 'bad request' });
  }
  return next(err);
}

function createApiApp(options = {}){
  const clientSession = options.clientSession || global.clientSession;
  const db = options.db || defaultDb;
  const stock = options.stock || defaultStock;
  const stockService = options.stockService || defaultStockService;
  const corsOptions = options.corsOptions !== undefined ? options.corsOptions : config.getCorsOptions();
  const sessionMiddleware = options.sessionMiddleware;

  const app = express();
  if(options.trustProxy) app.set('trust proxy', 1);

  // CORS must run before parsers/session so preflight and error responses get headers.
  app.use(cors(corsOptions));
  app.use(bodyParser.urlencoded({ extended: true }));
  app.use(bodyParser.json());
  if(sessionMiddleware) app.use(sessionMiddleware);

  app.get('/', (req, res) => {
    res.json({ name: 'stock-api', status: 'ok', socket: true });
  });

  app.use('/api', defaultApiRouter.createApiRouter({ clientSession, db, stock, stockService }));

  // Unknown non-API routes -> JSON 404
  app.use((req, res) => {
    res.status(404).json({ error: 'not found' });
  });
  app.use(apiErrorHandler);

  return app;
}

module.exports = {
  createApiApp,
  apiErrorHandler
};
