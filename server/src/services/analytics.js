'use strict';
const { ApiError, E } = require('../lib/errors');
const { dateStr, offsetDay, daysBetween } = require('../lib/time');
const { memberOut } = require('./common');
const { birthdays } = require('./members');

const isWalkin = o => !!o.walkin_no || String(o.member_id || '').startsWith('walkin:');
const WEEK_LABELS = ['日', '一', '二', '三', '四', '五', '六'];

/** 经营看板概览：admin 全量；staff 仅本人当日开单，其余指标置 null */
function overview(db, storeId, user) {
  const today = dateStr();
  const orders = db.prepare("SELECT * FROM orders WHERE store_id=? AND status IN ('settled','printed')").all(storeId);
  const todayOrders = orders.filter(o => o.date === today);
  if (user.role !== 'admin') {
    const mine = todayOrders.filter(o => o.created_by_user_id === user.id);
    return {
      limited: true, today,
      todayCount: mine.length,
      todayCents: mine.reduce((s, o) => s + o.payable_cents, 0),
      memberTotal: null, newThisMonth: null, exchanges: null, repeatRate: null,
      todayWalkinCount: null, todayWalkinCents: null, birthdaysCount: null,
    };
  }
  const members = db.prepare("SELECT * FROM members WHERE store_id=? AND status='active'").all(storeId);
  const newThisMonth = members.filter(m => String(m.created_at || '').slice(0, 7) === today.slice(0, 7)).length;
  const exchanges = db.prepare("SELECT COUNT(*) AS c FROM points_ledger WHERE store_id=? AND reason='exchange' AND reversed=0").get(storeId).c;
  const recent = orders.filter(o => daysBetween(o.date, today) <= 90 && !isWalkin(o));
  const byMember = {};
  recent.forEach(o => { byMember[o.member_id] = (byMember[o.member_id] || 0) + 1; });
  const vals = Object.values(byMember);
  const repeatRate = vals.length ? Math.round(vals.filter(n => n >= 2).length / vals.length * 1000) / 10 : 0;
  const bd = birthdays(db, storeId, 3, user);
  return {
    limited: false, today,
    memberTotal: members.length,
    newThisMonth,
    todayCount: todayOrders.length,
    todayCents: todayOrders.reduce((s, o) => s + o.payable_cents, 0),
    todayWalkinCount: todayOrders.filter(isWalkin).length,
    todayWalkinCents: todayOrders.filter(isWalkin).reduce((s, o) => s + o.payable_cents, 0),
    exchanges,
    repeatRate,
    birthdaysCount: bd.length,
  };
}

/** 近 N 日营业额趋势（admin） */
function trend(db, storeId, user, days = 7) {
  if (user.role !== 'admin') throw E.forbidden();
  const n = Math.min(31, Math.max(1, parseInt(days, 10) || 7));
  const from = offsetDay(n - 1);
  const today = dateStr();
  const rows = db.prepare("SELECT * FROM orders WHERE store_id=? AND status IN ('settled','printed') AND date>=? AND date<=?").all(storeId, from, today);
  const week = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = offsetDay(i);
    const list = rows.filter(o => o.date === d);
    const wk = list.filter(isWalkin);
    week.push({
      date: d, cents: list.reduce((s, o) => s + o.payable_cents, 0), count: list.length,
      walkinCount: wk.length, walkinCents: wk.reduce((s, o) => s + o.payable_cents, 0),
      label: WEEK_LABELS[new Date(d + 'T00:00:00').getDay()],
    });
  }
  return {
    days: n, week,
    totalCents: week.reduce((s, d) => s + d.cents, 0),
    totalCount: week.reduce((s, d) => s + d.count, 0),
    walkinCents: week.reduce((s, d) => s + d.walkinCents, 0),
    walkinCount: week.reduce((s, d) => s + d.walkinCount, 0),
  };
}

module.exports = { overview, trend, birthdays, isWalkin };
