'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { hashPassword, uid } = require('../lib/crypto');
const { timeStr } = require('../lib/time');
const { buildSeed } = require('./seed');

const SCHEMA = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');

/** 打开数据库（文件或 :memory:），执行建表与首次种子数据 */
function openDb(file, { seed = true } = {}) {
  if (file && file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file || ':memory:');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  const meta = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
  if (!meta) db.prepare("INSERT INTO meta(key,value) VALUES('schema_version','1')").run();
  const storeCount = db.prepare('SELECT COUNT(*) AS c FROM stores').get().c;
  if (!storeCount && seed) seedDatabase(db);
  return db;
}

/** 在事务内执行同步函数；异常回滚并继续抛出 */
function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
}

function seedDatabase(db) {
  const s = buildSeed();
  const now = timeStr();
  tx(db, () => {
    const storeId = Number(db.prepare('INSERT INTO stores(code,name,addr,tel,since,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
      .run(s.store.code, s.store.name, s.store.addr, s.store.tel, s.store.since, now, now).lastInsertRowid);

    const userPhones = new Map();
    for (const u of s.users) {
      const id = Number(db.prepare('INSERT INTO users(store_id,phone,password_hash,role,name,enabled,created_at) VALUES(?,?,?,?,?,?,?)')
        .run(storeId, u.phone, hashPassword(u.pwd), u.role, u.name, u.enabled, now).lastInsertRowid);
      userPhones.set(u.phone, id);
    }
    for (const st of s.staff) {
      db.prepare('INSERT INTO staff(id,store_id,user_id,name,phone,role,orders,enabled,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(st.id, storeId, userPhones.get(st.userPhone) || null, st.name, st.phone, st.role, st.orders, st.enabled, now);
    }

    for (const m of s.members) {
      db.prepare(`INSERT INTO members(id,store_id,no,name,gender,age,phone,bday,note,tag,color,type,points,spend_cents,visits,last_visit,status,rx,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(m.id, storeId, m.no, m.name, m.gender || '', m.age || 0, m.phone || '', m.bday || '', m.note || '', m.tag || '',
          m.color || '#0ea5e9', m.type || 'member', m.points || 0, m.spendCents || 0, m.visits || 0, m.lastVisit || '',
          m.status || 'active', JSON.stringify(m.rx || {}), m.createdAt || now.slice(0, 10));
      for (const p of m.prescriptions || []) {
        db.prepare('INSERT INTO member_rx(id,store_id,member_id,date,usage,rx,order_id,created_at) VALUES(?,?,?,?,?,?,?,?)')
          .run(p.id || uid('rx'), storeId, m.id, p.date, p.usage || 'far', JSON.stringify(p.rx || {}), p.orderId || null, now);
      }
    }

    for (const p of s.products) {
      const pid = Number(db.prepare('INSERT INTO products(store_id,cat,name,spec,price_cents,stock,on_sale) VALUES(?,?,?,?,?,?,?)')
        .run(storeId, p.cat, p.name, p.spec, p.priceCents, p.stock, p.on ? 1 : 0).lastInsertRowid);
      p._id = pid; // 种子商品 id 从 1 连续递增
    }
    for (const g of s.gifts) {
      db.prepare('INSERT INTO gifts(id,store_id,name,points,note,emoji,bg) VALUES(?,?,?,?,?,?,?)')
        .run(g.id, storeId, g.name, g.points, g.note || '', g.emoji || '🎁', g.bg || '#fffbeb');
    }
    for (const o of s.orders) {
      db.prepare(`INSERT INTO orders(id,store_id,no,walkin_no,member_id,cust_name,date,usage,rx,subtotal_cents,discount_rate,discount_cents,
          coupon_cents,payable_cents,points_earned,status,created_by,created_by_user_id,agreed,agreed_reason,created_at,settled_at,printed_at,voided_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(o.id, storeId, o.no, o.walkinNo || null, o.memberId, o.custName || '', o.date, o.usage || 'far', JSON.stringify(o.rx || {}),
          o.subtotalCents, o.discountRate, o.discountCents, o.couponCents, o.payableCents, o.pointsEarned, o.status,
          o.createdBy, o.createdByUserId || null, o.agreed ? 1 : 0, o.agreedReason || '', o.createdAt, o.settledAt || null,
          o.printedAt || null, o.voidedAt || null);
      (o.items || []).forEach((it, i) => {
        db.prepare(`INSERT INTO order_items(order_id,cat,name,spec,qty,unit_price_cents,amount_cents,product_id,gift,gift_id,gift_points,sort)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(o.id, it.cat || 'other', it.name, it.spec || '', it.qty, it.unitPriceCents, it.amountCents || it.unitPriceCents * it.qty,
            it.productId || null, it.gift ? 1 : 0, it.giftId || null, it.giftPoints || 0, i);
      });
    }
    for (const l of s.ledger) {
      db.prepare(`INSERT INTO points_ledger(id,store_id,member_id,delta,reason,balance_after,order_id,gift_id,note,ref_id,reversed,at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(l.id, storeId, l.memberId, l.delta, l.reason, l.balanceAfter, l.orderId || null, l.giftId || null,
          l.note || '', l.refId || null, l.reversed ? 1 : 0, l.at);
    }
    db.prepare(`INSERT INTO settings(store_id,ticket,printer_name,bt,wifi,app_lock,export_log,import_log,version,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run(storeId, s.settings.ticket, s.settings.printerName, JSON.stringify(s.settings.bt), JSON.stringify(s.settings.wifi),
        JSON.stringify(s.settings.appLock), JSON.stringify(s.settings.exportLog), JSON.stringify(s.settings.importLog), 1, now);
    db.prepare('INSERT INTO store_counters(store_id,order_no,member_seq) VALUES(?,?,?)')
      .run(storeId, s.counters.orderNo, s.counters.memberSeq);
  });
}

module.exports = { openDb, tx, seedDatabase, SCHEMA };
