const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const path = require('path');
const { DateTime } = require('luxon');

const cluster = require('cluster');
const { createAdapter } = require('@socket.io/redis-adapter');
const { createClient } = require('redis');
const expressSession = require('express-session');
const _connectRedis = require('connect-redis');

let RedisStore;
try {
  if (typeof _connectRedis === 'function') {
    // old/commonjs style: require('connect-redis')(session)
    RedisStore = _connectRedis(expressSession);
  } else if (_connectRedis && typeof _connectRedis.default === 'function') {
    // some builds export a default function
    RedisStore = _connectRedis.default(expressSession);
  } else if (_connectRedis && typeof _connectRedis.default === 'object') {
    // default export is already the store class/object
    RedisStore = _connectRedis.default;
  } else if (_connectRedis && typeof _connectRedis.RedisStore === 'function') {
    // uncommon shape: named export
    RedisStore = _connectRedis.RedisStore;
  } else {
    // fallback: try to use the module itself
    RedisStore = _connectRedis;
  }
} catch (err) {
  console.error('Error initializing connect-redis store adapter:', err);
  RedisStore = null;
}

const app = express();
var http = require('http').Server(app);
var io = require('socket.io')(http, {
  cors: {
    origin: true,
    credentials: true
  }
});

// Setup modern Redis adapter for socket.io using @socket.io/redis-adapter.
// Create separate pub/sub clients and connect them asynchronously.
(async () => {
  try {
    const pubClient = createClient({ url: 'redis://127.0.0.1:6379' });
    const subClient = pubClient.duplicate();

    await pubClient.connect();
    await subClient.connect();

    io.adapter(createAdapter(pubClient, subClient));
  } catch (err) {
    console.error('Error setting up redis adapter for socket.io:', err);
  }
})();

const clientSession = createClient({
  url: 'redis://localhost:6379' // 자신의 Redis 서버 URL
});

clientSession.connect().catch(console.error);

clientSession.exists('websocket_ip', function(err, reply){
  if(reply != 1){
    clientSession.set('websocket_ip', 'localhost');

    var user = new Object();

    user.id = 'admin';
    user.password = 'admin';
    user.name = '관리자';
    user.profile = '관리자';
    user.email = '';
    user.admin_yn = 'Y';
    clientSession.sAdd('user', user.id);
    clientSession.set('user_admin', JSON.stringify(user));
  }
});

let redisStore = null;
if (!RedisStore) {
  console.error('RedisStore not available; continuing without a Redis session store.');
} else {
  // Create the store instance. Some RedisStore implementations are classes
  // (used with `new`) while older ones return a constructor function from
  // which we should create an instance with `new` as well. This should
  // work for the common variants.
  try {
    redisStore = new RedisStore({
      client: clientSession,
      prefix: 'myapp:',
      ttl: 1800
    });
  } catch (err) {
    // If `new` fails, try calling as a factory function
    try {
      redisStore = RedisStore({
        client: clientSession,
        prefix: 'myapp:',
        ttl: 1800
      });
    } catch (err2) {
      console.error('Failed to create RedisStore instance with both `new` and factory call:', err, err2);
      redisStore = null;
    }
  }
}

const config = require('./include/config.js');
const db = require('./include/db.js');
const stock = require('./include/stock.js');
const industry_theme_map = require('./include/industry_theme_map.js');
const stock_service = require('./include/stock_service.js');
const api_router = require('./include/api_router.js');
  
async function get_websocket_port(){
  var port = await clientSession.get('websocket_port');
  if(!port){
    port = "3000";
  }
  return port;
}

async function start_server(){
  industry_theme_map.industry_build(clientSession);
  industry_theme_map.theme_build(clientSession);


  // const fixedMd2 = ['0127','0128','0129','0130','0303','0506','0603','1006','1007','1008']; //2025
  // // const stock_date = await stock.get_stock_date();
  // for(var idx in fixedMd2){
  //   var md = "2025" + fixedMd2[idx];
  //   clientSession.del("stock_list_" + md);
  // }
  // var test = await clientSession.keys('industry_info:' + '*');
  // var test = await clientSession.sMembers('stock_list_' + '20251006');
  // var test = await clientSession.get('industry_map');
  // console.log(test);
  
  // for(var idx in test){
  //   console.log(test[idx]);
  // }

  // clientSession.del("stock_list_20251111");
  
  // clientSession.sRem("stock_date", "20251111");

  // var user = await clientSession.sMembers('user');

  // for(var idx in user){
  //   var userinfo = JSON.parse(await clientSession.get('user_' + user[idx]));
  //   console.log(userinfo);
  // }
}

//CPU개수
var numCPUs = require('os').cpus().length;

//cluster 스케쥴링은 round robin으로 세팅
cluster.schedulingPolicy = cluster.SCHED_RR;

//마스터인 경우 클러스터만 생성하고 클러스터가 죽은 경우에 다시 살림
if (cluster.isMaster) {
	//CPU개수만큼 cluster 생성
	for (var i = 0; i < numCPUs; i++) {
		cluster.fork();
	}
	cluster.on('exit', function(worker, code, signal){
		if(code == 200 || code == 1){
			//발생한 경우가 없어 확인 못 함
			cluster.fork();
		}
	});
  start_server();
} else {
  var session = expressSession({
    secret: 'my key',
    resave: false,
    saveUninitialized:false,
    store: redisStore,
    cookie: {
      httpOnly: true,
      secure: false,
      sameSite: 'lax'
    }
  });  

  app.set('view engine', 'pug');
  app.set('views', path.join(__dirname, 'views'));
  app.use(bodyParser.urlencoded({extended:true}));
  app.use(bodyParser.json());
  const corsOptions = {
    origin: true,
    credentials: true
  };
  app.use(cors(corsOptions));
  app.use('/static', express.static(path.join(__dirname, 'static')));
  app.use(session);

  // JSON REST API for mobile/web clients (shares session cookie auth and stock_service logic)
  app.use('/api', api_router.createApiRouter({ clientSession, db, stock, stockService: stock_service }));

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

      const opts = new Object();

      opts.body_id = 'Home';
      opts.title = 'Home';
      opts.show = show;
      opts.user = new Object();
      opts.websocket_host = await db.get_websocket_host();

      res.render('check', opts);
    }
  })
  .post(async function(req,res){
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
      const opts = new Object();

      opts.body_id = 'manage-config';
      opts.title = 'manage-config';
      opts.config_menu = 'active';
      opts.user = req.session.userInfo;

      opts.config = await db.get_config();
      opts.vr_exe = "";

      opts.websocket_host = await db.get_websocket_host();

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

      const opts = new Object();

      opts.body_id = 'lotto';
      opts.title = 'lotto';
      opts.lotto = 'active';
      opts.user = req.session.userInfo;

      opts.week = await db.get_lotto_week();

      opts.websocket_host = await db.get_websocket_host();

      res.render('lotto', opts);
    }else{
      req.session.nextpage = '/lotto';
      res.redirect('/check');
    }
  });
  
  app.get('/stock', async function(req, res) {
    if(req.session.login){
      req.session.userInfo = JSON.parse(await clientSession.get('user_' + req.session.userInfo.id));

      const opts = new Object();

      opts.body_id = 'stock';
      opts.title = 'stock';
      opts.stock = 'active';
      opts.user = req.session.userInfo;

      opts.dates = await stock.get_stock_date();
      // determine latest date and load its stocks for initial render
      let latestDate = null;
      if (Array.isArray(opts.dates) && opts.dates.length > 0) {
        // pick max (dates stored as YYYYMMDD strings)
        latestDate = opts.dates.sort().slice(-1)[0];
        // use enriched list with previous day's values
        opts.stocks = await stock.get_stock_list_with_prev(latestDate);
      } else {
        opts.stocks = [];
      }

      opts.websocket_host = await db.get_websocket_host();

      res.render('stock', opts);
    }else{
      req.session.nextpage = '/stock';
      res.redirect('/check');
    }
  });

  // JSON error handler for /api (e.g. malformed JSON request bodies from body-parser)
  app.use(function(err, req, res, next){
    if(req.path && req.path.indexOf('/api') === 0){
      const status = err && (err.status || err.statusCode) || 500;
      if(status === 400 || (err && err.type === 'entity.parse.failed')){
        return res.status(400).json({ error: 'invalid request body' });
      }
      if(status >= 500) console.error('API request error:', err && err.stack ? err.stack : err);
      return res.status(status).json({ error: status >= 500 ? 'internal server error' : 'bad request' });
    }
    return next(err);
  });

  var server;
  get_websocket_port().then(function(resolvedData) {
    server = http.listen(resolvedData, function(){
      global.__basedir = __dirname;
      global.clientSession = clientSession;

      console.log('http load Success! work process pid : ' + cluster.worker.process.pid);
    });
    // attach error handler so EADDRINUSE and other listen errors are caught and logged
    server.on('error', function(err){
      console.error('HTTP server error on listen:', err && err.stack ? err.stack : err);
      if(err && err.code === 'EADDRINUSE'){
        console.error('Port', resolvedData, 'is already in use. Another process is listening on this port.');
      }
      // exit the worker process so cluster master can decide to restart if desired
      try{ process.exit(1); }catch(e){/*ignore*/}
    });
  });
  
  io.engine.use(session);
  //클러스터인 경우 웹소켓 연결
  io.on('connection', function(socket){
    console.log('user connected: ' + socket.id + ' worker id : ' + cluster.worker.id);
    
    // trigger background job: ensure stock_date has entries from 2025-01-01 to today
    (async () => {
      const lockKey = 'stock_fill_lock_v1';
      const lockTtl = 60 * 10; // 10 minutes
      try{
        // attempt to acquire lock (SET NX EX)
        const acquired = await clientSession.set(lockKey, String(process.pid || '1'), { NX: true, EX: lockTtl });
        if(!acquired){
          console.log('Background stock fill: lock not acquired, skipping on this worker.');
          return;
        }

        const start = '20250101';
        const kst = DateTime.now().setZone('Asia/Seoul');
        let endDateObj = new Date(kst);

        if(kst.hour < 10){
          // before 10:00 KST -> use yesterday
          endDateObj.setDate(endDateObj.getDate() - 1);
          console.log('Background stock fill: KST', kst.toFormat('yyyy-MM-dd HH:mm:ss'), 'before 10:00, using yesterday as end:', endDateObj.toISOString().slice(0,10));
        }else{
          console.log('Background stock fill: KST after 10:00, including today:', kst.toFormat('yyyy-MM-dd'));
        }
        const yyyy = endDateObj.getFullYear();
        const mm = String(endDateObj.getMonth() + 1).padStart(2, '0');
        const dd = String(endDateObj.getDate()).padStart(2, '0');
        const end = `${yyyy}${mm}${dd}`;

        const allDates = await clientSession.sMembers('stock_date');
        const have = new Set((allDates || []).map(d => String(d)));

        // iterate dates from start to end and call make_stock_data_for if missing
        let cur = new Date(start.slice(0,4) + '-' + start.slice(4,6) + '-' + start.slice(6,8));
        const last = new Date(end.slice(0,4) + '-' + end.slice(4,6) + '-' + end.slice(6,8));
        const addedDates = [];
        while(cur <= last){
          const y = cur.getFullYear();
          const m = String(cur.getMonth() + 1).padStart(2, '0');
          const d = String(cur.getDate()).padStart(2, '0');
          const key = `${y}${m}${d}`;
          if(!have.has(key)){
            try{
              const result = await stock.make_stock_data_for(`${y}-${m}-${d}`);
              // record that we added data for this date
              if(result.result){
                addedDates.push(key);
              }
              // small delay to be gentle to KRX
              await new Promise(r => setTimeout(r, 200));
            }catch(e){ console.error('Background make_stock_data_for error for', key, e && e.message); }
          }
          cur.setDate(cur.getDate() + 1);
        }
        // if we added any dates, notify all connected websocket clients so they can refresh
        try{
          if(addedDates.length > 0){
            // try to fetch authoritative date list
            let allDatesLatest = [];
            try{
              allDatesLatest = await stock.get_stock_date();
            }catch(e){
              try{ allDatesLatest = await clientSession.sMembers('stock_date'); }catch(e2){ allDatesLatest = []; }
            }
            io.emit('notify_stock_data_updated', { addedDates: addedDates, allDates: allDatesLatest });
          }
        }catch(e){ console.error('Failed to emit notify_stock_data_updated', e && e.message); }
      }catch(err){ console.error('Background stock fill error:', err && err.message); }
      finally{
        try{ await clientSession.del('stock_fill_lock_v1'); }catch(e){/*ignore*/}
      }
    })();

    socket.on('connect', function(){
      io.to(socket.id).emit('dt', new Date().toGMTString());
    });

    socket.on('disconnect', function(){
      //console.log('user disconnected: ' + socket.id + ' worker id : ' + cluster.worker.id);
    });
    
    socket.on('req_make_lotto', async function() {
      io.to(socket.id).emit('res_get_lotto', await db.make_lotto());
    });
    
    socket.on('req_get_lotto', async function(data) {
      io.to(socket.id).emit('res_get_lotto', await db.get_lotto(data));
    });
    
    // request per-date stock list via websocket: payload may be date string or {date, topN, page, pageSize}
    socket.on('req_stock_data', async function(payload) {
      try{
        const result = await stock_service.queryStocks(payload, { clientSession, stock });
        io.to(socket.id).emit('res_stock_data', result);
      }catch(err){
        console.error('WS req_stock_data error:', err && err.message);
        if(err && err.status === 400){
          io.to(socket.id).emit('res_stock_data', { error: err.message });
        }else{
          io.to(socket.id).emit('res_stock_data', { error: 'internal', message: err && err.message });
        }
      }
    });

    // request historical series for a stock code via websocket
    // payload may be string code or object { code, start, end }
    socket.on('req_stock_history', async function(payload) {
      try{
        let code, start, end;
        if(typeof payload === 'string') code = payload;
        else if(payload && typeof payload === 'object'){
          code = payload.code;
          start = payload.start;
          end = payload.end;
        }
        if(!code || typeof code !== 'string'){
          io.to(socket.id).emit('res_stock_history', { error: 'invalid code' });
          return;
        }
        const result = await stock_service.getStockHistory(code, start, end, { clientSession, stock });
        io.to(socket.id).emit('res_stock_history', result);
      }catch(err){
        console.error('WS req_stock_history error:', err && err.message);
        if(err && err.status === 400){
          io.to(socket.id).emit('res_stock_history', { error: err.message });
        }else{
          io.to(socket.id).emit('res_stock_history', { error: 'internal', message: err && err.message });
        }
      }
    });

    socket.on('req_delete_stock_date', async function(data) {
      var result = await stock.delete_stock_date(data);
      io.to(socket.id).emit('res_delete_stock_date', result);
    });

    // locate stock index/page for current filters so client can navigate to the page containing a code
    socket.on('req_locate_stock', async function(payload){
      try{
        const result = await stock_service.locateStock(payload, { clientSession, stock });
        io.to(socket.id).emit('res_locate_stock', result);
      }catch(err){
        console.error('req_locate_stock error', err && err.message);
        io.to(socket.id).emit('res_locate_stock', { error: err && err.message });
      }
    });

    // Watchlist handlers: per-user Redis hash watchlist:<userId> (user id comes from session)
    socket.on('req_watchlist_get', async function(/*payload*/) {
      try{
        if(socket.request.session && socket.request.session.login){
          const map = await stock_service.getWatchlist(socket.request.session.userInfo.id, { clientSession });
          io.to(socket.id).emit('res_watchlist_get', map || {});
        }
      }catch(err){
        console.error('req_watchlist_get error', err && err.message);
        io.to(socket.id).emit('res_watchlist_get', {});
      }
    });

    socket.on('req_watchlist_add', async function(payload) {
      try{
        if(socket.request.session && socket.request.session.login){
          const userId = socket.request.session.userInfo.id;
          let map;
          if(payload && payload.code){
            const code = String(payload.code);
            const name = (payload.name || '').toString();
            map = await stock_service.addWatchlist(userId, code, name, { clientSession });
          }else{
            map = await stock_service.getWatchlist(userId, { clientSession });
          }
          io.to(socket.id).emit('res_watchlist_get', map || {});
        }
      }catch(err){
        console.error('req_watchlist_add error', err && err.message);
        io.to(socket.id).emit('res_watchlist_get', {});
      }
    });

    socket.on('req_watchlist_remove', async function(payload) {
      try{
        if(socket.request.session && socket.request.session.login){
          const userId = socket.request.session.userInfo.id;
          let map;
          if(payload && payload.code){
            const code = String(payload.code);
            map = await stock_service.removeWatchlist(userId, code, { clientSession });
          }else{
            map = await stock_service.getWatchlist(userId, { clientSession });
          }
          io.to(socket.id).emit('res_watchlist_get', map || {});
        }
      }catch(err){
        console.error('req_watchlist_remove error', err && err.message);
        io.to(socket.id).emit('res_watchlist_get', {});
      }
    });
  });
}
