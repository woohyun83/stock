'use strict';

const expressSession = require('express-session');
const _connectRedis = require('connect-redis');
const config = require('./config.js');

// Resolve the RedisStore constructor across connect-redis versions/exports.
function resolveRedisStore(){
  try {
    if(_connectRedis && typeof _connectRedis.RedisStore === 'function') {
      return _connectRedis.RedisStore;
    }
    if(typeof _connectRedis === 'function') {
      // older connect-redis: require('connect-redis')(session) -> store class
      try { return _connectRedis(expressSession); } catch (e) { return _connectRedis; }
    }
    if(_connectRedis && typeof _connectRedis.default === 'function') {
      try { return _connectRedis.default(expressSession); } catch (e) { return _connectRedis.default; }
    }
    if(_connectRedis && _connectRedis.default && typeof _connectRedis.default.RedisStore === 'function') {
      return _connectRedis.default.RedisStore;
    }
    return null;
  } catch (err) {
    console.error('Error initializing connect-redis store adapter:', err && err.message ? err.message : err);
    return null;
  }
}

function createRedisStore(clientSession, opts = {}){
  const RedisStore = resolveRedisStore();
  if(!RedisStore || !clientSession) {
    if(!RedisStore) console.error('RedisStore not available; sessions will use the default in-memory store for this process.');
    return null;
  }
  const storeOptions = {
    client: clientSession,
    prefix: opts.prefix || 'myapp:',
    ttl: opts.ttl || 1800
  };
  try {
    return new RedisStore(storeOptions);
  } catch (err) {
    try {
      return RedisStore(storeOptions);
    } catch (err2) {
      console.error('Failed to create RedisStore instance:', err && err.message ? err.message : err);
      return null;
    }
  }
}

// Build express-session middleware. Both the API+Socket.IO process and the
// Web UI process must use the same secret and the same backing store (Redis)
// so a session cookie created by one is recognized by the other.
function createSessionMiddleware(options = {}){
  const clientSession = options.clientSession;
  let store = options.store;
  if(store === undefined) {
    store = clientSession ? createRedisStore(clientSession, options.redisStoreOptions) : null;
  }

  const cookieDefaults = {
    httpOnly: true,
    secure: process.env.SESSION_COOKIE_SECURE === 'true',
    sameSite: process.env.SESSION_COOKIE_SAMESITE || 'lax'
  };
  if(process.env.SESSION_COOKIE_DOMAIN) {
    cookieDefaults.domain = process.env.SESSION_COOKIE_DOMAIN;
  }
  const cookie = Object.assign(cookieDefaults, options.cookie || {});

  return expressSession({
    secret: options.secret || config.getSessionSecret(),
    resave: false,
    saveUninitialized: false,
    store: store || undefined,
    cookie: cookie
  });
}

module.exports = {
  resolveRedisStore,
  createRedisStore,
  createSessionMiddleware
};
