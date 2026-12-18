'use strict';

// Minimal in-memory Redis stub implementing only the commands used by the app.
class FakeRedis {
  constructor() {
    this.strings = new Map();
    this.sets = new Map();
    this.hashes = new Map();
  }

  async ping() { return 'PONG'; }

  async get(key) {
    return this.strings.has(key) ? this.strings.get(key) : null;
  }
  async set(key, value) {
    this.strings.set(key, String(value));
    return 'OK';
  }
  async del(key) {
    let removed = 0;
    if (this.strings.delete(key)) removed++;
    if (this.sets.delete(key)) removed++;
    if (this.hashes.delete(key)) removed++;
    return removed;
  }
  async exists(key) {
    return (this.strings.has(key) || this.sets.has(key) || this.hashes.has(key)) ? 1 : 0;
  }

  async sAdd(key, member) {
    if (!this.sets.has(key)) this.sets.set(key, new Set());
    const set = this.sets.get(key);
    if (set.has(String(member))) return 0;
    set.add(String(member));
    return 1;
  }
  async sMembers(key) {
    const set = this.sets.get(key);
    return set ? Array.from(set) : [];
  }
  async sIsMember(key, member) {
    const set = this.sets.get(key);
    return !!(set && set.has(String(member)));
  }
  async sRem(key, member) {
    const set = this.sets.get(key);
    if (!set) return 0;
    return set.delete(String(member)) ? 1 : 0;
  }

  async hSet(key, field, value) {
    if (!this.hashes.has(key)) this.hashes.set(key, new Map());
    this.hashes.get(key).set(String(field), String(value));
    return 1;
  }
  async hGetAll(key) {
    const h = this.hashes.get(key);
    if (!h) return {};
    const out = {};
    for (const [k, v] of h.entries()) out[k] = v;
    return out;
  }
  async hDel(key, field) {
    const h = this.hashes.get(key);
    if (!h) return 0;
    return h.delete(String(field)) ? 1 : 0;
  }
}

function seedStockData(redis) {
  const dates = ['20250102', '20250103', '20250106', '20250107'];
  const volumes = {
    '005930': [100, 120, 150, 200],
    '000660': [100, 110, 90, 180],
    '035720': [100, 100, 120, 60],
    '247540': [50, 100, 50, 100]
  };
  const closes = {
    '005930': [70000, 71000, 72000, 73000],
    '000660': [120000, 121000, 122000, 123000],
    '035720': [50000, 51000, 52000, 53000],
    '247540': [80000, 81000, 82000, 83000]
  };
  const stocks = [
    { code: '005930', name: '삼성전자', market: 'KOSPI', industry: '반도체' },
    { code: '000660', name: 'SK하이닉스', market: 'KOSPI', industry: '반도체' },
    { code: '035720', name: '카카오', market: 'KOSDAQ', industry: '서비스' },
    { code: '247540', name: '에코프로비엠', market: 'KOSDAQ', industry: '2차전지' }
  ];
  return (async () => {
    for (let i = 0; i < dates.length; i++) {
      const d = dates[i];
      await redis.sAdd('stock_date', d);
      for (const s of stocks) {
        const payload = {
          code: s.code,
          name: s.name,
          market: s.market,
          industry: s.industry,
          tradeVolume: volumes[s.code][i],
          closePrice: closes[s.code][i]
        };
        await redis.sAdd('stock_list_' + d, JSON.stringify(payload));
      }
    }
    await redis.set('industry_map', JSON.stringify({
      '반도체': ['005930', '000660'],
      '서비스': ['035720'],
      '2차전지': ['247540']
    }));
    await redis.set('theme_map', JSON.stringify({
      'AI': ['005930', '000660', '035720']
    }));
    await redis.hSet('industry_info:005930', 'induty_code', '001');
    await redis.hSet('industry_info:005930', 'induty_name', '반도체');
    await redis.hSet('industry_info:000660', 'induty_code', '001');
    await redis.hSet('industry_info:000660', 'induty_name', '반도체');
    await redis.hSet('industry_info:035720', 'induty_code', '002');
    await redis.hSet('industry_info:035720', 'induty_name', '서비스');
    await redis.hSet('industry_info:247540', 'induty_code', '003');
    await redis.hSet('industry_info:247540', 'induty_name', '2차전지');
  })();
}

async function seedUsers(redis) {
  const admin = { id: 'admin', password: 'admin', name: '관리자', profile: '관리자', email: '', admin_yn: 'Y' };
  const user = { id: 'user1', password: 'pw1', name: '일반사용자', profile: '', email: 'u@example.com', admin_yn: 'N' };
  await redis.sAdd('user', admin.id);
  await redis.set('user_admin', JSON.stringify(admin));
  await redis.sAdd('user', user.id);
  await redis.set('user_user1', JSON.stringify(user));
  await redis.set('websocket_ip', '127.0.0.1');
  await redis.set('websocket_port', '3000');
  await redis.set('filter_url', 'http://localhost/filter');
  await redis.set('vr_version', '1.0.0');
}

module.exports = { FakeRedis, seedStockData, seedUsers };
