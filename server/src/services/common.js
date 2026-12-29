'use strict';
const { timeStr, dateStr } = require('../lib/time');
const { maskPhone } = require('../lib/biz');

function parseJson(text, fallback) {
  if (text == null || text === '') return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

function getSettingsRow(db, storeId) {
  const row = db.prepare('SELECT * FROM settings WHERE store_id=?').get(storeId);
  if (!row) return null;
  return {
    storeId: row.store_id,
    ticket: row.ticket,
    printerName: row.printer_name,
    bt: parseJson(row.bt, {}),
    wifi: parseJson(row.wifi, {}),
    appLock: parseJson(row.app_lock, {}),
    exportLog: parseJson(row.export_log, []),
    importLog: parseJson(row.import_log, []),
    version: row.version,
    updatedAt: row.updated_at,
  };
}
/** 对外可见的设置：隐藏应用锁哈希 */
function settingsPublic(db, storeId) {
  const s = getSettingsRow(db, storeId);
  if (!s) return null;
  return {
    ticket: s.ticket,
    printerName: s.printerName,
    bt: s.bt,
    wifi: s.wifi,
    appLock: { on: !!s.appLock.on, auto: s.appLock.auto || '1 分钟', bio: !!s.appLock.bio },
    exportLog: s.exportLog,
    importLog: s.importLog,
    version: s.version,
    updatedAt: s.updatedAt,
  };
}

function audit(db, req, action, target, detail) {
  try {
    db.prepare('INSERT INTO audit_logs(store_id,user_id,user_name,action,target,detail,ip,at) VALUES(?,?,?,?,?,?,?,?)')
      .run(req.user ? req.user.storeId : 0, req.user ? req.user.id : null, req.user ? req.user.name : '',
        action, String(target == null ? '' : target).slice(0, 128),
        typeof detail === 'string' ? detail : JSON.stringify(detail || {}), (req.ip || '').slice(0, 64), timeStr());
  } catch { /* 审计失败不影响主流程 */ }
}

function storeOut(row) {
  return { id: row.id, code: row.code, name: row.name, addr: row.addr, tel: row.tel, since: row.since, createdAt: row.created_at, updatedAt: row.updated_at };
}

/** 会员输出：staff 看到脱敏手机号，admin 看到完整手机号 */
function memberOut(row, { fullPhone = false, prescriptions = null } = {}) {
  if (!row) return null;
  const out = {
    id: row.id, no: row.no, name: row.name, gender: row.gender || '', age: row.age || 0,
    phone: fullPhone ? (row.phone || '') : maskPhone(row.phone),
    phoneMasked: maskPhone(row.phone),
    hasPhone: !!row.phone,
    bday: row.bday || '', note: row.note || '', tag: row.tag || '', color: row.color || '#0ea5e9',
    type: row.type || 'member', points: row.points || 0, spendCents: row.spend_cents || 0,
    visits: row.visits || 0, lastVisit: row.last_visit || '', status: row.status || 'active',
    rx: parseJson(row.rx, {}), createdAt: row.created_at,
  };
  if (prescriptions) out.prescriptions = prescriptions;
  return out;
}

function rxOut(row) {
  return { id: row.id, date: row.date, usage: row.usage, rx: parseJson(row.rx, {}), orderId: row.order_id || null, createdAt: row.created_at };
}

function itemOut(row) {
  const out = {
    id: row.id, cat: row.cat, name: row.name, spec: row.spec || '', qty: row.qty,
    unitPriceCents: row.unit_price_cents, amountCents: row.amount_cents, productId: row.product_id == null ? null : row.product_id,
  };
  if (row.gift) { out.gift = true; out.giftId = row.gift_id || null; out.giftPoints = row.gift_points || 0; }
  return out;
}

function orderOut(db, row, items = null) {
  if (!row) return null;
  const list = items || db.prepare('SELECT * FROM order_items WHERE order_id=? ORDER BY sort, id').all(row.id);
  return {
    id: row.id, no: row.no, walkinNo: row.walkin_no || null, memberId: row.member_id || null,
    custName: row.cust_name || '', date: row.date, usage: row.usage, rx: parseJson(row.rx, {}),
    items: list.map(itemOut),
    subtotalCents: row.subtotal_cents, discountRate: row.discount_rate, discountCents: row.discount_cents,
    couponCents: row.coupon_cents, payableCents: row.payable_cents, pointsEarned: row.points_earned,
    status: row.status, createdBy: row.created_by, createdByUserId: row.created_by_user_id == null ? null : row.created_by_user_id,
    agreed: !!row.agreed, agreedReason: row.agreed_reason || '',
    createdAt: row.created_at, settledAt: row.settled_at || null, printedAt: row.printed_at || null, voidedAt: row.voided_at || null,
    clientOpId: row.client_uuid || null,
  };
}

/** 批量映射订单并一次性加载明细 */
function ordersOut(db, rows) {
  if (!rows.length) return [];
  const ids = rows.map(r => r.id);
  const marks = ids.map(() => '?').join(',');
  const items = db.prepare(`SELECT * FROM order_items WHERE order_id IN (${marks}) ORDER BY sort, id`).all(...ids);
  const byOrder = new Map();
  for (const it of items) {
    if (!byOrder.has(it.order_id)) byOrder.set(it.order_id, []);
    byOrder.get(it.order_id).push(it);
  }
  return rows.map(r => orderOut(db, r, byOrder.get(r.id) || []));
}

function ledgerOut(row) {
  if (!row) return null;
  return {
    id: row.id, memberId: row.member_id, delta: row.delta, reason: row.reason, balanceAfter: row.balance_after,
    orderId: row.order_id || null, giftId: row.gift_id || null, note: row.note || '', refId: row.ref_id || null,
    reversed: !!row.reversed, at: row.at,
  };
}

function productOut(row) {
  return { id: row.id, cat: row.cat, name: row.name, spec: row.spec || '', priceCents: row.price_cents, stock: row.stock, on: !!row.on_sale };
}
function giftOut(row) {
  return { id: row.id, name: row.name, points: row.points, note: row.note || '', emoji: row.emoji || '🎁', bg: row.bg || '#fffbeb' };
}

module.exports = {
  parseJson, getSettingsRow, settingsPublic, audit, storeOut, memberOut, rxOut, itemOut, orderOut, ordersOut,
  ledgerOut, productOut, giftOut, dateStr,
};
