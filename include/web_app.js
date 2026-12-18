'use strict';

const express = require('express');
const bodyParser = require('body-parser');
const path = require('path');
const config = require('./config.js');
const defaultDb = require('./db.js');
const defaultStock = require('./stock.js');

function createWebApp(options = {}){
  const clientSession = options.clientSession || global.clientSession;
  const db = options.db || defaultDb;
  const stock = options.stock || defaultStock;
  const sessionMiddleware = options.sessionMiddleware;

  const webOptions = Object.assign({
    socketUrl: config.getSocketUrl(),
    apiUrl: config.getApiUrl(),
    apiPort: config.getApiPort(),
    combined: false,
    viewsDir: path.join(__dirname, '..', 'views'),
    staticDir: path.join(__dirname, '..', 'static')
  }, options.web || {});

  // Delegate to the shared db helper in combined mode and in tests.
  // In split mode the default host is derived from req.hostname + API_PORT.
  async function buildRenderLocals(req, extra){
    const opts = Object.assign({}, extra || {});
    const explicitSocket = config.normalizeUrl(webOptions.socketUrl);
    const explicitApi = config.normalizeUrl(webOptions.apiUrl);

    if(webOptions.combined) {
      let dbHost = '';
      try { dbHost = await db.get_websocket_host(); } catch (e) { dbHost = ''; }
      opts.socket_url = explicitSocket;
      opts.api_url = explicitApi;
      opts.websocket_host = explicitSocket || dbHost || '';
      opts.socket_script_url = explicitSocket
        ? explicitSocket + '/socket.io/socket.io.js'
        : '/socket.io/socket.io.js';
    } else {
      const resolveOpts = {
        socketUrl: webOptions.socketUrl,
        apiUrl: webOptions.apiUrl,
        apiPort: webOptions.apiPort,
        combined: false
      };
      const socketUrl = config.resolveSocketUrl(req, resolveOpts);
      const apiUrl = config.resolveApiUrl(req, resolveOpts);
      opts.socket_url = socketUrl;
      opts.api_url = apiUrl;
      opts.websocket_host = socketUrl;
      opts.socket_script_url = socketUrl
        ? socketUrl + '/socket.io/socket.io.js'
        : '/socket.io/socket.io.js';
    }
    return opts;
  }

  const app = express();
  app.set('view engine', 'pug');
  app.set('views', webOptions.viewsDir);
  if(options.trustProxy) app.set('trust proxy', 1);

  app.use(bodyParser.urlencoded({ extended: true }));
  app.use(bodyParser.json());
  app.use('/static', express.static(webOptions.staticDir));
  if(sessionMiddleware) app.use(sessionMiddleware);

  // Defaults for template variables used by layout/views.
  app.use(function(req, res, next){
    res.locals.socket_url = '';
    res.locals.api_url = '';
    res.locals.websocket_host = '';
    res.locals.socket_script_url = '/socket.io/socket.io.js';
    next();
  });

  app.get('/', function(req, res) {
    if(req.session.login){
      req.session.nextpage = '/';
      res.redirect('/stock');
    }else{
      req.session.nextpage = '/';
      res.redirect('/check');
    }
  });

  app.route('/check')
  .get(async function(req, res, next){
    if(req.session.login){
      var nextpage = req.session.nextpage;
      if(nextpage == null || nextpage == undefined){
        res.redirect('/');
      }else{
        res.redirect(nextpage);
      }
    }else{
      var show = "";
      if(req.session.login != undefined && !req.session.login){
        show = "show";
      }

      const opts = await buildRenderLocals(req, {
        body_id: 'Home',
        title: 'Home',
        show: show,
        user: {}
      });

      res.render('check', opts);
    }
  })
  .post(async function(req, res){
    var userInfo = await db.login(req.body.mb_id, req.body.mb_password);
    req.session.login = userInfo.result;
    if(userInfo.result){
      req.session.userInfo = userInfo;

      var nextpage = req.session.nextpage;
      if(nextpage == null || nextpage == undefined){
        res.redirect('/');
      }else{
        req.session.nextpage = null;
        res.redirect(nextpage);
      }
    }else{
      res.redirect('/check');
    }
  });

  app.get('/logout', function(req, res) {
    req.session.destroy();
    res.redirect('/check');
  });

  app.get('/manage-config', async function(req, res) {
    if(req.session.login){
      const opts = await buildRenderLocals(req, {
        body_id: 'manage-config',
        title: 'manage-config',
        config_menu: 'active',
        user: req.session.userInfo,
        config: await db.get_config(),
        vr_exe: ""
      });
      res.render('manage-config', opts);
    }else{
      req.session.nextpage = '/manage-config';
      res.redirect('/check');
    }
  });

  app.post('/set-config', function(req, res) {
    var result = db.set_config(req.body);
    res.send(result);
  });

  app.get('/lotto', async function(req, res) {
    if(req.session.login){
      req.session.userInfo = JSON.parse(await clientSession.get('user_' + req.session.userInfo.id));

      const opts = await buildRenderLocals(req, {
        body_id: 'lotto',
        title: 'lotto',
        lotto: 'active',
        user: req.session.userInfo,
        week: await db.get_lotto_week()
      });

      res.render('lotto', opts);
    }else{
      req.session.nextpage = '/lotto';
      res.redirect('/check');
    }
  });

  app.get('/stock', async function(req, res) {
    if(req.session.login){
      req.session.userInfo = JSON.parse(await clientSession.get('user_' + req.session.userInfo.id));

      const opts = await buildRenderLocals(req, {
        body_id: 'stock',
        title: 'stock',
        stock: 'active',
        user: req.session.userInfo
      });

      opts.dates = await stock.get_stock_date();
      // determine latest date and load its stocks for initial render
      let latestDate = null;
      if (Array.isArray(opts.dates) && opts.dates.length > 0) {
        // pick max (dates stored as YYYYMMDD strings)
        latestDate = opts.dates.slice().sort().slice(-1)[0];
        // use enriched list with previous day's values
        opts.stocks = await stock.get_stock_list_with_prev(latestDate);
      } else {
        opts.stocks = [];
      }

      res.render('stock', opts);
    }else{
      req.session.nextpage = '/stock';
      res.redirect('/check');
    }
  });

  return app;
}

module.exports = {
  createWebApp
};
