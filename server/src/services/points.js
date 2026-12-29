'use strict';
const { ApiError, E } = require('../lib/errors');
const { uid } = require('../lib/crypto');
const { timeStr } = require('../lib/time');
const { tx } = require('../db/index');
const { giftOut, memberOut, ledgerOut, audit } = require('./common');

function validateGiftFields(body, { partial = false } = {}) {
  const out = {};
  if (!partial || body.name !== undefined) {
    const name = String(body.name == null ? '' : body.name).trim();
    if (!name) throw E.badRequest('礼品名称必填');
    if (name.length > 128) throw E.badRequest('礼品名称过长（最多 128 字）');
    out.name = name;
  }
  if (!partial || body.points !== undefined) {
    let p = body.points;
    if (typeof p === 'string' && /^\d+$/.test(p.trim())) p = Number(p.trim());
    if (typeof p !== 'number' || !Number.isInteger(p) || p < 1 || p > 999999) throw E.badRequest('所需积分需为 1~999999 的整数');
    out.points = p;
  }
  if (body.note !== undefined) {
    const note = String(body.note == null ? '' : body.note).trim();
    if (note.length > 128) throw E.badRequest('备注过长（最多 128 字）');
    out.note = note;
  }
  if (body.emoji !== undefined) out.emoji = String(body.emoji == null ? '' : body.emoji).slice(0, 16) || '🎁';
  if (body.bg !== undefined) out.bg = String(body.bg == null ? '' : body.bg).slice(0, 32) || '#fffbeb';
  return out;
}

function giftRow(db, storeId, id) {
  return db.prepare('SELECT * FROM gifts WHERE id=? AND store_id=?').get(String(id), storeId);
}

function listGifts(db, storeId) {
  return db.prepare('SELECT * FROM gifts WHERE store_id=? ORDER BY rowid').all(storeId).map(giftOut);
}

function createGift(db, storeId, body, req) {
  const f = validateGiftFields(body);
  return tx(db, () => {
    const id = uid('g');
    db.prepare('INSERT INTO gifts(id,store_id,name,points,note,emoji,bg) VALUES(?,?,?,?,?,?,?)')
      .run(id, storeId, f.name, f.points, f.note || '', f.emoji || '🎁', f.bg || '#fffbeb');
    audit(db, req, 'gift.create', id, f);
    return giftOut(giftRow(db, storeId, id));
  });
}

function updateGift(db, storeId, id, body, req) {
  const row = giftRow(db, storeId, id);
  if (!row) throw new ApiError(404, 40403, '礼品不存在');
  const f = validateGiftFields(body, { partial: true });
  const keys = Object.keys(f);
  if (!keys.length) return giftOut(row);
  return tx(db, () => {
    db.prepare(`UPDATE gifts SET ${keys.map(k => `${k}=?`).join(', ')} WHERE id=? AND store_id=?`).run(...keys.map(k => f[k]), String(id), storeId);
    audit(db, req, 'gift.update', id, f);
    return giftOut(giftRow(db, storeId, id));
  });
}

function deleteGift(db, storeId, id, req) {
  const row = giftRow(db, storeId, id);
  if (!row) throw new ApiError(404, 40403, '礼品不存在');
  return tx(db, () => {
    db.prepare('DELETE FROM gifts WHERE id=? AND store_id=?').run(String(id), storeId);
    audit(db, req, 'gift.delete', id, { name: row.name, points: row.points });
    return { deleted: true, id: String(id) };
  });
}

function listLedger(db, storeId, memberId, query) {
  const m = db.prepare('SELECT id FROM members WHERE id=? AND store_id=?').get(memberId, storeId);
  if (!m) throw new ApiError(404, 40401, '会员不存在');
  const where = ['member_id=?', 'store_id=?'];
  const params = [memberId, storeId];
  if (query.reason) {
    if (!['settle', 'exchange', 'exchangeBack', 'void'].includes(query.reason)) throw E.badRequest('reason 取值不合法');
    where.push('reason=?'); params.push(query.reason);
  }
  if (query.reversed !== undefined && query.reversed !== '') {
    where.push('reversed=?'); params.push(query.reversed === 'true' || query.reversed === '1' ? 1 : 0);
  }
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const size = Math.min(100, Math.max(1, parseInt(query.size, 10) || 20));
  const whereSql = where.join(' AND ');
  const total = db.prepare(`SELECT COUNT(*) AS c FROM points_ledger WHERE ${whereSql}`).get(...params).c;
  const rows = db.prepare(`SELECT * FROM points_ledger WHERE ${whereSql} ORDER BY at DESC, rowid DESC LIMIT ? OFFSET ?`)
    .all(...params, size, (page - 1) * size);
  return { items: rows.map(ledgerOut), total, page, size, points: db.prepare('SELECT points FROM members WHERE id=?').get(memberId).points };
}

/** 旧版即时兑换：直接扣分并写 exchange 流水（不关联订单） */
function exchangeGift(db, storeId, memberId, body, req) {
  const giftId = body.giftId;
  if (!giftId) throw E.badRequest('缺少 giftId');
  return tx(db, () => {
    const m = db.prepare('SELECT * FROM members WHERE id=? AND store_id=?').get(memberId, storeId);
    if (!m) throw new ApiError(404, 40401, '会员不存在');
    if (m.type !== 'member' || m.status !== 'active') throw new ApiError(409, 40902, '积分礼品需绑定会员 · 请确认顾客');
    const g = giftRow(db, storeId, giftId);
    if (!g) throw new ApiError(404, 40403, '礼品不存在');
    const pt = Number(g.points) || 0;
    if (pt <= 0) throw E.badRequest('该物品积分设置有误');
    if ((m.points || 0) < pt) throw new ApiError(409, 40901, `积分不足，还差 ${pt - (m.points || 0)} 分`, { short: pt - (m.points || 0) });
    const now = timeStr();
    const balance = (m.points || 0) - pt;
    db.prepare('UPDATE members SET points=? WHERE id=?').run(balance, m.id);
    const entryId = uid('l');
    db.prepare(`INSERT INTO points_ledger(id,store_id,member_id,delta,reason,balance_after,order_id,gift_id,note,ref_id,reversed,at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(entryId, storeId, m.id, -pt, 'exchange', balance, null, g.id, g.name, null, 0, now);
    audit(db, req, 'points.exchange', m.id, { giftId: g.id, giftName: g.name, points: pt, ledgerId: entryId });
    const entry = db.prepare('SELECT * FROM points_ledger WHERE id=?').get(entryId);
    return {
      member: { ...memberOut(db.prepare('SELECT * FROM members WHERE id=?').get(m.id), { fullPhone: true }) },
      ledger: ledgerOut(entry),
      points: balance,
    };
  });
}

/** 撤回一次即时兑换：仅最近一次、且未关联订单结算的 exchange 流水可撤回 */
function undoExchange(db, storeId, ledgerId, req) {
  return tx(db, () => {
    const row = db.prepare('SELECT * FROM points_ledger WHERE id=? AND store_id=?').get(ledgerId, storeId);
    if (!row) throw new ApiError(404, 40405, '流水不存在');
    if (row.reason !== 'exchange') throw new ApiError(409, 40906, '该流水不是兑换扣分，不能撤回');
    if (row.reversed) throw new ApiError(409, 40906, '该兑换已撤回');
    if (row.order_id) throw new ApiError(409, 40904, '该兑换来自订单结算 · 请作废订单退回积分');
    const latest = db.prepare("SELECT id FROM points_ledger WHERE member_id=? AND store_id=? AND reason='exchange' AND order_id IS NULL AND reversed=0 ORDER BY at DESC, rowid DESC LIMIT 1").get(row.member_id, storeId);
    if (!latest || latest.id !== row.id) throw new ApiError(409, 40905, '只能撤回最近一次兑换');
    const m = db.prepare('SELECT * FROM members WHERE id=? AND store_id=?').get(row.member_id, storeId);
    if (!m) throw new ApiError(404, 40401, '兑换对象已不存在');
    const pt = -Number(row.delta);
    const balance = (m.points || 0) + pt;
    db.prepare('UPDATE points_ledger SET reversed=1 WHERE id=?').run(row.id);
    db.prepare('UPDATE members SET points=? WHERE id=?').run(balance, m.id);
    const backId = uid('l');
    const now = timeStr();
    db.prepare(`INSERT INTO points_ledger(id,store_id,member_id,delta,reason,balance_after,order_id,gift_id,note,ref_id,reversed,at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(backId, storeId, m.id, pt, 'exchangeBack', balance, null, row.gift_id || null, '撤回兑换：' + (row.note || ''), row.id, 0, now);
    audit(db, req, 'points.exchangeUndo', row.id, { memberId: m.id, points: pt, backLedgerId: backId });
    return {
      reversed: row.id,
      ledger: ledgerOut(db.prepare('SELECT * FROM points_ledger WHERE id=?').get(backId)),
      member: memberOut(db.prepare('SELECT * FROM members WHERE id=?').get(m.id), { fullPhone: true }),
      points: balance,
    };
  });
}

module.exports = { validateGiftFields, giftRow, listGifts, createGift, updateGift, deleteGift, listLedger, exchangeGift, undoExchange };
