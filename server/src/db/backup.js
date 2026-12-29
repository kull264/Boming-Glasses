'use strict';
/**
 * 在线备份数据库：npm run db:backup [-- --dir data/backups]
 * 使用 SQLite 的 VACUUM INTO 生成一致性快照，WAL 模式下不需要停服。
 */
const fs = require('node:fs');
const path = require('node:path');
const cfg = require('../config');
const { DatabaseSync } = require('node:sqlite');

const args = process.argv.slice(2);
let dir = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--dir' && args[i + 1]) dir = args[++i];
}
if (!dir) dir = path.join(cfg.root, 'data', 'backups');
dir = path.resolve(dir);
fs.mkdirSync(dir, { recursive: true });

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const src = cfg.dbFile;
if (src === ':memory:') {
  console.error('内存库无需备份');
  process.exit(2);
}
if (!fs.existsSync(src)) {
  console.error('数据库文件不存在：' + src);
  process.exit(2);
}

const out = path.join(dir, `app-${stamp()}.db`);
const db = new DatabaseSync(src);
try {
  db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
} finally {
  db.close();
}
const size = fs.statSync(out).size;
console.log(`备份完成：${out}（${(size / 1024).toFixed(1)} KB）`);
