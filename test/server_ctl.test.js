'use strict';

// scripts/server_ctl.js lifecycle tests: start -> status -> stop against a
// dummy Node target (no Redis needed), plus stale PID cleanup and failed
// startup reporting.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ctl = require('../scripts/server_ctl.js');

const SCRIPT_PATH = path.resolve(__dirname, '..', 'scripts', 'server_ctl.js');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeConfig(tmp, body, overrides = {}) {
  const entry = path.join(tmp, 'dummy_server.js');
  fs.writeFileSync(entry, body, 'utf8');
  return Object.assign({
    name: 'testapi',
    entry,
    pidFile: path.join(tmp, 'logs', 'server_api.pid'),
    logFile: path.join(tmp, 'logs', 'server_api.daemon.log'),
    cwd: tmp,
    probeMs: 300,
    stopTimeoutMs: 3000
  }, overrides);
}

const STAY_ALIVE_SCRIPT = `
console.log('dummy started pid=' + process.pid);
process.on('SIGTERM', () => { console.log('dummy stopping'); process.exit(0); });
setInterval(() => {}, 1000);
`;

function getDeadPid() {
  const probe = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  return probe.pid;
}

test('server_ctl: start, status, idempotent start, stop lifecycle', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-ctl-'));
  const config = makeConfig(tmp, STAY_ALIVE_SCRIPT);
  try {
    // not running yet
    let out = [];
    let err = [];
    let code = await ctl.runCli(['status'], config, (m) => out.push(m), (m) => err.push(m));
    assert.equal(code, 0);
    assert.match(out[0], /\[testapi\] not running/);
    assert.equal(ctl.getStatus(config).running, false);

    // start
    out = [];
    err = [];
    code = await ctl.runCli(['start'], config, (m) => out.push(m), (m) => err.push(m));
    assert.equal(code, 0, err.join('\n'));
    assert.match(out[0], /\[testapi\] started \(pid \d+\)/);
    assert.match(out[1], /server_api\.daemon\.log/);

    const pid = ctl.readPidFile(config.pidFile);
    assert.ok(Number.isInteger(pid) && pid > 0);
    assert.equal(ctl.isProcessAlive(pid), true);
    assert.equal(ctl.getStatus(config).running, true);
    assert.equal(ctl.getStatus(config).pid, pid);

    await delay(150);
    const daemonLog = fs.readFileSync(config.logFile, 'utf8');
    assert.match(daemonLog, /dummy started pid=\d+/);

    // status reports the running PID
    out = [];
    code = await ctl.runCli(['status'], config, (m) => out.push(m), () => {});
    assert.equal(code, 0);
    assert.match(out[0], new RegExp(`\\[testapi\\] running \\(pid ${pid}\\)`));

    // start again is idempotent: same PID, no second process
    out = [];
    code = await ctl.runCli(['start'], config, (m) => out.push(m), () => {});
    assert.equal(code, 0);
    assert.match(out[0], new RegExp(`\\[testapi\\] already running \\(pid ${pid}\\)`));
    assert.equal(ctl.readPidFile(config.pidFile), pid);

    // stop
    out = [];
    code = await ctl.runCli(['stop'], config, (m) => out.push(m), () => {});
    assert.equal(code, 0);
    assert.match(out[0], new RegExp(`\\[testapi\\] stopped \\(pid ${pid}\\)`));
    assert.equal(fs.existsSync(config.pidFile), false, 'PID file must be removed after stop');
    assert.equal(ctl.isProcessAlive(pid), false, 'process must no longer be alive');
    assert.equal(ctl.getStatus(config).running, false);

    // stopping again reports not running
    out = [];
    code = await ctl.runCli(['stop'], config, (m) => out.push(m), () => {});
    assert.equal(code, 0);
    assert.match(out[0], /\[testapi\] not running/);

    await delay(100);
    assert.match(fs.readFileSync(config.logFile, 'utf8'), /dummy stopping/);
  } finally {
    await ctl.stop(config).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server_ctl: stale PID file is reported and cleaned up on start', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-ctl-stale-'));
  const config = makeConfig(tmp, STAY_ALIVE_SCRIPT);
  try {
    const deadPid = getDeadPid();
    assert.equal(ctl.isProcessAlive(deadPid), false);
    ctl.writePidFile(config.pidFile, deadPid);

    const status = ctl.getStatus(config);
    assert.equal(status.running, false);
    assert.equal(status.stale, true);

    const out = [];
    const code = await ctl.runCli(['status'], config, (m) => out.push(m), () => {});
    assert.equal(code, 0);
    assert.match(out[0], /not running \(stale pid file/);

    const started = await ctl.start(config);
    assert.equal(started.started, true);
    assert.notEqual(started.pid, deadPid);
    assert.equal(ctl.readPidFile(config.pidFile), started.pid);
    assert.equal(ctl.isProcessAlive(started.pid), true);
  } finally {
    await ctl.stop(config).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server_ctl: start fails with the daemon log tail when the target exits immediately', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-ctl-fail-'));
  const config = makeConfig(tmp, "console.error('boom-fail-marker'); process.exit(3);\n");
  try {
    const out = [];
    const err = [];
    const code = await ctl.runCli(['start'], config, (m) => out.push(m), (m) => err.push(m));
    assert.equal(code, 1);
    assert.match(err.join('\n'), /failed to start: exited with code 3/);
    assert.match(err.join('\n'), /boom-fail-marker/);
    assert.equal(fs.existsSync(config.pidFile), false, 'no PID file when startup fails');
    assert.equal(ctl.getStatus(config).running, false);
  } finally {
    await ctl.stop(config).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server_ctl: restart stops the old PID and starts a new one', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-ctl-restart-'));
  const config = makeConfig(tmp, STAY_ALIVE_SCRIPT);
  try {
    const first = await ctl.start(config);
    assert.equal(first.started, true);

    const out = [];
    const err = [];
    const code = await ctl.runCli(['restart'], config, (m) => out.push(m), (m) => err.push(m));
    assert.equal(code, 0, err.join('\n'));

    const secondPid = ctl.readPidFile(config.pidFile);
    assert.ok(secondPid > 0);
    assert.notEqual(secondPid, first.pid);
    assert.equal(ctl.isProcessAlive(first.pid), false, 'old process must be gone');
    assert.equal(ctl.isProcessAlive(secondPid), true, 'new process must be alive');
    assert.match(out.join('\n'), new RegExp(`stopped \\(pid ${first.pid}\\)`));
    assert.match(out.join('\n'), new RegExp(`started \\(pid ${secondPid}\\)`));

    const stopped = await ctl.stop(config);
    assert.equal(stopped.stopped, true);
    assert.equal(ctl.getStatus(config).running, false);
  } finally {
    await ctl.stop(config).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server_ctl CLI prints usage for --help', () => {
  const res = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /Usage: node scripts\/server_ctl\.js <start\|stop\|status\|restart>/);
});
