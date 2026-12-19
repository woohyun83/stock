'use strict';

const { DateTime } = require('luxon');
const defaultDb = require('./db.js');
const defaultStock = require('./stock.js');
const defaultStockService = require('./stock_service.js');
const { sanitizeUser } = require('./api_router.js');

// ---------------------------------------------------------------------------
// Socket.IO auth helpers (100% WebSocket auth for web/mobile clients)
// Shares the same express-session cookie session as the REST API / web app.
//   auth:me     (ack)                   -> { ok: true, user } | { ok: false, error: 'Unauthorized' }
//   auth:login  ({ id, password }, ack) -> { ok: true, user } | { ok: false, error }
//   auth:logout (ack)                   -> { ok: true }
// ---------------------------------------------------------------------------

function getSocketSession(socket){
  return socket && socket.request && socket.request.session ? socket.request.session : null;
}

function isLoggedInSession(session){
  return !!(session && session.login && session.userInfo && session.userInfo.id);
}

function replyAck(ack, payload){
  if(typeof ack === 'function') ack(payload);
}

function readLoginFields(payload){
  const body = payload && typeof payload === 'object' ? payload : {};
  const id = body.id !== undefined ? body.id : (body.userId !== undefined ? body.userId : (body.mb_id !== undefined ? body.mb_id : body.user_id));
  const password = body.password !== undefined ? body.password : body.mb_password;
  return { id, password };
}

// express-session only writes the connect.sid cookie on HTTP responses that
// modify the session. A client that talks to this server exclusively over
// WebSocket(Socket.IO) has no such HTTP request, so a session created during
// the handshake would never reach the browser and the login stored in it
// would be lost on the next reconnect/reload. This engine.io middleware runs
// right after the express-session middleware: inside the same handshake
// request it marks and persists a not-logged-in session, so Set-Cookie is
// included in the handshake (polling) or upgrade (websocket) response.
function ensureSocketSessionCookie(req, res, next){
  try{
    const session = req && req.session;
    if(session && !session.login){
      if(!session.createdAt) session.createdAt = new Date().toISOString();
      if(typeof session.save === 'function'){
        session.save(function(err){
          if(err) console.error('WS session save error:', err && err.message ? err.message : err);
          next();
        });
        return;
      }
    }
  }catch(err){
    console.error('WS session middleware error:', err && err.message ? err.message : err);
  }
  next();
}

// Fill stock_date/stock_list_* from KRX for every missing date between
// 2025-01-01 and the latest completed trading day (KST 10:00 cutoff).
// Uses a Redis lock so only one worker/instance runs it at a time.
async function runStockBackgroundFill({ io, clientSession, stock, socketId }){
  const lockKey = 'stock_fill_lock_v1';
  const lockTtl = 60 * 10; // 10 minutes
  try {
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
      console.log('Background stock fill: KST', kst.toFormat('yyyy-MM-dd HH:mm:ss'), 'before 10:00, using yesterday as end:', endDateObj.toISOString().slice(0, 10));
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
    let cur = new Date(start.slice(0, 4) + '-' + start.slice(4, 6) + '-' + start.slice(6, 8));
    const last = new Date(end.slice(0, 4) + '-' + end.slice(4, 6) + '-' + end.slice(6, 8));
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
          if(result && result.result){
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
      if(addedDates.length > 0 && io){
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
  }catch(err){
    console.error('Background stock fill error:', err && err.message);
  }finally{
    try{ await clientSession.del(lockKey); }catch(e){ /* ignore */ }
  }
}

// Attach session middleware and all realtime (Socket.IO) handlers to an
// existing Socket.IO server instance. This is the API+Socket.IO process in the
// split deployment and the combined app.js in legacy mode.
function attachSocketIO(io, options = {}){
  const clientSession = options.clientSession || global.clientSession;
  const db = options.db || defaultDb;
  const stock = options.stock || defaultStock;
  const stockService = options.stockService || defaultStockService;
  const sessionMiddleware = options.sessionMiddleware;
  const enableBackgroundSync = options.enableBackgroundSync !== false;

  if(sessionMiddleware && io.engine && typeof io.engine.use === 'function') {
    io.engine.use(sessionMiddleware);
    io.engine.use(ensureSocketSessionCookie);
  }

  io.on('connection', function(socket){
    if(enableBackgroundSync) {
      // trigger background job: ensure stock_date has entries from 2025-01-01 to today
      runStockBackgroundFill({ io, clientSession, stock, socketId: socket.id });
    }

    socket.on('connect', function(){
      io.to(socket.id).emit('dt', new Date().toGMTString());
    });

    socket.on('disconnect', function(){
      // console.log('user disconnected: ' + socket.id);
    });

    // ---------------- Auth (session over Socket.IO) ----------------

    // Return the logged-in user from the shared cookie session.
    socket.on('auth:me', async function(ack) {
      try{
        const session = getSocketSession(socket);
        if(!isLoggedInSession(session)){
          return replyAck(ack, { ok: false, error: 'Unauthorized' });
        }
        const id = session.userInfo.id;
        let latest = null;
        try{
          const raw = clientSession ? await clientSession.get('user_' + id) : null;
          if(raw) latest = typeof raw === 'string' ? JSON.parse(raw) : raw;
        }catch(e){ latest = null; }
        if(latest){
          session.userInfo = Object.assign({}, latest, { result: true });
        }
        const user = sanitizeUser(latest || session.userInfo);
        if(!user) return replyAck(ack, { ok: false, error: 'Unauthorized' });
        return replyAck(ack, { ok: true, user });
      }catch(err){
        console.error('WS auth:me error:', err && err.message ? err.message : err);
        return replyAck(ack, { ok: false, error: 'Internal server error' });
      }
    });

    // Validate credentials and store the user in the socket's session.
    socket.on('auth:login', async function(payload, ack) {
      if(typeof payload === 'function'){
        ack = payload;
        payload = {};
      }
      try{
        const { id, password } = readLoginFields(payload);
        if(id === undefined || id === null || String(id).trim() === '' || password === undefined || password === null || String(password) === ''){
          return replyAck(ack, { ok: false, error: 'id and password are required' });
        }
        let userInfo;
        try{
          userInfo = await db.login(String(id), String(password));
        }catch(e){
          userInfo = { result: false };
        }
        if(!userInfo || !userInfo.result){
          return replyAck(ack, { ok: false, error: 'Invalid credentials' });
        }
        const session = getSocketSession(socket);
        if(!session){
          return replyAck(ack, { ok: false, error: 'Session unavailable' });
        }
        session.login = true;
        session.userInfo = userInfo;
        const respond = () => replyAck(ack, { ok: true, user: sanitizeUser(userInfo) });
        if(typeof session.save === 'function'){
          session.save(function(err){
            if(err){
              console.error('WS session save error:', err && err.message ? err.message : err);
              return replyAck(ack, { ok: false, error: 'Internal server error' });
            }
            respond();
          });
        }else{
          respond();
        }
      }catch(err){
        console.error('WS auth:login error:', err && err.message ? err.message : err);
        return replyAck(ack, { ok: false, error: 'Internal server error' });
      }
    });

    // Clear the session's auth state and persist it so the session cookie can
    // no longer authenticate. The same session id stays usable so the client
    // can log in again on this WebSocket connection.
    socket.on('auth:logout', function(ack) {
      try{
        const session = getSocketSession(socket);
        if(!session){
          return replyAck(ack, { ok: true });
        }
        session.login = false;
        delete session.userInfo;
        if(typeof session.save === 'function'){
          session.save(function(err){
            if(err) console.error('WS session save error:', err && err.message ? err.message : err);
            replyAck(ack, { ok: true });
          });
        }else{
          replyAck(ack, { ok: true });
        }
      }catch(err){
        console.error('WS auth:logout error:', err && err.message ? err.message : err);
        replyAck(ack, { ok: true });
      }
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
        const result = await stockService.queryStocks(payload, { clientSession, stock });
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
        const result = await stockService.getStockHistory(code, start, end, { clientSession, stock });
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
        const result = await stockService.locateStock(payload, { clientSession, stock });
        io.to(socket.id).emit('res_locate_stock', result);
      }catch(err){
        console.error('req_locate_stock error', err && err.message);
        io.to(socket.id).emit('res_locate_stock', { error: err && err.message });
      }
    });

    // Watchlist handlers: per-user Redis hash watchlist:<userId> (user id comes from session)
    socket.on('req_watchlist_get', async function(/*payload*/) {
      try{
        if(socket.request && socket.request.session && socket.request.session.login){
          const map = await stockService.getWatchlist(socket.request.session.userInfo.id, { clientSession });
          io.to(socket.id).emit('res_watchlist_get', map || {});
        }
      }catch(err){
        console.error('req_watchlist_get error', err && err.message);
        io.to(socket.id).emit('res_watchlist_get', {});
      }
    });

    socket.on('req_watchlist_add', async function(payload) {
      try{
        if(socket.request && socket.request.session && socket.request.session.login){
          const userId = socket.request.session.userInfo.id;
          let map;
          if(payload && payload.code){
            const code = String(payload.code);
            const name = (payload.name || '').toString();
            map = await stockService.addWatchlist(userId, code, name, { clientSession });
          }else{
            map = await stockService.getWatchlist(userId, { clientSession });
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
        if(socket.request && socket.request.session && socket.request.session.login){
          const userId = socket.request.session.userInfo.id;
          let map;
          if(payload && payload.code){
            const code = String(payload.code);
            map = await stockService.removeWatchlist(userId, code, { clientSession });
          }else{
            map = await stockService.getWatchlist(userId, { clientSession });
          }
          io.to(socket.id).emit('res_watchlist_get', map || {});
        }
      }catch(err){
        console.error('req_watchlist_remove error', err && err.message);
        io.to(socket.id).emit('res_watchlist_get', {});
      }
    });
  });

  return io;
}

module.exports = {
  attachSocketIO,
  runStockBackgroundFill,
  ensureSocketSessionCookie
};
