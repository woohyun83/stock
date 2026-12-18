'use strict';

const { createClient } = require('redis');
const { createAdapter } = require('@socket.io/redis-adapter');

function attachErrorLogger(client, label){
  if(client && typeof client.on === 'function') {
    client.on('error', (err) => {
      console.error(`${label} error:`, err && err.message ? err.message : err);
    });
  }
}

// Connect the main Redis client used for sessions/data in one server process.
async function createSessionClient(redisUrl){
  const client = createClient({ url: redisUrl });
  attachErrorLogger(client, 'Redis session client');
  await client.connect();
  return client;
}

// Connect pub/sub clients for the Socket.IO Redis adapter (multi-process /
// multi-instance broadcasting). Returns null if Redis is unreachable.
async function setupRedisAdapter(io, redisUrl){
  let pubClient = null;
  let subClient = null;
  try {
    pubClient = createClient({ url: redisUrl });
    subClient = pubClient.duplicate();
    attachErrorLogger(pubClient, 'Redis adapter pub client');
    attachErrorLogger(subClient, 'Redis adapter sub client');
    await pubClient.connect();
    await subClient.connect();
    io.adapter(createAdapter(pubClient, subClient));
    return { pubClient, subClient };
  } catch (err) {
    console.error('Error setting up redis adapter for socket.io:', err && err.message ? err.message : err);
    try { if(pubClient && pubClient.isOpen) await pubClient.quit(); } catch (e) { /* ignore */ }
    try { if(subClient && subClient.isOpen) await subClient.quit(); } catch (e) { /* ignore */ }
    return null;
  }
}

// Seed the default admin account and config keys on a fresh Redis.
// Uses awaited commands so it works with both node-redis v4+ and test stubs.
async function seedDefaults(clientSession){
  if(!clientSession) return false;
  try {
    const exists = await clientSession.exists('websocket_ip');
    if(exists === 1) return false;

    await clientSession.set('websocket_ip', 'localhost');

    const user = {
      id: 'admin',
      password: 'admin',
      name: '관리자',
      profile: '관리자',
      email: '',
      admin_yn: 'Y'
    };
    await clientSession.sAdd('user', user.id);
    await clientSession.set('user_admin', JSON.stringify(user));
    return true;
  } catch (err) {
    console.error('seedDefaults error:', err && err.message ? err.message : err);
    return false;
  }
}

module.exports = {
  createSessionClient,
  setupRedisAdapter,
  seedDefaults
};
