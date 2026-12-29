'use strict';
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

module.exports = {
  root: ROOT,
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '127.0.0.1',
  dbFile: process.env.DB_FILE || path.join(ROOT, 'data', 'app.db'),
  jwtSecret: process.env.JWT_SECRET || 'dev-secret-change-me-boming-glasses',
  accessTtl: Number(process.env.ACCESS_TTL || 2 * 3600),
  refreshTtl: Number(process.env.REFRESH_TTL || 7 * 86400),
  appLockTtl: Number(process.env.APP_LOCK_TTL || 600),
  lockMaxFail: 5,
  lockLockMinutes: 10,
  settleDupWindowMs: 30 * 1000,
  seed: process.env.SEED !== '0',
  maxImportBytes: 12 * 1024 * 1024,
  maxImportRows: 20000,
};
