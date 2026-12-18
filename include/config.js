'use strict';

const websocket_ip = "127.0.0.1";
const websocket_port = "3000";

const password = "1234";

function check_password(mb_password){
  var result = false;
  if(mb_password == password){
    result = true;
  }
  return result;
}

function get_websocket_host(){
  var websocket_host = websocket_ip;

  if(websocket_port){
    websocket_host += ":" + websocket_port;
  }
  return websocket_host;
}

function get_websocket_port(){
  var port = websocket_port;
  if(port == ""){
    port = "3000";
  }
  return port;
}

// ---------------------------------------------------------------------------
// Split-server configuration (API + Socket.IO process / Web UI process)
// ---------------------------------------------------------------------------

function normalizeUrl(url){
  if(url === undefined || url === null) return '';
  return String(url).trim().replace(/\/+$/, '');
}

function parsePort(value, fallback){
  if(value === undefined || value === null || String(value).trim() === '') return fallback;
  const n = parseInt(String(value), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function getRedisUrl(){
  if(process.env.REDIS_URL && String(process.env.REDIS_URL).trim()) {
    return String(process.env.REDIS_URL).trim();
  }
  const host = (process.env.REDIS_HOST && String(process.env.REDIS_HOST).trim()) || '127.0.0.1';
  const port = parsePort(process.env.REDIS_PORT, 6379);
  return `redis://${host}:${port}`;
}

function getRedisHost(){
  if(process.env.REDIS_URL) {
    try {
      return new URL(process.env.REDIS_URL).hostname || '127.0.0.1';
    } catch (e) { /* ignore malformed URL and fall back */ }
  }
  return (process.env.REDIS_HOST && String(process.env.REDIS_HOST).trim()) || '127.0.0.1';
}

function getRedisPort(){
  if(process.env.REDIS_URL) {
    try {
      const u = new URL(process.env.REDIS_URL);
      return parsePort(u.port, 6379);
    } catch (e) { /* ignore malformed URL and fall back */ }
  }
  return parsePort(process.env.REDIS_PORT, 6379);
}

function getApiHost(){
  return (process.env.API_HOST && String(process.env.API_HOST).trim()) || '0.0.0.0';
}

// API/Socket.IO server port. API_PORT wins; PORT is accepted as a fallback for
// platforms that only provide a single PORT variable. Default: 3001.
function getApiPort(){
  return parsePort(process.env.API_PORT !== undefined && process.env.API_PORT !== '' ? process.env.API_PORT : process.env.PORT, 3001);
}

function getWebHost(){
  return (process.env.WEB_HOST && String(process.env.WEB_HOST).trim()) || '0.0.0.0';
}

// Web UI server port. Default: 3000.
function getWebPort(){
  return parsePort(process.env.WEB_PORT, 3000);
}

function getSessionSecret(){
  return process.env.SESSION_SECRET || 'my key';
}

// Explicit Socket.IO URL (e.g. http://192.168.0.10:3001). Empty means
// "derive from the request host + API_PORT" for the split web server, or
// "same origin" in combined legacy mode.
function getSocketUrl(){
  return normalizeUrl(process.env.SOCKET_URL);
}

// Explicit API base URL (e.g. http://192.168.0.10:3001). Empty falls back to
// SOCKET_URL / derived URL.
function getApiUrl(){
  return normalizeUrl(process.env.API_URL);
}

function getCorsOptions(){
  const raw = String(process.env.CORS_ORIGIN || '').trim();
  if(!raw || raw === '*') {
    // Reflect the request origin and allow cookies/credentials.
    return { origin: true, credentials: true };
  }
  const allowed = raw.split(',').map(s => s.trim()).filter(Boolean);
  return {
    origin: function(origin, callback){
      // Allow non-browser clients (curl/mobile) that send no Origin header.
      if(!origin) return callback(null, true);
      if(allowed.indexOf('*') !== -1 || allowed.indexOf(origin) !== -1) return callback(null, true);
      return callback(null, false);
    },
    credentials: true
  };
}

function detectRequestProtocol(req){
  if(!req) return 'http';
  const forwarded = req.headers && req.headers['x-forwarded-proto'];
  if(forwarded) return String(forwarded).split(',')[0].trim() || 'http';
  if(req.protocol) return req.protocol;
  return (req.socket && req.socket.encrypted) ? 'https' : 'http';
}

function detectRequestHostname(req){
  if(!req) return 'localhost';
  if(req.hostname) return req.hostname;
  const host = (req.headers && req.headers.host) || 'localhost';
  return String(host).replace(/:\d+$/, '');
}

// Resolve the Socket.IO base URL that the browser should connect to.
// Precedence: explicit option/env SOCKET_URL -> API_URL -> request host + API_PORT.
// In combined legacy mode, returns the explicit env value or '' (same origin).
function resolveSocketUrl(req, opts = {}){
  const explicitSocket = normalizeUrl(opts.socketUrl !== undefined ? opts.socketUrl : getSocketUrl());
  if(explicitSocket) return explicitSocket;
  const explicitApi = normalizeUrl(opts.apiUrl !== undefined ? opts.apiUrl : getApiUrl());
  if(explicitApi) return explicitApi;
  if(opts.combined) return '';
  const proto = detectRequestProtocol(req);
  const hostname = detectRequestHostname(req);
  const port = parsePort(opts.apiPort, getApiPort());
  return `${proto}://${hostname}:${port}`;
}

function resolveApiUrl(req, opts = {}){
  const explicitApi = normalizeUrl(opts.apiUrl !== undefined ? opts.apiUrl : getApiUrl());
  if(explicitApi) return explicitApi;
  if(opts.combined) return normalizeUrl(opts.socketUrl !== undefined ? opts.socketUrl : getSocketUrl());
  return resolveSocketUrl(req, opts);
}

module.exports = {
  get_websocket_host : get_websocket_host,
  check_password : check_password,
  get_websocket_port : get_websocket_port,

  getRedisUrl : getRedisUrl,
  getRedisHost : getRedisHost,
  getRedisPort : getRedisPort,
  getApiHost : getApiHost,
  getApiPort : getApiPort,
  getWebHost : getWebHost,
  getWebPort : getWebPort,
  getSessionSecret : getSessionSecret,
  getSocketUrl : getSocketUrl,
  getApiUrl : getApiUrl,
  getCorsOptions : getCorsOptions,
  resolveSocketUrl : resolveSocketUrl,
  resolveApiUrl : resolveApiUrl,
  normalizeUrl : normalizeUrl
};
