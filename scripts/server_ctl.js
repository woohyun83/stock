#!/usr/bin/env node
'use strict';

// Background start/stop/status controller for the API + Socket.IO server.
//
//   npm run api:start    -> node scripts/server_ctl.js start
//   npm run api:stop     -> node scripts/server_ctl.js stop
//   npm run api:status   -> node scripts/server_ctl.js status
//   npm run api:restart  -> node scripts/server_ctl.js restart
//
// Works on Windows (PowerShell) and POSIX: the server is spawned as a
// detached, hidden child process whose stdout/stderr go to
// logs/server_api.daemon.log, so the terminal returns immediately and can be
// closed. The PID is kept in logs/server_api.pid. (`npm run start:api` still
// runs the server in the foreground.)

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const LOGS_DIR = path.join(PROJECT_ROOT, 'logs');

const DEFAULT_CONFIG = {
  name: 'api',
  entry: path.join(PROJECT_ROOT, 'server_api.js'),
  pidFile: path.join(LOGS_DIR, 'server_api.pid'),
  logFile: path.join(LOGS_DIR, 'server_api.daemon.log'),
  cwd: PROJECT_ROOT,
  probeMs: 800,
  stopTimeoutMs: 5000
};

// Children spawned by this process (kept so stop() can also wait on the
// child handle directly, which reaps the zombie in in-process usage/tests).
const spawnedChildren = new Map();

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isZombie(pid) {
  // On Linux a terminated daemon that was reparented to a PID 1 which does
  // not reap children stays as a zombie; kill(pid, 0) still succeeds for it.
  if (process.platform !== 'linux') return false;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close === -1) return false;
    const state = stat.slice(close + 1).trim().charAt(0);
    return state === 'Z' || state === 'X';
  } catch (err) {
    return false;
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const child = spawnedChildren.get(pid);
  if (child && (child.exitCode !== null || child.signalCode !== null)) return false;
  try {
    process.kill(pid, 0);
    return !isZombie(pid);
  } catch (err) {
    // EPERM: the process exists but belongs to another user.
    return Boolean(err && err.code === 'EPERM');
  }
}

function readPidFile(pidFile) {
  try {
    const raw = fs.readFileSync(pidFile, 'utf8').trim();
    if (!raw) return null;
    const pid = Number.parseInt(raw, 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function writePidFile(pidFile, pid) {
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, `${pid}\n`, 'utf8');
}

function removePidFile(pidFile) {
  try {
    fs.unlinkSync(pidFile);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
}

function tailFile(file, maxChars = 2000) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text.length > maxChars ? text.slice(-maxChars) : text;
  } catch (err) {
    return '';
  }
}

function getStatus(config = DEFAULT_CONFIG) {
  const pid = readPidFile(config.pidFile);
  if (pid === null) {
    return { running: false, pid: null, stale: false, pidFile: config.pidFile, logFile: config.logFile };
  }
  const alive = isProcessAlive(pid);
  return { running: alive, pid, stale: !alive, pidFile: config.pidFile, logFile: config.logFile };
}

async function start(config = DEFAULT_CONFIG) {
  const status = getStatus(config);
  if (status.running) {
    return { started: false, alreadyRunning: true, running: true, pid: status.pid, logFile: config.logFile };
  }
  if (status.stale) removePidFile(config.pidFile);

  fs.mkdirSync(path.dirname(config.pidFile), { recursive: true });
  fs.mkdirSync(path.dirname(config.logFile), { recursive: true });

  const outFd = fs.openSync(config.logFile, 'a');
  const errFd = fs.openSync(config.logFile, 'a');
  let child;
  try {
    child = spawn(process.execPath, [config.entry], {
      cwd: config.cwd || PROJECT_ROOT,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', outFd, errFd],
      env: Object.assign({}, process.env, config.env || {})
    });
  } finally {
    try { fs.closeSync(outFd); } catch (e) { /* ignore */ }
    try { fs.closeSync(errFd); } catch (e) { /* ignore */ }
  }

  let exitInfo = null;
  const onExit = (code, signal) => { exitInfo = { code, signal }; };
  child.once('exit', onExit);
  child.once('error', (err) => { exitInfo = { error: err }; });

  const probeMs = config.probeMs !== undefined ? config.probeMs : 800;
  const deadline = Date.now() + probeMs;
  while (!exitInfo && Date.now() < deadline) {
    await delay(50);
  }

  if (exitInfo || child.exitCode !== null || child.signalCode !== null) {
    let reason;
    if (exitInfo && exitInfo.error) reason = `spawn error: ${exitInfo.error.message}`;
    else if (exitInfo && exitInfo.signal) reason = `exited from signal ${exitInfo.signal}`;
    else if (exitInfo && exitInfo.code !== undefined) reason = `exited with code ${exitInfo.code}`;
    else if (child.exitCode !== null) reason = `exited with code ${child.exitCode}`;
    else reason = `exited from signal ${child.signalCode}`;
    return {
      started: false,
      alreadyRunning: false,
      running: false,
      pid: child.pid || null,
      error: reason,
      logFile: config.logFile,
      logTail: tailFile(config.logFile)
    };
  }

  spawnedChildren.set(child.pid, child);
  child.once('exit', () => { spawnedChildren.delete(child.pid); });
  writePidFile(config.pidFile, child.pid);
  child.unref();

  return { started: true, alreadyRunning: false, running: true, pid: child.pid, logFile: config.logFile };
}

async function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await delay(100);
  }
  return !isProcessAlive(pid);
}

async function stop(config = DEFAULT_CONFIG) {
  const status = getStatus(config);
  if (!status.running) {
    if (status.pid !== null) removePidFile(config.pidFile); // stale PID file
    return {
      stopped: false,
      running: false,
      wasRunning: false,
      staleRemoved: status.pid !== null,
      pid: status.pid,
      pidFile: config.pidFile,
      logFile: config.logFile
    };
  }

  const pid = status.pid;
  let signaled = false;
  try {
    process.kill(pid, 'SIGTERM');
    signaled = true;
  } catch (err) {
    if (err && err.code === 'ESRCH') {
      removePidFile(config.pidFile);
      return { stopped: true, running: false, wasRunning: true, forced: false, pid, pidFile: config.pidFile, logFile: config.logFile };
    }
    if (process.platform !== 'win32') throw err;
  }

  let stopped = signaled ? await waitForExit(pid, config.stopTimeoutMs !== undefined ? config.stopTimeoutMs : 5000) : false;
  let forced = false;
  if (!stopped) {
    forced = true;
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      try { process.kill(pid, 'SIGKILL'); } catch (err) { if (!err || err.code !== 'ESRCH') throw err; }
    }
    stopped = await waitForExit(pid, 2000);
  }

  if (stopped) removePidFile(config.pidFile);
  return {
    stopped,
    running: !stopped,
    wasRunning: true,
    forced,
    pid,
    pidFile: config.pidFile,
    logFile: config.logFile
  };
}

async function restart(config = DEFAULT_CONFIG) {
  const stopped = await stop(config);
  const started = await start(config);
  return { stopped, started };
}

function formatStatusLine(config, status) {
  const name = config.name || 'server';
  if (status.running) return `[${name}] running (pid ${status.pid}) - daemon log: ${status.logFile}`;
  if (status.stale) return `[${name}] not running (stale pid file: ${status.pidFile})`;
  return `[${name}] not running`;
}

// Runs one CLI command and prints human-friendly lines. Returns the exit code.
async function runCli(argv, config = DEFAULT_CONFIG, out = console.log, err = console.error) {
  const command = argv && argv[0];
  const name = config.name || 'server';

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    out(`Usage: node scripts/server_ctl.js <start|stop|status|restart>  (${name})`);
    return command ? 0 : 1;
  }

  if (command === 'start') {
    const res = await start(config);
    if (res.started) {
      out(`[${name}] started (pid ${res.pid})`);
      out(`[${name}] stdout/stderr -> ${res.logFile}`);
      return 0;
    }
    if (res.alreadyRunning) {
      out(`[${name}] already running (pid ${res.pid})`);
      return 0;
    }
    err(`[${name}] failed to start: ${res.error}`);
    err(`[${name}] see ${res.logFile}`);
    if (res.logTail) err(res.logTail.trim());
    return 1;
  }

  if (command === 'stop') {
    const res = await stop(config);
    if (res.wasRunning && res.stopped) {
      out(`[${name}] stopped (pid ${res.pid})${res.forced ? ' [forced]' : ''}`);
      return 0;
    }
    if (res.wasRunning) {
      err(`[${name}] failed to stop (pid ${res.pid})`);
      return 1;
    }
    out(`[${name}] not running`);
    return 0;
  }

  if (command === 'status') {
    const status = getStatus(config);
    out(formatStatusLine(config, status));
    return 0;
  }

  if (command === 'restart') {
    const res = await restart(config);
    if (!res.stopped.wasRunning) out(`[${name}] was not running`);
    else if (res.stopped.stopped) out(`[${name}] stopped (pid ${res.stopped.pid})${res.stopped.forced ? ' [forced]' : ''}`);
    else {
      err(`[${name}] failed to stop (pid ${res.stopped.pid})`);
      return 1;
    }
    if (res.started.started) {
      out(`[${name}] started (pid ${res.started.pid})`);
      out(`[${name}] stdout/stderr -> ${res.started.logFile}`);
      return 0;
    }
    if (res.started.alreadyRunning) {
      out(`[${name}] already running (pid ${res.started.pid})`);
      return 0;
    }
    err(`[${name}] failed to start: ${res.started.error}`);
    err(`[${name}] see ${res.started.logFile}`);
    if (res.started.logTail) err(res.started.logTail.trim());
    return 1;
  }

  err(`Unknown command: ${command}`);
  err('Usage: node scripts/server_ctl.js <start|stop|status|restart>');
  return 1;
}

if (require.main === module) {
  runCli(process.argv.slice(2), DEFAULT_CONFIG).then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    console.error('[api] server_ctl error:', err && err.stack ? err.stack : err);
    process.exitCode = 1;
  });
}

module.exports = {
  DEFAULT_CONFIG,
  getStatus,
  start,
  stop,
  restart,
  runCli,
  formatStatusLine,
  readPidFile,
  writePidFile,
  removePidFile,
  isProcessAlive
};
