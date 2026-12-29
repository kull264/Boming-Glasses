'use strict';
/**
 * 修改 / 重置账号密码：npm run passwd -- <手机号> <新密码>
 * 同步清零失败计数、解除锁定，并吊销该账号所有已登录会话。建议先停服务再执行。
 */
const fs = require('node:fs');
const cfg = require('../config');
const { hashPassword } = require('../lib/crypto');
const { DatabaseSync } = require('node:sqlite');

const [rawPhone, pwd] = process.argv.slice(2);
const phone = String(rawPhone || '').replace(/\D/g, '');
if (!phone || !pwd) {
  console.error('用法：npm run passwd -- <手机号> <新密码>');
  process.exit(2);
}
if (String(pwd).length < 6) {
  console.error('新密码至少 6 位');
  process.exit(2);
}
if (cfg.dbFile === ':memory:' || !fs.existsSync(cfg.dbFile)) {
  console.error('数据库文件不存在：' + cfg.dbFile);
  process.exit(2);
}

const db = new DatabaseSync(cfg.dbFile);
try {
  const u = db.prepare('SELECT id, name, role, enabled FROM users WHERE phone=?').get(phone);
  if (!u) {
    console.error('账号不存在：' + phone);
    process.exit(3);
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE users SET password_hash=?, failed_count=0, locked_until=NULL WHERE id=?').run(hashPassword(pwd), u.id);
    db.prepare('UPDATE sessions SET revoked=1 WHERE user_id=? AND revoked=0').run(u.id);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
  console.log(`已重置密码：${u.name}（${u.role}，${phone}），该账号原有登录会话已全部下线`);
  if (!u.enabled) console.log('提示：该账号当前为停用状态，需在「员工管理」启用后才能登录');
} finally {
  db.close();
}
