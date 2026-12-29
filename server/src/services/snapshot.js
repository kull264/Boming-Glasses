'use strict';
const { ApiError, E } = require('../lib/errors');
const { hashPassword, uid } = require('../lib/crypto');
const { timeStr, dateStr } = require('../lib/time');
const { CATS, LEDGER_REASONS } = require('../lib/biz');
const { tx } = require('../db/index');
const { parseJson, getSettingsRow, audit, memberOut, productOut, giftOut, orderOut, ledgerOut } = require('./common');

/** 生成与 localStorage["boming_glasses_db_v1"] 同构的整库快照 */
function snapshotOut(db, storeId) {
  const store = db.prepare('SELECT * FROM stores WHERE id=?').get(storeId);
  const s = getSettingsRow(db, storeId);
  const counters = db.prepare('SELECT * FROM store_counters WHERE store_id=?').get(storeId) || { order_no: 0, member_seq: 0 };
  const users = db.prepare('SELECT * FROM users WHERE store_id=? ORDER BY id').all(storeId);
  const staff = db.prepare('SELECT * FROM staff WHERE store_id=? ORDER BY id').all(storeId);
  const memberRows = db.prepare('SELECT * FROM members WHERE store_id=? ORDER BY rowid').all(storeId);
  const rxRows = db.prepare('SELECT * FROM member_rx WHERE store_id=? ORDER BY date DESC, rowid DESC').all(storeId);
  const rxBy = new Map();
  for (const r of rxRows) {
    if (!rxBy.has(r.member_id)) rxBy.set(r.member_id, []);
    rxBy.get(r.member_id).push({ id: r.id, date: r.date, usage: r.usage, rx: parseJson(r.rx, {}), orderId: r.order_id || null });
  }
  const members = memberRows.map(m => ({
    ...memberOut(m, { fullPhone: true }),
    prescriptions: rxBy.get(m.id) || [],
    // 兼容前端字段名
    spendCents: m.spend_cents, lastVisit: m.last_visit || '', createdAt: m.created_at,
  }));
  const orders = db.prepare('SELECT * FROM orders WHERE store_id=? ORDER BY rowid').all(storeId).map(o => {
    const out = orderOut(db, o);
    out.items = out.items.map(it => {
      const base = { cat: it.cat, name: it.name, spec: it.spec, qty: it.qty, unitPriceCents: it.unitPriceCents, amountCents: it.amountCents, productId: it.productId };
      if (it.gift) return { ...base, gift: true, giftId: it.giftId || null, giftPoints: it.giftPoints || 0 };
      return base;
    });
    return out;
  });
  const ledger = db.prepare('SELECT * FROM points_ledger WHERE store_id=? ORDER BY rowid').all(storeId).map(ledgerOut);
  const appLock = s.appLock || {};
  return {
    v: 2,
    version: s.version,
    generatedAt: timeStr(),
    store: { name: store.name, code: store.code, addr: store.addr, tel: store.tel, since: store.since },
    users: users.map(u => ({ phone: u.phone, pwd: '', role: u.role, name: u.name, on: !!u.enabled })),
    staff: staff.map(st => ({ id: st.id, name: st.name, phone: st.phone, role: st.role, orders: st.orders, on: !!st.enabled })),
    members,
    products: db.prepare('SELECT * FROM products WHERE store_id=? ORDER BY id').all(storeId).map(productOut),
    gifts: db.prepare('SELECT * FROM gifts WHERE store_id=? ORDER BY rowid').all(storeId).map(giftOut),
    orders,
    ledger,
    settings: {
      ticket: s.ticket, printerName: s.printerName, bt: s.bt, wifi: s.wifi,
      appLock: { on: !!appLock.on, code: '', auto: appLock.auto || '1 分钟', bio: !!appLock.bio, fail: Number(appLock.fail) || 0, lockedUntil: 0 },
      exportLog: s.exportLog, importLog: s.importLog,
    },
    seq: { orderNo: counters.order_no || 0, memberSeq: counters.member_seq || 0 },
  };
}

function validateSnapshot(snap) {
  if (!snap || typeof snap !== 'object' || Array.isArray(snap)) throw E.badRequest('snapshot 需为 JSON 对象');
  if (snap.v !== undefined && Number(snap.v) > 2) throw E.badRequest('不支持的库版本 v=' + snap.v);
  if (!Array.isArray(snap.members)) throw E.badRequest('snapshot.members 需为数组');
  for (const key of ['products', 'gifts', 'orders', 'ledger']) {
    if (snap[key] !== undefined && !Array.isArray(snap[key])) throw E.badRequest(`snapshot.${key} 需为数组`);
  }
  const memberIds = new Set(), memberNos = new Set();
  for (const m of snap.members) {
    if (!m || typeof m !== 'object') throw E.badRequest('会员记录格式不对');
    const id = m.id ? String(m.id) : '';
    if (!id) throw E.badRequest('会员缺少 id');
    if (memberIds.has(id)) throw E.badRequest('会员 id 重复：' + id);
    memberIds.add(id);
    const name = String(m.name || '').trim();
    if (!name) throw E.badRequest(`会员 ${id} 缺少姓名`);
    const no = String(m.no || '').trim();
    if (!no) throw E.badRequest(`会员 ${id} 缺少会员 ID（no）`);
    if (memberNos.has(no)) throw E.badRequest('会员 ID 重复：' + no);
    memberNos.add(no);
    if (!['member', 'walkin'].includes(m.type || 'member')) throw E.badRequest(`会员 ${id} 的 type 不合法`);
    if (!['active', 'disabled'].includes(m.status || 'active')) throw E.badRequest(`会员 ${id} 的 status 不合法`);
    if ((m.prescriptions || []).some(p => !p || typeof p !== 'object')) throw E.badRequest(`会员 ${id} 的处方记录格式不对`);
  }
  const orderIds = new Set(), orderNos = new Set();
  for (const o of (snap.orders || [])) {
    if (!o || typeof o !== 'object') throw E.badRequest('订单记录格式不对');
    const id = String(o.id || '');
    if (!id) throw E.badRequest('订单缺少 id');
    if (orderIds.has(id)) throw E.badRequest('订单 id 重复：' + id);
    orderIds.add(id);
    const no = String(o.no || '').trim();
    if (!no) throw E.badRequest(`订单 ${id} 缺少单号`);
    if (orderNos.has(no)) throw E.badRequest('订单号重复：' + no);
    orderNos.add(no);
    if (!['draft', 'settled', 'printed', 'void'].includes(o.status || 'settled')) throw E.badRequest(`订单 ${no} 的 status 不合法`);
    if (!Array.isArray(o.items || [])) throw E.badRequest(`订单 ${no} 的 items 需为数组`);
    for (const it of (o.items || [])) {
      if (!it || typeof it !== 'object' || !String(it.name || '').trim()) throw E.badRequest(`订单 ${no} 存在缺少名称的商品行`);
      const qty = Number(it.qty == null ? 1 : it.qty);
      if (!Number.isInteger(qty) || qty < 1) throw E.badRequest(`订单 ${no} 商品数量不合法`);
      if (!Number.isFinite(Number(it.unitPriceCents)) || Number(it.unitPriceCents) < 0) throw E.badRequest(`订单 ${no} 商品单价不合法`);
    }
  }
  for (const g of (snap.gifts || [])) {
    if (!g || typeof g !== 'object' || !String(g.name || '').trim()) throw E.badRequest('礼品记录缺少名称');
    const p = Number(g.points);
    if (!Number.isInteger(p) || p < 1 || p > 999999) throw E.badRequest(`礼品「${g.name}」所需积分需为 1~999999 的整数`);
  }
  for (const l of (snap.ledger || [])) {
    if (!l || typeof l !== 'object') throw E.badRequest('积分流水格式不对');
    if (!LEDGER_REASONS.includes(l.reason)) throw E.badRequest('积分流水 reason 不合法：' + l.reason);
    if (!memberIds.has(String(l.memberId))) throw E.badRequest('积分流水引用了不存在的会员：' + l.memberId);
  }
}

/** 用快照整体替换当前门店业务数据（不动登录账号，不动门店编码） */
function replaceStoreData(db, storeId, snap, { user, req, migrate = false } = {}) {
  validateSnapshot(snap);
  const products = snap.products || [];
  const gifts = snap.gifts || [];
  const orders = snap.orders || [];
  const ledger = snap.ledger || [];
  const now = timeStr();

  return tx(db, () => {
    const store = db.prepare('SELECT * FROM stores WHERE id=?').get(storeId);
    const curSettings = getSettingsRow(db, storeId);

    // 清空业务数据（保留 users / sessions / audit_logs）
    db.prepare('DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE store_id=?)').run(storeId);
    db.prepare('DELETE FROM points_ledger WHERE store_id=?').run(storeId);
    db.prepare('DELETE FROM orders WHERE store_id=?').run(storeId);
    db.prepare('DELETE FROM member_rx WHERE store_id=?').run(storeId);
    db.prepare('DELETE FROM members WHERE store_id=?').run(storeId);
    db.prepare('DELETE FROM products WHERE store_id=?').run(storeId);
    db.prepare('DELETE FROM gifts WHERE store_id=?').run(storeId);
    db.prepare('DELETE FROM staff WHERE store_id=?').run(storeId);

    // 门店信息（code 不可改）
    const st = snap.store && typeof snap.store === 'object' ? snap.store : null;
    if (st) {
      db.prepare('UPDATE stores SET name=?, addr=?, tel=?, since=?, updated_at=? WHERE id=?')
        .run(String(st.name || store.name).trim().slice(0, 64) || store.name, String(st.addr || '').slice(0, 128),
          String(st.tel || '').slice(0, 32), String(st.since || '').slice(0, 16), now, storeId);
    }
    // 员工（按手机号关联账号）
    for (const s of (snap.staff || [])) {
      if (!s || typeof s !== 'object') continue;
      const digits = String(s.phone || '').replace(/\D/g, '');
      const u = digits.length === 11 ? db.prepare('SELECT id FROM users WHERE phone=?').get(digits) : null;
      db.prepare('INSERT INTO staff(id,store_id,user_id,name,phone,role,orders,enabled,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(String(s.id || uid('s')), storeId, u ? u.id : null, String(s.name || '').slice(0, 32), String(s.phone || '').slice(0, 20),
          String(s.role || '店员').slice(0, 16), parseInt(s.orders, 10) || 0, s.on === false ? 0 : 1, now);
    }
    // 会员 + 处方
    const rxCount = { n: 0 };
    for (const m of snap.members) {
      const created = /^\d{4}-\d{2}-\d{2}/.test(String(m.createdAt || '')) ? String(m.createdAt).slice(0, 10) : dateStr();
      db.prepare(`INSERT INTO members(id,store_id,no,name,gender,age,phone,bday,note,tag,color,type,points,spend_cents,visits,last_visit,status,rx,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(String(m.id), storeId, String(m.no), String(m.name).trim().slice(0, 64), String(m.gender || '').slice(0, 8),
          parseInt(m.age, 10) || 0, String(m.phone || '').replace(/\D/g, '').slice(0, 11), String(m.bday || '').slice(0, 10),
          String(m.note || '').slice(0, 255), String(m.tag || '').slice(0, 16), String(m.color || '#0ea5e9').slice(0, 32),
          m.type || 'member', parseInt(m.points, 10) || 0, parseInt(m.spendCents, 10) || 0, parseInt(m.visits, 10) || 0,
          String(m.lastVisit || '').slice(0, 10), m.status || 'active', JSON.stringify(m.rx || {}), created);
      for (const p of (m.prescriptions || [])) {
        db.prepare('INSERT INTO member_rx(id,store_id,member_id,date,usage,rx,order_id,created_at) VALUES(?,?,?,?,?,?,?,?)')
          .run(String(p.id || uid('rx')), storeId, String(m.id), String(p.date || created).slice(0, 10), p.usage === 'near' ? 'near' : 'far',
            JSON.stringify(p.rx || {}), p.orderId ? String(p.orderId) : null, now);
        rxCount.n++;
      }
    }
    // 商品
    for (const p of products) {
      const pid = Number.isInteger(Number(p.id)) && Number(p.id) > 0 ? Number(p.id) : null;
      db.prepare('INSERT INTO products(id,store_id,cat,name,spec,price_cents,stock,on_sale) VALUES(?,?,?,?,?,?,?,?)')
        .run(pid, storeId, CATS.includes(p.cat) ? p.cat : 'other', String(p.name || '').trim().slice(0, 128), String(p.spec || '').slice(0, 128),
          Math.max(0, Math.round(Number(p.priceCents) || 0)), parseInt(p.stock, 10) || 0, p.on === false ? 0 : 1);
    }
    // 礼品
    for (const g of gifts) {
      db.prepare('INSERT INTO gifts(id,store_id,name,points,note,emoji,bg) VALUES(?,?,?,?,?,?,?)')
        .run(String(g.id || uid('g')), storeId, String(g.name).trim().slice(0, 128), Number(g.points),
          String(g.note || '').slice(0, 128), String(g.emoji || '🎁').slice(0, 16), String(g.bg || '#fffbeb').slice(0, 32));
    }
    // 订单 + 明细
    let itemCount = 0, maxNo = 0;
    for (const o of orders) {
      const no = String(o.no).trim();
      if (/^\d+$/.test(no)) maxNo = Math.max(maxNo, parseInt(no, 10));
      db.prepare(`INSERT INTO orders(id,store_id,no,walkin_no,member_id,cust_name,date,usage,rx,subtotal_cents,discount_rate,discount_cents,
          coupon_cents,payable_cents,points_earned,status,created_by,created_by_user_id,agreed,agreed_reason,created_at,settled_at,printed_at,voided_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(String(o.id), storeId, no, o.walkinNo || null, o.memberId || null, String(o.custName || '').slice(0, 64),
          /^\d{4}-\d{2}-\d{2}$/.test(String(o.date || '')) ? o.date : dateStr(), o.usage === 'near' ? 'near' : 'far',
          JSON.stringify(o.rx || {}), parseInt(o.subtotalCents, 10) || 0, Number(o.discountRate == null ? 1 : o.discountRate),
          parseInt(o.discountCents, 10) || 0, parseInt(o.couponCents, 10) || 0, parseInt(o.payableCents, 10) || 0,
          parseInt(o.pointsEarned, 10) || 0, o.status || 'settled', String(o.createdBy || 'admin').slice(0, 16), null,
          o.agreed ? 1 : 0, String(o.agreedReason || '').slice(0, 128), String(o.createdAt || now).slice(0, 19),
          o.settledAt || null, o.printedAt || null, o.voidedAt || null);
      (o.items || []).forEach((it, i) => {
        const qty = Number(it.qty == null ? 1 : it.qty);
        const unit = Math.round(Number(it.unitPriceCents) || 0);
        db.prepare(`INSERT INTO order_items(order_id,cat,name,spec,qty,unit_price_cents,amount_cents,product_id,gift,gift_id,gift_points,sort)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(String(o.id), CATS.includes(it.cat) ? it.cat : 'other', String(it.name).trim().slice(0, 128), String(it.spec || '').slice(0, 128),
            qty, unit, unit * qty, it.productId == null ? null : Number(it.productId) || null,
            it.gift ? 1 : 0, it.giftId || null, it.giftPoints ? parseInt(it.giftPoints, 10) || 0 : 0, i);
        itemCount++;
      });
    }
    // 积分流水
    for (const l of ledger) {
      db.prepare(`INSERT INTO points_ledger(id,store_id,member_id,delta,reason,balance_after,order_id,gift_id,note,ref_id,reversed,at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(String(l.id || uid('l')), storeId, String(l.memberId), parseInt(l.delta, 10) || 0, l.reason,
          parseInt(l.balanceAfter, 10) || 0, l.orderId || null, l.giftId || null, String(l.note || '').slice(0, 128),
          l.refId || null, l.reversed ? 1 : 0, String(l.at || now).slice(0, 19));
    }
    // 设置（保留账号与门店编码）
    const curLock = (curSettings && curSettings.appLock) || {};
    const snapSettings = (snap.settings && typeof snap.settings === 'object') ? snap.settings : {};
    let nextLock = { on: !!curLock.on, codeHash: curLock.codeHash || null, auto: curLock.auto || '1 分钟', bio: curLock.bio !== false, fail: 0, lockedUntil: null };
    if (snapSettings.appLock && typeof snapSettings.appLock === 'object') {
      const al = snapSettings.appLock;
      if (al.on) {
        const code = String(al.code || '').trim();
        if (/^\d{4,6}$/.test(code)) nextLock.codeHash = hashPassword(code);
        else if (!nextLock.codeHash) throw E.badRequest('应用锁开启需要提供 4~6 位数字密码');
        nextLock.on = true;
      } else nextLock = { on: false, codeHash: null, auto: al.auto || '1 分钟', bio: al.bio !== false, fail: 0, lockedUntil: null };
    }
    const version = ((curSettings && curSettings.version) || 1) + 1;
    const ticket = snapSettings.ticket && ['standard', 'large', 'slim', 'label'].includes(snapSettings.ticket) ? snapSettings.ticket : (curSettings ? curSettings.ticket : 'standard');
    const printerName = String(snapSettings.printerName == null ? (curSettings ? curSettings.printerName : '') : snapSettings.printerName).slice(0, 64);
    const bt = (snapSettings.bt && typeof snapSettings.bt === 'object') ? { on: !!snapSettings.bt.on, dev: String(snapSettings.bt.dev || '').slice(0, 64), mac: String(snapSettings.bt.mac || '').slice(0, 32) } : ((curSettings && curSettings.bt) || {});
    const wifi = (snapSettings.wifi && typeof snapSettings.wifi === 'object') ? { on: !!snapSettings.wifi.on, dev: String(snapSettings.wifi.dev || '').slice(0, 64) } : ((curSettings && curSettings.wifi) || {});
    const exportLog = Array.isArray(snapSettings.exportLog) ? snapSettings.exportLog.slice(-200) : ((curSettings && curSettings.exportLog) || []);
    const importLog = Array.isArray(snapSettings.importLog) ? snapSettings.importLog.slice(-200) : ((curSettings && curSettings.importLog) || []);
    db.prepare(`UPDATE settings SET ticket=?, printer_name=?, bt=?, wifi=?, app_lock=?, export_log=?, import_log=?, version=?, updated_at=? WHERE store_id=?`)
      .run(ticket, printerName, JSON.stringify(bt), JSON.stringify(wifi), JSON.stringify(nextLock), JSON.stringify(exportLog), JSON.stringify(importLog), version, now, storeId);
    // 编号序列
    const seqNo = Math.max(parseInt(snap.seq && snap.seq.orderNo, 10) || 0, maxNo);
    const memberSeq = parseInt(snap.seq && snap.seq.memberSeq, 10) || 0;
    const cnt = db.prepare('SELECT 1 FROM store_counters WHERE store_id=?').get(storeId);
    if (cnt) db.prepare('UPDATE store_counters SET order_no=?, member_seq=? WHERE store_id=?').run(seqNo, memberSeq, storeId);
    else db.prepare('INSERT INTO store_counters(store_id,order_no,member_seq) VALUES(?,?,?)').run(storeId, seqNo, memberSeq);

    // 对账
    const membersPointsSum = snap.members.reduce((s, m) => s + (parseInt(m.points, 10) || 0), 0);
    const ledgerNetSum = ledger.reduce((s, l) => s + (parseInt(l.delta, 10) || 0), 0);
    const orderPayableSum = orders.filter(o => o.status === 'settled' || o.status === 'printed').reduce((s, o) => s + (parseInt(o.payableCents, 10) || 0), 0);
    const report = {
      storeCode: store.code, members: snap.members.length, prescriptions: rxCount.n, products: products.length,
      gifts: gifts.length, orders: orders.length, orderItems: itemCount, ledger: ledger.length,
      membersPointsSum, ledgerNetSum, pointsConsistent: membersPointsSum === ledgerNetSum,
      orderPayableSum, version,
    };
    audit(db, req, migrate ? 'migrate.snapshot' : 'sync.put', String(storeId), report);
    return { report, version };
  });
}

module.exports = { snapshotOut, validateSnapshot, replaceStoreData };
