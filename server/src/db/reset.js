'use strict';
/** 重置本地数据库文件并写入演示种子数据：npm run db:reset */
const fs = require('node:fs');
const cfg = require('../config');
const { openDb } = require('./index');

if (cfg.dbFile !== ':memory:') {
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.rmSync(cfg.dbFile + suffix, { force: true }); } catch { /* ignore */ }
  }
}
const db = openDb(cfg.dbFile, { seed: true });
const counts = {};
for (const t of ['stores', 'users', 'staff', 'members', 'products', 'gifts', 'orders', 'order_items', 'points_ledger']) {
  counts[t] = db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c;
}
console.log('数据库已重置：', cfg.dbFile);
console.log(counts);
db.close();
