'use strict';

// Shared stock data access layer used by both the Socket.IO handlers and the
// JSON REST API (/api/...). All Redis access goes through the supplied
// `clientSession` (or global.clientSession) so the module can be unit tested
// with an in-memory Redis stub.

const defaultStockLib = require('./stock.js');

class ServiceError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ServiceError';
    this.status = status;
    this.expose = true;
  }
}

function resolveRedis(deps) {
  const redis = (deps && deps.clientSession) || global.clientSession;
  if (!redis) throw new ServiceError(500, 'redis client is not available');
  return redis;
}

function resolveStockLib(deps) {
  return (deps && deps.stock) || defaultStockLib;
}

function isValidDateStr(d) {
  if (!/^\d{8}$/.test(String(d))) return false;
  const y = parseInt(String(d).slice(0, 4), 10);
  const m = parseInt(String(d).slice(4, 6), 10);
  const day = parseInt(String(d).slice(6, 8), 10);
  if (m < 1 || m > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, day));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === day;
}

function fmtDateSub(dstr, subDays) {
  const y = parseInt(String(dstr).slice(0, 4), 10);
  const m = parseInt(String(dstr).slice(4, 6), 10) - 1;
  const dd = parseInt(String(dstr).slice(6, 8), 10);
  const dt = new Date(y, m, dd);
  dt.setDate(dt.getDate() - subDays);
  const yy = dt.getFullYear();
  const mm2 = String(dt.getMonth() + 1).padStart(2, '0');
  const dd2 = String(dt.getDate()).padStart(2, '0');
  return `${yy}${mm2}${dd2}`;
}

// Day-to-day trade volume % change for the last up to 5 trading days in `hist`.
// `hist` must be ordered ascending by date. Values are rounded to integers.
function computePctIncreases5(hist) {
  const pctList = [];
  for (let i = 1; i < (hist || []).length; i++) {
    const prev = Number(hist[i - 1].tradeVolume || 0);
    const cur = Number(hist[i].tradeVolume || 0);
    if (prev > 0) pctList.push(((cur - prev) / prev) * 100);
  }
  const lastFive = pctList.slice(Math.max(0, pctList.length - 5));
  return lastFive.length ? lastFive.map(v => Math.round(v)) : null;
}

async function getStockDates(deps) {
  const stockLib = resolveStockLib(deps);
  const dates = await stockLib.get_stock_date();
  return Array.isArray(dates) ? dates.slice().sort() : [];
}

async function getLatestDate(deps) {
  const dates = await getStockDates(deps);
  return dates.length ? dates[dates.length - 1] : null;
}

function toNumber(val) {
  const n = parseInt(String(val === undefined || val === null ? '' : val).replace(/,/g, ''), 10);
  return isNaN(n) ? 0 : n;
}

async function loadPrevSixDates(date, stockLib) {
  try {
    const allDates = await stockLib.get_stock_date();
    const prevDates = (allDates || [])
      .filter(d => typeof d === 'string' && d < String(date))
      .sort();
    if (prevDates.length === 0) return [];
    return prevDates.slice(Math.max(0, prevDates.length - 6));
  } catch (e) {
    return [];
  }
}

// Apply market/name/members filters and sorting to a date's enriched stock list.
// The returned list may carry temporary fields (_pctIncreases5, _5dSum, _pct,
// _sortVal) that the caller is expected to clean up.
async function loadFilteredSortedList(opts, stockLib) {
  const { date, market, name, members, sortKey, sortDir, sortBy5dSum } = opts;

  let list = await stockLib.get_stock_list_with_prev(String(date));
  if (!Array.isArray(list)) list = [];

  if (market && String(market).trim() !== '' && String(market) !== 'all') {
    const mval = String(market).trim();
    list = list.filter(s => (s.market || '').toString() === mval);
  }
  if (name && String(name).trim() !== '') {
    const q = String(name).trim().toLowerCase();
    list = list.filter(s => (s.name || '').toString().toLowerCase().indexOf(q) !== -1);
  }
  if (members) {
    let codes = members;
    if (typeof codes === 'string') codes = codes.split(',').map(x => x.trim());
    if (Array.isArray(codes) && codes.length > 0) {
      const codeSet = new Set(codes.map(c => String(c)));
      list = list.filter(s => codeSet.has(String(s.code)));
    }
  }

  const prevSixDates = await loadPrevSixDates(date, stockLib);
  const pctStart = prevSixDates.length ? prevSixDates[0] : null;
  const pctEnd = prevSixDates.length ? prevSixDates[prevSixDates.length - 1] : null;

  async function historyFor(code) {
    if (pctStart && pctEnd) {
      return await stockLib.get_stock_history(code, pctStart, pctEnd);
    }
    const start = fmtDateSub(String(date), 6);
    const end = fmtDateSub(String(date), 1);
    return await stockLib.get_stock_history(code, start, end);
  }

  if (sortBy5dSum) {
    await Promise.all(list.map(async s => {
      try {
        const hist = await historyFor(s.code);
        const arr = computePctIncreases5(hist);
        s._pctIncreases5 = arr;
        s._5dSum = arr ? arr.reduce((acc, v) => acc + (typeof v === 'number' && !isNaN(v) ? v : 0), 0) : Number.NEGATIVE_INFINITY;
      } catch (e) {
        s._pctIncreases5 = null;
        s._5dSum = Number.NEGATIVE_INFINITY;
      }
    }));
    const dir = (String(sortDir || 'desc').toLowerCase() === 'asc') ? 1 : -1;
    list.sort((a, b) => {
      const A = a._5dSum === undefined ? Number.NEGATIVE_INFINITY : a._5dSum;
      const B = b._5dSum === undefined ? Number.NEGATIVE_INFINITY : b._5dSum;
      if (A === B) return 0;
      return A < B ? -1 * dir : 1 * dir;
    });
  } else if (sortKey) {
    const dir = (String(sortDir || 'desc').toLowerCase() === 'asc') ? 1 : -1;
    const normalize = (val) => {
      if (val === null || val === undefined || val === '-') return null;
      if (typeof val === 'string') {
        const cleaned = val.replace(/%/g, '').replace(/,/g, '');
        const n = Number(cleaned);
        if (!isNaN(n)) return n;
        return val.toString();
      }
      return val;
    };
    list = list.map(s => Object.assign({}, s, { _sortVal: normalize(s[sortKey]) }));
    list.sort((a, b) => {
      const A = a._sortVal;
      const B = b._sortVal;
      const aIsNull = (A === null || A === undefined);
      const bIsNull = (B === null || B === undefined);
      if (aIsNull && bIsNull) return 0;
      if (aIsNull) return 1;
      if (bIsNull) return -1;
      if (typeof A === 'number' && typeof B === 'number') return (A - B) * dir;
      return String(A).localeCompare(String(B)) * dir;
    });
    list.forEach(s => { delete s._sortVal; });
  } else {
    list = list.map(s => Object.assign({}, s, {
      _pct: (s.pctChange === null || s.pctChange === undefined) ? Number.NEGATIVE_INFINITY : Number(s.pctChange)
    }));
    list.sort((a, b) => b._pct - a._pct);
  }

  return { list, prevSixDates, pctStart, pctEnd, historyFor };
}

function aggregateIndustryFromMap(mapObj, stockByCode) {
  const out = [];
  for (const indName of Object.keys(mapObj)) {
    const codes = Array.isArray(mapObj[indName]) ? mapObj[indName] : [];
    let tradeVolumeSum = 0;
    let prevTradeVolumeSum = 0;
    for (const c of codes) {
      const s = stockByCode[String(c)];
      if (s) {
        tradeVolumeSum += toNumber(s.tradeVolume);
        prevTradeVolumeSum += toNumber(s.prevTradeVolume);
      }
    }
    let pct = null;
    if (prevTradeVolumeSum > 0) {
      pct = ((tradeVolumeSum - prevTradeVolumeSum) / prevTradeVolumeSum) * 100;
      pct = Math.round(pct * 100) / 100;
    }
    out.push({ induty_code: '', induty_name: indName, prevTradeVolume: prevTradeVolumeSum, tradeVolume: tradeVolumeSum, pctChange: pct, members: codes });
  }
  return out;
}

// Build industryList / themeList aggregation for the requested date and list.
async function buildIndustryTheme(date, list, redis, stockLib) {
  let industryArray = [];
  let themeArray = [];
  try {
    let industryMapJson = null;
    try { industryMapJson = await redis.get('industry_map'); } catch (e) { industryMapJson = null; }

    if (industryMapJson) {
      let industryMapObj = {};
      try { industryMapObj = JSON.parse(industryMapJson); } catch (e) { industryMapObj = {}; }
      const stockByCode = {};
      for (const s of list) { stockByCode[String(s.code)] = s; }
      industryArray = aggregateIndustryFromMap(industryMapObj, stockByCode);

      try {
        let themeMapJson = null;
        try { themeMapJson = await redis.get('theme_map'); } catch (e) { themeMapJson = null; }
        if (themeMapJson) {
          let themeMapObj = {};
          try { themeMapObj = JSON.parse(themeMapJson); } catch (e) { themeMapObj = {}; }
          themeArray = aggregateIndustryFromMap(themeMapObj, stockByCode);
        }
      } catch (e) { /* ignore theme map errors */ }
    } else {
      // fallback: build current industry map from stock list and industry_info hashes
      const tmp = {};
      for (const s of list) {
        const tv = toNumber(s.tradeVolume);
        let induty_code = '';
        let induty_name = s.industry || '';
        try {
          const info = await redis.hGetAll('industry_info:' + s.code);
          if (info) {
            if (info.induty_code) induty_code = info.induty_code;
            if (info.induty_name) induty_name = info.induty_name;
          }
        } catch (e) { /* ignore */ }
        const key = induty_code || induty_name || '__UNKNOWN__';
        if (!tmp[key]) tmp[key] = { induty_code: induty_code || '', induty_name: induty_name || '', tradeVolume: 0, prevTradeVolume: 0 };
        tmp[key].tradeVolume += tv;
      }

      let prevDate = null;
      try {
        const allDates = await stockLib.get_stock_date();
        const sorted = (allDates || []).filter(d => typeof d === 'string').sort();
        for (let i = sorted.length - 1; i >= 0; i--) {
          if (sorted[i] < String(date)) { prevDate = sorted[i]; break; }
        }
      } catch (e) { prevDate = null; }

      if (prevDate) {
        const prevStocks = await stockLib.get_stock_list_by_date(prevDate);
        for (const p of prevStocks) {
          const tv = toNumber(p.tradeVolume);
          let induty_code = '';
          let induty_name = p.industry || '';
          try {
            const info = await redis.hGetAll('industry_info:' + p.code);
            if (info) {
              if (info.induty_code) induty_code = info.induty_code;
              if (info.induty_name) induty_name = info.induty_name;
            }
          } catch (e) { /* ignore */ }
          const key = induty_code || induty_name || '__UNKNOWN__';
          if (!tmp[key]) tmp[key] = { induty_code: induty_code || '', induty_name: induty_name || '', tradeVolume: 0, prevTradeVolume: 0 };
          tmp[key].prevTradeVolume += tv;
        }
      }

      industryArray = Object.keys(tmp).map(k => {
        const it = tmp[k];
        let pct = null;
        if (it.prevTradeVolume > 0) {
          pct = ((it.tradeVolume - it.prevTradeVolume) / it.prevTradeVolume) * 100;
          pct = Math.round(pct * 100) / 100;
        }
        return { induty_code: it.induty_code, induty_name: it.induty_name, prevTradeVolume: it.prevTradeVolume, tradeVolume: it.tradeVolume, pctChange: pct };
      });
    }

    const sortAgg = (arr) => arr.sort((a, b) => {
      const aPct = a.pctChange === null || a.pctChange === undefined ? Number.NEGATIVE_INFINITY : a.pctChange;
      const bPct = b.pctChange === null || b.pctChange === undefined ? Number.NEGATIVE_INFINITY : b.pctChange;
      if (aPct !== bPct) return bPct - aPct;
      return (b.tradeVolume || 0) - (a.tradeVolume || 0);
    });
    sortAgg(industryArray);
    sortAgg(themeArray);
  } catch (e) {
    console.error('industry aggregation error', e && e.message);
  }
  return { industryList: industryArray, themeList: themeArray };
}

async function queryStocks(payload, deps) {
  const redis = resolveRedis(deps);
  const stockLib = resolveStockLib(deps);

  let date = null;
  let topN = null;
  let page = 1;
  let pageSize = 10;
  let opts = {};

  if (typeof payload === 'string') {
    date = payload;
    topN = '50';
  } else if (payload && typeof payload === 'object') {
    opts = payload;
    date = payload.date;
    if (payload.topN !== undefined && payload.topN !== null && payload.topN !== '') topN = payload.topN;
    if (payload.page !== undefined && payload.page !== null && payload.page !== '') page = parseInt(payload.page, 10) || 1;
    if (payload.pageSize !== undefined && payload.pageSize !== null && payload.pageSize !== '') pageSize = parseInt(payload.pageSize, 10) || 10;
  }

  if (date === undefined || date === null || String(date).trim() === '') {
    date = await getLatestDate(deps);
    if (!date) {
      return {
        date: null, stocks: [], page: 1, pageSize, totalPages: 1, totalItems: 0,
        sortedBy: null, sortedDir: null, industryList: [], themeList: []
      };
    }
  } else {
    date = String(date);
    if (!isValidDateStr(date)) throw new ServiceError(400, 'invalid date');
  }

  // topN (if provided and not 'all') overrides pageSize, preserving web client behavior
  if (topN !== undefined && topN !== null && String(topN) !== 'all') {
    const maybe = parseInt(String(topN), 10);
    if (!isNaN(maybe) && maybe > 0) pageSize = maybe;
  }
  if (!Number.isFinite(pageSize) || pageSize < 1) pageSize = 10;
  if (pageSize > 500) pageSize = 500;
  if (!Number.isFinite(page) || page < 1) page = 1;

  const sortBy5d = !!(opts && opts.sortBy5dSum);
  const sortKey = opts && opts.sortKey ? String(opts.sortKey) : null;
  const sortDir = opts && opts.sortDir ? String(opts.sortDir) : null;

  const { list: sortedList, pctStart, pctEnd, historyFor } = await loadFilteredSortedList({
    date,
    market: opts && opts.market,
    name: opts && opts.name,
    members: opts && opts.members,
    sortKey,
    sortDir,
    sortBy5dSum: sortBy5d
  }, stockLib);

  const totalItems = sortedList.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  if (page > totalPages) page = totalPages;
  const startIndex = (page - 1) * pageSize;
  const paged = sortedList.slice(startIndex, startIndex + pageSize);

  const enhanced = await Promise.all(paged.map(async s => {
    try {
      if (s._pctIncreases5 !== undefined) {
        s.pctIncreases5 = s._pctIncreases5;
      } else {
        let hist = [];
        try {
          if (pctStart && pctEnd) {
            hist = await stockLib.get_stock_history(s.code, pctStart, pctEnd);
          } else {
            hist = await historyFor(s.code);
          }
        } catch (e) { hist = []; }
        s.pctIncreases5 = computePctIncreases5(hist);
      }
    } catch (e) {
      s.pctIncreases5 = null;
    }
    try {
      const info = await redis.hGetAll('industry_info:' + s.code);
      if (info && info.induty_name) s.industry = info.induty_name;
    } catch (e) { /* ignore */ }
    delete s._pct;
    delete s._tv;
    if (s._5dSum !== undefined) {
      s.avg5d = s._5dSum;
      delete s._5dSum;
    }
    if (s._pctIncreases5 !== undefined) {
      if (!s.pctIncreases5 && s._pctIncreases5) s.pctIncreases5 = s._pctIncreases5;
      delete s._pctIncreases5;
    }
    return s;
  }));

  const { industryList, themeList } = await buildIndustryTheme(date, sortedList, redis, stockLib);

  return {
    date: String(date),
    stocks: enhanced,
    page,
    pageSize,
    totalPages,
    totalItems,
    sortedBy: sortBy5d ? 'avg5d' : (sortKey || null),
    sortedDir: sortDir || null,
    industryList,
    themeList
  };
}

async function locateStock(payload, deps) {
  resolveRedis(deps);
  const stockLib = resolveStockLib(deps);

  const date = payload && payload.date ? String(payload.date) : null;
  const codeToFind = payload && payload.code ? String(payload.code) : null;
  const pageSize = payload && payload.pageSize ? (parseInt(payload.pageSize, 10) || 10) : 10;
  if (!date || !isValidDateStr(date) || !codeToFind) {
    throw new ServiceError(400, 'invalid parameters');
  }

  const { list } = await loadFilteredSortedList({
    date,
    market: payload && payload.market,
    name: payload && payload.name,
    members: payload && payload.members,
    sortKey: payload && payload.sortKey ? String(payload.sortKey) : null,
    sortDir: payload && payload.sortDir ? String(payload.sortDir) : null,
    sortBy5dSum: !!(payload && payload.sortBy5dSum)
  }, stockLib);

  const idx = list.findIndex(s => String(s.code) === String(codeToFind));
  if (idx === -1) return { found: false };
  const page = Math.max(1, Math.floor(idx / pageSize) + 1);
  return { found: true, index: idx, page, pageSize, totalItems: list.length };
}

async function getStockHistory(code, start, end, deps) {
  const stockLib = resolveStockLib(deps);
  if (!code || typeof code !== 'string' || !/^[0-9A-Za-z.]{1,12}$/.test(code)) {
    throw new ServiceError(400, 'invalid code');
  }
  const startDate = start !== undefined && start !== null && String(start).trim() !== '' ? String(start) : null;
  const endDate = end !== undefined && end !== null && String(end).trim() !== '' ? String(end) : null;
  if (startDate && !isValidDateStr(startDate)) throw new ServiceError(400, 'invalid start date');
  if (endDate && !isValidDateStr(endDate)) throw new ServiceError(400, 'invalid end date');
  const history = await stockLib.get_stock_history(code, startDate, endDate);
  return { code, history: Array.isArray(history) ? history : [] };
}

async function getStockByCode(date, code, deps) {
  resolveRedis(deps);
  const stockLib = resolveStockLib(deps);
  const codeStr = code !== undefined && code !== null ? String(code).trim() : '';
  if (!/^[0-9A-Za-z.]{1,12}$/.test(codeStr)) throw new ServiceError(400, 'invalid code');

  let dateStr = date !== undefined && date !== null && String(date).trim() !== '' ? String(date).trim() : null;
  if (dateStr) {
    if (!isValidDateStr(dateStr)) throw new ServiceError(400, 'invalid date');
  } else {
    dateStr = await getLatestDate(deps);
    if (!dateStr) throw new ServiceError(404, 'no stock data available');
  }

  const list = await stockLib.get_stock_list_with_prev(dateStr);
  const found = (list || []).find(s => String(s.code) === codeStr);
  if (!found) throw new ServiceError(404, 'stock not found for date');
  return { date: dateStr, stock: found };
}

async function getIndustryThemeList(date, deps) {
  const redis = resolveRedis(deps);
  const stockLib = resolveStockLib(deps);
  let dateStr = date !== undefined && date !== null && String(date).trim() !== '' ? String(date).trim() : null;
  if (dateStr) {
    if (!isValidDateStr(dateStr)) throw new ServiceError(400, 'invalid date');
  } else {
    dateStr = await getLatestDate(deps);
    if (!dateStr) return { date: null, industries: [], themes: [] };
  }
  const list = await stockLib.get_stock_list_with_prev(dateStr);
  const { industryList, themeList } = await buildIndustryTheme(dateStr, Array.isArray(list) ? list : [], redis, stockLib);
  return { date: dateStr, industries: industryList, themes: themeList };
}

// ---------------- Watchlist (per user, Redis hash watchlist:<userId>) ----------------

function watchlistToArray(map) {
  const out = [];
  for (const code of Object.keys(map || {})) {
    out.push({ code, name: (map[code] === undefined || map[code] === null) ? '' : String(map[code]) });
  }
  out.sort((a, b) => a.code.localeCompare(b.code));
  return out;
}

async function getWatchlist(userId, deps) {
  const redis = resolveRedis(deps);
  if (!userId) throw new ServiceError(401, 'unauthorized');
  const map = await redis.hGetAll(`watchlist:${userId}`);
  return map || {};
}

async function addWatchlist(userId, code, name, deps) {
  const redis = resolveRedis(deps);
  if (!userId) throw new ServiceError(401, 'unauthorized');
  if (!code) throw new ServiceError(400, 'invalid code');
  const key = `watchlist:${userId}`;
  await redis.hSet(key, String(code), (name === undefined || name === null) ? '' : String(name));
  const map = await redis.hGetAll(key);
  return map || {};
}

async function removeWatchlist(userId, code, deps) {
  const redis = resolveRedis(deps);
  if (!userId) throw new ServiceError(401, 'unauthorized');
  if (!code) throw new ServiceError(400, 'invalid code');
  const key = `watchlist:${userId}`;
  await redis.hDel(key, String(code));
  const map = await redis.hGetAll(key);
  return map || {};
}

module.exports = {
  ServiceError,
  isValidDateStr,
  computePctIncreases5,
  getStockDates,
  getLatestDate,
  queryStocks,
  locateStock,
  getStockHistory,
  getStockByCode,
  getIndustryThemeList,
  buildIndustryTheme,
  watchlistToArray,
  getWatchlist,
  addWatchlist,
  removeWatchlist
};
