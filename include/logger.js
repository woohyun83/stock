'use strict';

// Central log4js logger for the stock server.
//
// Writes daily-rotated files under <repo>/logs (or LOG_DIR):
//   logs/app-YYYY-MM-DD.log    - info and above
//   logs/error-YYYY-MM-DD.log  - error and above only
//   console                    - so foreground runs (npm run start:api) also
//                                print to the terminal
//
// Usage:
//   const { logger } = require('./include/logger.js');
//   logger.info('...');
//   await shutdownLogger();   // flush + close on process shutdown

const fs = require('fs');
const path = require('path');
const log4js = require('log4js');

const DEFAULT_LOG_DIR = path.resolve(__dirname, '..', 'logs');
const DATE_PATTERN = 'yyyy-MM-dd';

let currentLogDir = null;

function resolveLogDir(options = {}) {
  const dir = options.logDir || options.dir || process.env.LOG_DIR || DEFAULT_LOG_DIR;
  return path.resolve(dir);
}

function ensureLogDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Local-time YYYY-MM-DD, matching the log4js dateFile pattern/timezone.
function formatDate(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getLogFiles(logDir = currentLogDir || resolveLogDir(), date = new Date()) {
  const day = formatDate(date);
  return {
    dir: logDir,
    date: day,
    app: path.join(logDir, `app-${day}.log`),
    error: path.join(logDir, `error-${day}.log`)
  };
}

function dateFileAppender(filename, numBackups) {
  return {
    type: 'dateFile',
    filename,
    pattern: DATE_PATTERN,
    fileNameSep: '-',            // app-YYYY-MM-DD.log (instead of app.YYYY-MM-DD.log)
    keepFileExt: true,           // keep ".log" at the end
    alwaysIncludePattern: true,  // write today's date from the very first line
    numBackups,
    layout: { type: 'basic' }
  };
}

function buildLoggerConfig(options = {}) {
  const logDir = ensureLogDir(resolveLogDir(options));
  const useConsole = options.console !== undefined ? options.console : true;
  const level = options.level || process.env.LOG_LEVEL || 'info';

  const appenders = {
    app: dateFileAppender(path.join(logDir, 'app.log'), 30),
    errorFile: dateFileAppender(path.join(logDir, 'error.log'), 90),
    error: { type: 'logLevelFilter', level: 'error', appender: 'errorFile' }
  };
  if (useConsole) {
    appenders.console = { type: 'console' };
  }

  return {
    appenders,
    categories: {
      default: {
        appenders: useConsole ? ['app', 'error', 'console'] : ['app', 'error'],
        level
      }
    }
  };
}

// Configure log4js and return the shared logger. Safe to call again (e.g. in
// tests with a different logDir): log4js shuts down the previous appenders
// before applying the new configuration.
function setupLogger(options = {}) {
  ensureLogDir(resolveLogDir(options));
  log4js.configure(buildLoggerConfig(options));
  currentLogDir = resolveLogDir(options);
  return logger;
}

function getLogDir() {
  return currentLogDir || resolveLogDir();
}

const logger = log4js.getLogger();

// Flush pending writes and close file streams.
function shutdownLogger() {
  return new Promise((resolve, reject) => {
    log4js.shutdown((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

// Configure on first require so the server logs out of the box.
// (Calling log4js.getLogger() above already marks log4js as "configured" with
// its built-in OFF default, so configure explicitly here.)
setupLogger();

module.exports = {
  DEFAULT_LOG_DIR,
  DATE_PATTERN,
  logger,
  setupLogger,
  shutdownLogger,
  buildLoggerConfig,
  resolveLogDir,
  ensureLogDir,
  formatDate,
  getLogFiles,
  getLogDir
};
