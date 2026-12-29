'use strict';
const crypto = require('node:crypto');
const { ApiError, E } = require('../lib/errors');
const { uid } = require('../lib/crypto');
const { dateStr, timeStr, offsetDay } = require('../lib/time');
const { calcOrder, validateRx, sanitizeRx, custDisplayName, CATS } = require('../lib/biz');
const { tx } = require('../db/index');
const { orderOut, ordersOut, ledgerOut, memberOut, audit } = require('./common');

const activeStatus = "('settled','printed')";

function normalizeItems(raw) {
  if (!Array.isArray(raw)) throw E.badRequest('items 需为数组');
  if (raw.length > 200) throw E.badRequest('商品行过多（最多 200 行）');
  return raw.map((it, idx) => {
    if (!it || typeof it !== 'object') throw E.badRequest(`第 ${idx + 1} 行商品格式不对`);
    const name = String(it.name == null ? '' : it.name).trim();
    if (!name) throw E.badRequest(`第 ${idx + 1} 行商品缺少名称`);
    if (name.length > 128) throw E.badRequest(`第 ${idx + 1} 行商品名称过长（最多 128 字）`);
    const spec = String(it.spec == null ? '' : it.spec).trim().slice(0, 128);
    const cat = CATS.includes(it.cat) ? it.cat : 'other';
    const qty = it.qty == null ? 1 : Number(it.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw E.badRequest(`第 ${idx + 1} 行数量需为 1~99 的整数`);
    const gift = !!it.gift;
    let unit = it.unitPriceCents == null ? 0 : Number(it.unitPriceCents);
    if (!Number.isFinite(unit) || !Number.isInteger(unit) || unit < 0 || unit > 1e9) throw E.badRequest(`第 ${idx + 1} 行单价需为非负整数（分）`);
    let giftPoints = 0, giftId = null;
    if (gift) {
      giftPoints = it.giftPoints == null ? 0 : Number(it.giftPoints);
      if (!Number.isInteger(giftPoints) || giftPoints < 0 || giftPoints > 999999) throw E.badRequest(`第 ${idx + 1} 行礼品积分需为 0~999999 的整数`);
      giftId = it.giftId == null || it.giftId === '' ? null : String(it.giftId).slice(0, 32);
      unit = 0; // 积分礼品行单价恒为 0
    }
    let productId = it.productId == null || it.productId === '' ? null : Number(it.productId);
    if (productId != null && !Number.isInteger(productId)) throw E.badRequest(`第 ${idx + 1} 行 productId 不合法`);
    return { cat, name, spec, qty, unitPriceCents: unit, amountCents: unit * qty, productId, gift, giftPoints, giftId };
  });
}

function parseCalc(body) {
  const items = normalizeItems(body.items == null ? [] : body.items);
  const rate = body.discountRate == null ? 1 : Number(body.discountRate);
  if (!Number.isFinite(rate) || rate < 0 || rate > 1) throw E.badRequest('折扣率需在 0~1 之间');
  const couponCents = body.couponCents == null ? 0 : Number(body.couponCents);
  if (!Number.isInteger(couponCents) || couponCents < 0) throw E.badRequest('couponCents 需为非负整数（分）');
  let agreedCents = body.agreedCents;
  if (agreedCents === undefined) agreedCents = null;
  if (agreedCents !== null) {
    if (typeof agreedCents !== 'number' || !Number.isFinite(agreedCents) || agreedCents < 0) throw E.badRequest('agreedCents 需为非负金额（分）');
    agreedCents = Math.round(agreedCents);
  }
  return { items, rate, couponCents, agreedCents };
}

function calcPreview(db, body) {
  const { items, rate, couponCents, agreedCents } = parseCalc(body);
  const c = calcOrder(items, rate, couponCents, agreedCents);
  return {
    subtotalCents: c.subtotalCents, discountCents: c.discountCents, payableCents: c.payableCents, points: c.points,
    pointsEarned: c.points, couponCents, discountRate: rate, agreedCents,
    giftPointsTotal: items.filter(i => i.gift).reduce((s, i) => s + (i.giftPoints || 0), 0),
  };
}

function nextOrderNo(db, storeId) {
  const row = db.prepare('SELECT order_no FROM store_counters WHERE store_id=?').get(storeId);
  const next = (row ? row.order_no : 0) + 1;
  if (row) db.prepare('UPDATE store_counters SET order_no=? WHERE store_id=?').run(next, storeId);
  else db.prepare('INSERT INTO store_counters(store_id,order_no,member_seq) VALUES(?,?,0)').run(storeId, next);
  return String(next).padStart(6, '0');
}

/** 散客单号：WK + yyyyMMdd-HHmmss；同秒冲突追加 -01、-02…… */
function genWalkinNo(db, storeId, now = new Date()) {
  const z = n => String(n).padStart(2, '0');
  const base = 'WK' + now.getFullYear() + z(now.getMonth() + 1) + z(now.getDate()) + '-' + z(now.getHours()) + z(now.getMinutes()) + z(now.getSeconds());
  let no = base, i = 1;
  while (db.prepare('SELECT 1 FROM orders WHERE store_id=? AND walkin_no=?').get(storeId, no)) no = base + '-' + z(i++);
  return no;
}

function insertItems(db, orderId, items) {
  const stmt = db.prepare(`INSERT INTO order_items(order_id,cat,name,spec,qty,unit_price_cents,amount_cents,product_id,gift,gift_id,gift_points,sort)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
  items.forEach((it, i) => {
    stmt.run(orderId, it.cat, it.name, it.spec, it.qty, it.unitPriceCents, it.amountCents, it.productId,
      it.gift ? 1 : 0, it.giftId, it.giftPoints || 0, i);
  });
}

function resolveCustomer(db, storeId, body, { requireExist = true } = {}) {
  let memberId = body.memberId == null || body.memberId === '' ? null : String(body.memberId);
  let walkinNo = body.walkinNo == null || body.walkinNo === '' ? null : String(body.walkinNo).trim().slice(0, 24);
  // 兼容前端散客流程：customerId = 'walkin:'+no 的虚拟顾客 ID
  if (memberId && memberId.startsWith('walkin:')) {
    if (!walkinNo) walkinNo = memberId.slice(7) || null;
    memberId = null;
  }
  // 确认顾客：会员 ID / 散客单号 / 显式 walkin=true（由服务端生成散客单号）
  if (!memberId && !walkinNo && body.walkin !== true) throw new ApiError(400, 40001, '请先确认顾客');
  let member = null;
  if (memberId) {
    member = db.prepare('SELECT * FROM members WHERE id=? AND store_id=?').get(memberId, storeId);
    if (!member) {
      if (requireExist) throw new ApiError(404, 40401, '会员不存在');
      memberId = null;
    }
  }
  if (walkinNo) memberId = null;
  return { memberId, member, walkinNo };
}

/* ---------------- 草稿 ---------------- */
function saveDraft(db, storeId, user, body, req) {
  const { memberId, member, walkinNo } = resolveCustomer(db, storeId, body);
  const { items, rate, couponCents, agreedCents } = parseCalc(body);
  if (agreedCents !== null && user.role !== 'admin') throw new ApiError(403, 40301, '员工无此权限 · 请联系管理员');
  const agreed = agreedCents !== null;
  const agreedReason = agreed ? String(body.agreedReason || '').trim().slice(0, 128) : '';
  if (agreed && !agreedReason) throw E.badRequest('协议价必须填写原因');
  const usage = body.usage === 'near' ? 'near' : 'far';
  const rx = sanitizeRx(body.rx);
  const c = calcOrder(items, rate, couponCents, agreedCents);
  const now = timeStr();
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '')) ? body.date : dateStr();
  const custName = member ? member.name : custDisplayName(body.custName);

  return tx(db, () => {
    let row = null;
    if (body.id) {
      row = db.prepare('SELECT * FROM orders WHERE id=? AND store_id=?').get(String(body.id), storeId);
      if (!row) throw new ApiError(404, 40402, '订单不存在');
      if (row.status !== 'draft') throw new ApiError(409, 40910, '只能修改草稿订单');
    }
    if (row) {
      const wno = member ? null : (walkinNo || row.walkin_no || genWalkinNo(db, storeId));
      db.prepare(`UPDATE orders SET walkin_no=?, member_id=?, cust_name=?, date=?, usage=?, rx=?, subtotal_cents=?, discount_rate=?,
          discount_cents=?, coupon_cents=?, payable_cents=?, points_earned=?, agreed=?, agreed_reason=?, created_by=? WHERE id=?`)
        .run(wno, member ? member.id : null, custName, date, usage, JSON.stringify(rx), c.subtotalCents, rate,
          c.discountCents, couponCents, c.payableCents, 0, agreed ? 1 : 0, agreedReason, user.role, row.id);
      db.prepare('DELETE FROM order_items WHERE order_id=?').run(row.id);
      insertItems(db, row.id, items);
      audit(db, req, 'order.draft', row.id, { no: row.no, updated: true });
      return orderOut(db, db.prepare('SELECT * FROM orders WHERE id=?').get(row.id));
    }
    const id = uid('o');
    const no = nextOrderNo(db, storeId);
    const wno = member ? null : (walkinNo || genWalkinNo(db, storeId));
    db.prepare(`INSERT INTO orders(id,store_id,no,walkin_no,member_id,cust_name,date,usage,rx,subtotal_cents,discount_rate,discount_cents,
        coupon_cents,payable_cents,points_earned,status,created_by,created_by_user_id,agreed,agreed_reason,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, storeId, no, wno, member ? member.id : null, custName, date, usage, JSON.stringify(rx), c.subtotalCents, rate,
        c.discountCents, couponCents, c.payableCents, 0, 'draft', user.role, user.id, agreed ? 1 : 0, agreedReason, now);
    insertItems(db, id, items);
    audit(db, req, 'order.draft', id, { no });
    return orderOut(db, db.prepare('SELECT * FROM orders WHERE id=?').get(id));
  });
}

/* ---------------- 结算 ---------------- */
function settleOrder(db, cfg, storeId, user, body, opts = {}, req = null) {
  const idemKey = opts.idemKey || body.clientOpId || null;
  if (idemKey && String(idemKey).length > 64) throw E.badRequest('Idempotency-Key 过长（最多 64 字符）');

  return tx(db, () => {
    // 1) 幂等键重放：直接返回原单
    if (idemKey) {
      const prev = db.prepare('SELECT * FROM orders WHERE store_id=? AND idem_key=?').get(storeId, idemKey);
      if (prev) {
        const items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(prev.id);
        const giftTotal = items.filter(i => i.gift).reduce((s, i) => s + (i.gift_points || 0), 0);
        const m = prev.member_id ? db.prepare('SELECT id,points FROM members WHERE id=?').get(prev.member_id) : null;
        return {
          order: orderOut(db, prev, items), member: m ? { id: m.id, points: m.points } : null,
          giftPointsDeducted: giftTotal, exchangeTotal: giftTotal, pointsEarned: prev.points_earned, duplicate: true,
        };
      }
    }
    // 2) 顾客
    const { memberId, member, walkinNo } = resolveCustomer(db, storeId, body);
    // 3) 商品与金额
    const { items, rate, couponCents, agreedCents } = parseCalc(body);
    const agreed = agreedCents !== null;
    if (agreed && user.role !== 'admin') throw new ApiError(403, 40301, '员工无此权限 · 请联系管理员');
    const agreedReason = agreed ? String(body.agreedReason || '').trim().slice(0, 128) : '';
    if (agreed && !agreedReason) throw E.badRequest('协议价必须填写原因');
    const usage = body.usage === 'near' ? 'near' : 'far';
    const rx = sanitizeRx(body.rx);
    const rxErrs = validateRx(rx, usage);
    if (rxErrs.length) throw new ApiError(400, 40002, '处方校验失败', { rxErrs });
    const c = calcOrder(items, rate, couponCents, agreedCents);

    // 4) 积分礼品：必须绑定 active 会员，且余额足够（结算时才扣）
    const giftRows = items.filter(i => i.gift && i.giftPoints > 0);
    const giftTotal = giftRows.reduce((s, i) => s + i.giftPoints, 0);
    if (giftTotal > 0) {
      if (!member || member.type !== 'member' || member.status !== 'active') throw new ApiError(409, 40902, '积分礼品需绑定会员 · 请确认顾客');
      if ((member.points || 0) < giftTotal) {
        const short = giftTotal - (member.points || 0);
        throw new ApiError(409, 40901, `可用积分不足，还差 ${short} 分 · 请删除部分积分礼品`, { short });
      }
    }

    // 5) 30 秒同内容重复提交拦截
    const dupHash = crypto.createHash('sha256').update(JSON.stringify([
      member ? member.id : '', usage, rx,
      items.map(i => [i.name, i.unitPriceCents, i.qty, i.gift ? i.giftPoints : 0]),
      rate, couponCents, agreedCents,
    ])).digest('hex');
    const since = timeStr(new Date(Date.now() - cfg.settleDupWindowMs));
    const recent = db.prepare(`SELECT * FROM orders WHERE store_id=? AND dup_hash=? AND created_at>=? AND status IN ${activeStatus} ORDER BY created_at DESC, rowid DESC LIMIT 1`)
      .get(storeId, dupHash, since);
    if (recent) throw new ApiError(409, 40903, '30 秒内重复提交已拦截 · 只生成一张单', { orderId: recent.id, no: recent.no });

    // 6) 草稿转结算 / 新建订单
    let draft = null;
    if (body.draftId) {
      draft = db.prepare('SELECT * FROM orders WHERE id=? AND store_id=?').get(String(body.draftId), storeId);
      if (!draft) throw new ApiError(404, 40402, '草稿不存在');
      if (draft.status !== 'draft') throw new ApiError(409, 40910, '该订单不是草稿，不能重复结算');
    }
    const now = timeStr();
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '')) ? body.date : dateStr();
    const custName = member ? member.name : custDisplayName(body.custName);
    const id = draft ? draft.id : uid('o');
    const no = draft ? draft.no : nextOrderNo(db, storeId);
    let wno = null;
    if (!member) {
      wno = walkinNo || (draft && draft.walkin_no) || genWalkinNo(db, storeId);
      const clash = draft
        ? db.prepare('SELECT 1 FROM orders WHERE store_id=? AND walkin_no=? AND id<>?').get(storeId, wno, draft.id)
        : db.prepare('SELECT 1 FROM orders WHERE store_id=? AND walkin_no=?').get(storeId, wno);
      if (clash) throw E.conflict('散客单号已存在', 40909);
    }
    if (draft) {
      db.prepare(`UPDATE orders SET walkin_no=?, member_id=?, cust_name=?, date=?, usage=?, rx=?, subtotal_cents=?, discount_rate=?,
          discount_cents=?, coupon_cents=?, payable_cents=?, points_earned=?, status='settled', created_by=?, created_by_user_id=?,
          agreed=?, agreed_reason=?, settled_at=?, client_uuid=?, idem_key=?, dup_hash=? WHERE id=?`)
        .run(wno, member ? member.id : null, custName, date, usage, JSON.stringify(rx), c.subtotalCents, rate,
          c.discountCents, couponCents, c.payableCents, c.points, user.role, user.id, agreed ? 1 : 0, agreedReason, now,
          body.clientOpId || null, idemKey, dupHash, id);
      db.prepare('DELETE FROM order_items WHERE order_id=?').run(id);
      insertItems(db, id, items);
    } else {
      db.prepare(`INSERT INTO orders(id,store_id,no,walkin_no,member_id,cust_name,date,usage,rx,subtotal_cents,discount_rate,discount_cents,
          coupon_cents,payable_cents,points_earned,status,created_by,created_by_user_id,agreed,agreed_reason,created_at,settled_at,client_uuid,idem_key,dup_hash)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'settled',?,?,?,?,?,?,?,?,?)`)
        .run(id, storeId, no, wno, member ? member.id : null, custName, date, usage, JSON.stringify(rx), c.subtotalCents, rate,
          c.discountCents, couponCents, c.payableCents, c.points, user.role, user.id, agreed ? 1 : 0, agreedReason, now, now,
          body.clientOpId || null, idemKey, dupHash);
      insertItems(db, id, items);
    }

    // 7) 会员累计、处方快照、积分流水
    let giftDeducted = 0;
    let memberOutMini = null;
    if (member) {
      let points = (member.points || 0) + c.points;
      const lastVisit = (!member.last_visit || date > member.last_visit) ? date : member.last_visit;
      db.prepare('UPDATE members SET points=?, visits=visits+1, spend_cents=spend_cents+?, last_visit=? WHERE id=?')
        .run(points, c.payableCents, lastVisit, member.id);
      db.prepare('INSERT INTO member_rx(id,store_id,member_id,date,usage,rx,order_id,created_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(uid('rx'), storeId, member.id, date, usage, JSON.stringify(rx), id, now);
      db.prepare(`INSERT INTO points_ledger(id,store_id,member_id,delta,reason,balance_after,order_id,gift_id,note,ref_id,reversed,at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(uid('l'), storeId, member.id, c.points, 'settle', points, id, null, '', null, 0, now);
      for (const it of giftRows) {
        points -= it.giftPoints;
        db.prepare('UPDATE members SET points=? WHERE id=?').run(points, member.id);
        db.prepare(`INSERT INTO points_ledger(id,store_id,member_id,delta,reason,balance_after,order_id,gift_id,note,ref_id,reversed,at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(uid('l'), storeId, member.id, -it.giftPoints, 'exchange', points, id, it.giftId, it.name, null, 0, now);
        giftDeducted += it.giftPoints;
      }
      memberOutMini = { id: member.id, points };
    }
    if (body.clientOpId) {
      db.prepare('INSERT OR IGNORE INTO sync_ops(client_op_id,store_id,user_id,type,status,result,created_at) VALUES(?,?,?,?,?,?,?)')
        .run(String(body.clientOpId).slice(0, 64), storeId, user.id, 'order.settle', 'done', JSON.stringify({ orderId: id, no }), now);
    }
    audit(db, req, 'order.settle', id, { no, payableCents: c.payableCents, pointsEarned: c.points, giftDeducted, memberId: member ? member.id : null });
    return {
      order: orderOut(db, db.prepare('SELECT * FROM orders WHERE id=?').get(id)),
      member: memberOutMini,
      giftPointsDeducted: giftDeducted,
      exchangeTotal: giftDeducted,
      pointsEarned: c.points,
      duplicate: false,
    };
  });
}

/* ---------------- 作废 ---------------- */
function voidOrder(db, storeId, user, orderId, body, req) {
  return tx(db, () => {
    const order = db.prepare('SELECT * FROM orders WHERE id=? AND store_id=?').get(orderId, storeId);
    if (!order) throw new ApiError(404, 40402, '订单不存在');
    if (order.status === 'void') throw new ApiError(409, 40910, '订单已作废，不能重复作废');
    if (order.status === 'draft') throw new ApiError(409, 40910, '草稿不能作废');
    const store = db.prepare('SELECT * FROM stores WHERE id=?').get(storeId);
    const need = (store.name || '').slice(-2);
    if (String(body.confirmText == null ? '' : body.confirmText).trim() !== need) {
      throw new ApiError(400, 40010, '确认文字不正确，请输入店名末两字');
    }
    const now = timeStr();
    db.prepare("UPDATE orders SET status='void', voided_at=? WHERE id=?").run(now, orderId);
    let memberMini = null;
    let refunded = 0;
    if (order.member_id) {
      const m = db.prepare('SELECT * FROM members WHERE id=? AND store_id=?').get(order.member_id, storeId);
      if (m) {
        let points = Math.max(0, (m.points || 0) - order.points_earned);
        const spend = Math.max(0, (m.spend_cents || 0) - order.payable_cents);
        const visits = Math.max(0, (m.visits || 0) - 1);
        db.prepare('UPDATE members SET points=?, spend_cents=?, visits=? WHERE id=?').run(points, spend, visits, m.id);
        db.prepare(`INSERT INTO points_ledger(id,store_id,member_id,delta,reason,balance_after,order_id,gift_id,note,ref_id,reversed,at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(uid('l'), storeId, m.id, -order.points_earned, 'void', points, orderId, null, '', null, 0, now);
        const gifts = db.prepare('SELECT * FROM order_items WHERE order_id=? AND gift=1 AND gift_points>0 ORDER BY sort, id').all(orderId);
        const giftTotal = gifts.reduce((s, g) => s + (g.gift_points || 0), 0);
        if (giftTotal > 0) {
          db.prepare('UPDATE points_ledger SET reversed=1 WHERE store_id=? AND order_id=? AND reason=? AND reversed=0').run(storeId, orderId, 'exchange');
          points += giftTotal;
          db.prepare('UPDATE members SET points=? WHERE id=?').run(points, m.id);
          db.prepare(`INSERT INTO points_ledger(id,store_id,member_id,delta,reason,balance_after,order_id,gift_id,note,ref_id,reversed,at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(uid('l'), storeId, m.id, giftTotal, 'exchangeBack', points, orderId, null,
              '作废订单退回积分礼品：' + gifts.map(g => g.name).join('、'), null, 0, now);
          refunded = giftTotal;
        }
        memberMini = { id: m.id, points };
      }
    }
    audit(db, req, 'order.void', orderId, { no: order.no, voidedPoints: order.points_earned, refundedGiftPoints: refunded });
    return {
      order: orderOut(db, db.prepare('SELECT * FROM orders WHERE id=?').get(orderId)),
      member: memberMini, voidedPoints: order.points_earned, refundedPoints: refunded,
    };
  });
}

/* ---------------- 打印状态 ---------------- */
function markPrinted(db, storeId, user, orderId, body, req) {
  return tx(db, () => {
    const order = db.prepare('SELECT * FROM orders WHERE id=? AND store_id=?').get(orderId, storeId);
    if (!order) throw new ApiError(404, 40402, '订单不存在');
    if (order.status === 'void') throw new ApiError(409, 40910, '已作废订单不能标记打印');
    if (order.status === 'draft') throw new ApiError(409, 40910, '草稿不能打印，请先结算');
    const now = timeStr();
    if (order.status === 'settled') {
      db.prepare("UPDATE orders SET status='printed', printed_at=? WHERE id=?").run(now, orderId);
    }
    audit(db, req, 'order.printed', orderId, { no: order.no, device: body.device || '', copies: body.copies || 1 });
    return orderOut(db, db.prepare('SELECT * FROM orders WHERE id=?').get(orderId));
  });
}

/* ---------------- 查询 ---------------- */
function getOrder(db, storeId, id) {
  const row = db.prepare('SELECT * FROM orders WHERE id=? AND store_id=?').get(id, storeId);
  if (!row) throw new ApiError(404, 40402, '订单不存在');
  const ledger = db.prepare('SELECT * FROM points_ledger WHERE order_id=? AND store_id=? ORDER BY at, rowid').all(id, storeId).map(ledgerOut);
  const member = row.member_id ? db.prepare('SELECT * FROM members WHERE id=?').get(row.member_id) : null;
  return {
    order: orderOut(db, row),
    ledger,
    member: member ? { id: member.id, name: member.name, points: member.points, phoneMasked: memberOut(member).phoneMasked } : null,
  };
}

function listOrders(db, storeId, query) {
  const where = ['o.store_id=?'];
  const params = [storeId];
  const scope = String(query.scope || 'all');
  if (scope === 'walkin') where.push("(o.walkin_no IS NOT NULL OR o.member_id LIKE 'walkin:%')");
  else if (scope === 'member') where.push("(o.walkin_no IS NULL AND o.member_id IS NOT NULL AND o.member_id NOT LIKE 'walkin:%')");

  const today = dateStr();
  const mode = String(query.dateMode || 'all');
  if (mode === 'today') { where.push('o.date=?'); params.push(today); }
  else if (mode === 'yesterday') { where.push('o.date=?'); params.push(offsetDay(1)); }
  else if (mode === 'week') { where.push('o.date>=? AND o.date<=?'); params.push(offsetDay(6), today); }
  else if (mode === 'month') { where.push('substr(o.date,1,7)=?'); params.push(today.slice(0, 7)); }
  else if (mode === 'all') { /* 不过滤 */ }
  else if (/^\d{4}-\d{2}-\d{2}$/.test(mode)) { where.push('o.date=?'); params.push(mode); }
  else throw E.badRequest('dateMode 不合法');

  const status = query.status == null || query.status === '' ? 'active' : String(query.status);
  if (status === 'active') where.push(`o.status IN ${activeStatus}`);
  else if (status === 'all') { /* 不过滤 */ }
  else if (['draft', 'settled', 'printed', 'void'].includes(status)) { where.push('o.status=?'); params.push(status); }
  else throw E.badRequest('status 不合法');

  const q = String(query.q == null ? '' : query.q).trim();
  if (q) {
    const like = '%' + q.replace(/[%_\\]/g, m => '\\' + m) + '%';
    where.push(`(o.no LIKE ? ESCAPE '\\' OR o.walkin_no LIKE ? ESCAPE '\\' OR o.cust_name LIKE ? ESCAPE '\\' OR o.date LIKE ? ESCAPE '\\'
      OR o.member_id IN (SELECT id FROM members WHERE store_id=? AND name LIKE ? ESCAPE '\\')
      OR EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id=o.id AND oi.name LIKE ? ESCAPE '\\'))`);
    params.push(like, like, like, like, storeId, like, like);
  }
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const size = Math.min(100, Math.max(1, parseInt(query.size, 10) || 20));
  const whereSql = where.join(' AND ');
  const total = db.prepare(`SELECT COUNT(*) AS c FROM orders o WHERE ${whereSql}`).get(...params).c;
  const rows = db.prepare(`SELECT o.* FROM orders o WHERE ${whereSql} ORDER BY o.date DESC, o.created_at DESC, o.no DESC LIMIT ? OFFSET ?`)
    .all(...params, size, (page - 1) * size);
  return { items: ordersOut(db, rows), total, page, size };
}

module.exports = {
  normalizeItems, calcPreview, saveDraft, settleOrder, voidOrder, markPrinted, getOrder, listOrders,
  genWalkinNo, nextOrderNo, activeStatus, insertItems,
};
