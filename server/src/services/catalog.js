'use strict';
const { ApiError, E } = require('../lib/errors');
const { hashPassword, uid, randomCode } = require('../lib/crypto');
const { timeStr } = require('../lib/time');
const { CATS, TICKETS, normPhone } = require('../lib/biz');
const { tx } = require('../db/index');
const { getSettingsRow, settingsPublic, audit, storeOut, productOut } = require('./common');

/* ---------------- 商品 ---------------- */
function productRow(db, storeId, id) {
  return db.prepare('SELECT * FROM products WHERE id=? AND store_id=?').get(Number(id), storeId);
}
function validateProductFields(body, { partial = false } = {}) {
  const out = {};
  if (!partial || body.cat !== undefined) {
    const cat = body.cat == null ? 'other' : String(body.cat);
    if (!CATS.includes(cat)) throw E.badRequest('商品分类需为 ' + CATS.join(' / '));
    out.cat = cat;
  }
  if (!partial || body.name !== undefined) {
    const name = String(body.name == null ? '' : body.name).trim();
    if (!name) throw E.badRequest('商品名称必填');
    if (name.length > 128) throw E.badRequest('商品名称过长（最多 128 字）');
    out.name = name;
  }
  if (body.spec !== undefined) {
    const spec = String(body.spec == null ? '' : body.spec).trim();
    if (spec.length > 128) throw E.badRequest('规格过长（最多 128 字）');
    out.spec = spec;
  }
  if (body.priceCents !== undefined) {
    const p = typeof body.priceCents === 'string' && body.priceCents.trim() !== '' ? Number(body.priceCents) : body.priceCents;
    if (typeof p !== 'number' || !Number.isInteger(p) || p < 0 || p > 1e9) throw E.badRequest('priceCents 需为非负整数（分）');
    out.price_cents = p;
  }
  if (body.stock !== undefined) {
    const s = typeof body.stock === 'string' && body.stock.trim() !== '' ? Number(body.stock) : body.stock;
    if (typeof s !== 'number' || !Number.isInteger(s) || s < 0 || s > 1e6) throw E.badRequest('stock 需为非负整数');
    out.stock = s;
  }
  if (body.on !== undefined) out.on_sale = body.on ? 1 : 0;
  return out;
}
function listProducts(db, storeId, query) {
  const where = ['store_id=?'];
  const params = [storeId];
  if (query.cat) { where.push('cat=?'); params.push(String(query.cat)); }
  if (query.on !== undefined && query.on !== '') {
    const on = ['1', 'true', 'on', true].includes(query.on);
    where.push('on_sale=?'); params.push(on ? 1 : 0);
  }
  const q = String(query.q == null ? '' : query.q).trim();
  if (q) {
    const like = '%' + q.replace(/[%_\\]/g, m => '\\' + m) + '%';
    where.push("(name LIKE ? ESCAPE '\\' OR spec LIKE ? ESCAPE '\\')");
    params.push(like, like);
  }
  return db.prepare(`SELECT * FROM products WHERE ${where.join(' AND ')} ORDER BY id`).all(...params).map(productOut);
}
function createProduct(db, storeId, body, req) {
  const f = validateProductFields(body);
  return tx(db, () => {
    const id = Number(db.prepare('INSERT INTO products(store_id,cat,name,spec,price_cents,stock,on_sale) VALUES(?,?,?,?,?,?,?)')
      .run(storeId, f.cat, f.name, f.spec || '', f.price_cents || 0, f.stock || 0, f.on_sale === undefined ? 1 : f.on_sale).lastInsertRowid);
    audit(db, req, 'product.create', String(id), f);
    return productOut(productRow(db, storeId, id));
  });
}
function updateProduct(db, storeId, id, body, req) {
  const row = productRow(db, storeId, id);
  if (!row) throw new ApiError(404, 40404, '商品不存在');
  const f = validateProductFields(body, { partial: true });
  const keys = Object.keys(f);
  if (!keys.length) return productOut(row);
  return tx(db, () => {
    db.prepare(`UPDATE products SET ${keys.map(k => `${k}=?`).join(', ')} WHERE id=? AND store_id=?`).run(...keys.map(k => f[k]), Number(id), storeId);
    audit(db, req, 'product.update', String(id), f);
    return productOut(productRow(db, storeId, id));
  });
}

/* ---------------- 门店 ---------------- */
function getStore(db, storeId) {
  const row = db.prepare('SELECT * FROM stores WHERE id=?').get(storeId);
  if (!row) throw new ApiError(404, 40400, '门店不存在');
  return storeOut(row);
}
function updateStore(db, storeId, body, req) {
  const row = db.prepare('SELECT * FROM stores WHERE id=?').get(storeId);
  if (!row) throw new ApiError(404, 40400, '门店不存在');
  const fields = {};
  if (body.name !== undefined) {
    const name = String(body.name == null ? '' : body.name).trim();
    if (!name) throw E.badRequest('店名必填');
    if (name.length > 64) throw E.badRequest('店名过长（最多 64 字）');
    fields.name = name;
  }
  if (body.addr !== undefined) fields.addr = String(body.addr == null ? '' : body.addr).trim().slice(0, 128);
  if (body.tel !== undefined) fields.tel = String(body.tel == null ? '' : body.tel).trim().slice(0, 32);
  if (body.since !== undefined) fields.since = String(body.since == null ? '' : body.since).trim().slice(0, 16);
  if (!Object.keys(fields).length) return storeOut(row);
  return tx(db, () => {
    db.prepare(`UPDATE stores SET ${Object.keys(fields).map(k => `${k}=?`).join(', ')}, updated_at=? WHERE id=?`)
      .run(...Object.values(fields), timeStr(), storeId);
    audit(db, req, 'store.update', String(storeId), fields);
    return storeOut(db.prepare('SELECT * FROM stores WHERE id=?').get(storeId));
  });
}

/* ---------------- 员工 ---------------- */
function staffOut(row) {
  if (!row) return null;
  return {
    id: row.id, name: row.name, phone: row.phone || '', role: row.role, orders: row.orders || 0,
    enabled: !!row.enabled, userId: row.user_id == null ? null : row.user_id,
  };
}
function listStaff(db, storeId) {
  const rows = db.prepare('SELECT * FROM staff WHERE store_id=? ORDER BY created_at, id').all(storeId);
  const users = new Map(db.prepare('SELECT * FROM users WHERE store_id=?').all(storeId).map(u => [u.id, u]));
  return rows.map(r => {
    const u = users.get(r.user_id);
    return { ...staffOut(r), accountRole: u ? u.role : null, loginPhone: u ? u.phone : null, lastLoginAt: u ? (u.last_login_at || null) : null };
  });
}
function fmtDisplayPhone(digits) {
  return digits.length === 11 ? `${digits.slice(0, 3)} ${digits.slice(3, 7)} ${digits.slice(7)}` : digits;
}
/** 邀请员工：创建 staff 记录 + 登录账号，返回一次性初始密码 */
function inviteStaff(db, storeId, body, req) {
  const name = String(body.name == null ? '' : body.name).replace(/\s+/g, ' ').trim();
  if (!name) throw E.badRequest('员工姓名必填');
  if (name.length > 32) throw E.badRequest('员工姓名过长');
  const r = normPhone(body.phone);
  if (r.err || !r.phone) throw E.badRequest(r.err || '手机号需为 11 位');
  const accountRole = body.role === 'admin' ? 'admin' : 'staff';
  const displayRole = body.displayRole ? String(body.displayRole).slice(0, 16) : (accountRole === 'admin' ? '店长' : '店员');
  let pwd = body.password == null ? '' : String(body.password);
  if (pwd) {
    if (pwd.length < 6) throw E.badRequest('初始密码至少 6 位');
  } else pwd = randomCode(8);
  return tx(db, () => {
    if (db.prepare('SELECT 1 FROM users WHERE phone=?').get(r.phone)) throw E.conflict('该手机号已注册账号', 40907);
    const now = timeStr();
    const userId = Number(db.prepare('INSERT INTO users(store_id,phone,password_hash,role,name,enabled,created_at) VALUES(?,?,?,?,?,1,?)')
      .run(storeId, r.phone, hashPassword(pwd), accountRole, name, now).lastInsertRowid);
    const sid = uid('s');
    db.prepare('INSERT INTO staff(id,store_id,user_id,name,phone,role,orders,enabled,created_at) VALUES(?,?,?,?,?,?,0,1,?)')
      .run(sid, storeId, userId, name, fmtDisplayPhone(r.phone), displayRole, now);
    audit(db, req, 'staff.invite', sid, { name, phone: r.phone, role: accountRole });
    return {
      staff: staffOut(db.prepare('SELECT * FROM staff WHERE id=?').get(sid)),
      account: { phone: r.phone, role: accountRole, initialPassword: pwd },
      initialPassword: pwd,
    };
  });
}
function toggleStaff(db, storeId, staffId, req) {
  const row = db.prepare('SELECT * FROM staff WHERE id=? AND store_id=?').get(staffId, storeId);
  if (!row) throw new ApiError(404, 40407, '员工不存在');
  return tx(db, () => {
    const next = row.enabled ? 0 : 1;
    if (row.user_id) {
      const u = db.prepare('SELECT * FROM users WHERE id=?').get(row.user_id);
      if (u && u.role === 'admin' && !next && u.id === req.user.id) throw E.conflict('不能停用当前登录的管理员账号', 40908);
    }
    db.prepare('UPDATE staff SET enabled=? WHERE id=?').run(next, staffId);
    if (row.user_id) db.prepare('UPDATE users SET enabled=? WHERE id=?').run(next, row.user_id);
    if (!next && row.user_id) db.prepare('UPDATE sessions SET revoked=1 WHERE user_id=?').run(row.user_id);
    audit(db, req, 'staff.toggle', staffId, { enabled: !!next });
    return staffOut(db.prepare('SELECT * FROM staff WHERE id=?').get(staffId));
  });
}

/* ---------------- 设置 ---------------- */
function getSettings(db, storeId) {
  return settingsPublic(db, storeId);
}
function updateSettings(db, storeId, body, req) {
  const cur = getSettingsRow(db, storeId);
  if (!cur) throw new ApiError(404, 40400, '设置不存在');
  if (body.version !== undefined && Number(body.version) !== cur.version) {
    throw new ApiError(409, 40911, '设置已被其他设备修改，请刷新后重试', { currentVersion: cur.version });
  }
  const next = { ticket: cur.ticket, printerName: cur.printerName, bt: cur.bt, wifi: cur.wifi };
  if (body.ticket !== undefined) {
    if (!TICKETS.includes(String(body.ticket))) throw E.badRequest('小票样式需为 ' + TICKETS.join(' / '));
    next.ticket = String(body.ticket);
  }
  if (body.printerName !== undefined) next.printerName = String(body.printerName == null ? '' : body.printerName).trim().slice(0, 64);
  if (body.bt !== undefined) {
    if (!body.bt || typeof body.bt !== 'object') throw E.badRequest('bt 需为对象');
    next.bt = { on: !!body.bt.on, dev: String(body.bt.dev == null ? '' : body.bt.dev).slice(0, 64), mac: String(body.bt.mac == null ? '' : body.bt.mac).slice(0, 32) };
  }
  if (body.wifi !== undefined) {
    if (!body.wifi || typeof body.wifi !== 'object') throw E.badRequest('wifi 需为对象');
    const dev = String(body.wifi.dev == null ? '' : body.wifi.dev).slice(0, 64);
    if (dev && !/^\d{1,3}(\.\d{1,3}){3}:\d{2,5}$/.test(dev)) throw E.badRequest('WiFi 打印机地址需为 IP:端口，如 192.168.1.100:9100');
    next.wifi = { on: !!body.wifi.on, dev };
  }
  return tx(db, () => {
    db.prepare('UPDATE settings SET ticket=?, printer_name=?, bt=?, wifi=?, version=version+1, updated_at=? WHERE store_id=?')
      .run(next.ticket, next.printerName, JSON.stringify(next.bt), JSON.stringify(next.wifi), timeStr(), storeId);
    audit(db, req, 'settings.update', String(storeId), next);
    return settingsPublic(db, storeId);
  });
}

/** 导入/导出日志追加 */
function appendSettingLog(db, storeId, key, entry) {
  const row = db.prepare('SELECT export_log, import_log FROM settings WHERE store_id=?').get(storeId);
  if (!row) return;
  const col = key === 'importLog' ? 'import_log' : 'export_log';
  let list;
  try { list = JSON.parse(row[col] || '[]'); } catch { list = []; }
  if (!Array.isArray(list)) list = [];
  list.push(entry);
  if (list.length > 200) list = list.slice(-200);
  db.prepare(`UPDATE settings SET ${col}=? WHERE store_id=?`).run(JSON.stringify(list), storeId);
}
function getLogs(db, storeId, kind) {
  const s = getSettingsRow(db, storeId);
  return kind === 'import' ? s.importLog : s.exportLog;
}

module.exports = {
  listProducts, createProduct, updateProduct, getStore, updateStore, listStaff, inviteStaff, toggleStaff,
  getSettings, updateSettings, appendSettingLog, getLogs, staffOut, productRow,
};
