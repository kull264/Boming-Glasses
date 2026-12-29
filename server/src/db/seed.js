'use strict';
const { dateStr, timeStr } = require('../lib/time');
const { calcOrder, normName, normBday, identityCode, WALKIN_CUST_NAME } = require('../lib/biz');

/** 生成与前端 seedDB 同构的演示数据（积分流水齐全，便于对账） */
function buildSeed() {
  const now = new Date();
  const today = dateStr(now);
  const offsetDay = n => { const d = new Date(now.getFullYear(), now.getMonth(), now.getDate()); d.setDate(d.getDate() - n); return dateStr(d); };

  const store = { code: 'GD-SZ-0042', name: '明视眼镜店', addr: '深圳市南山区科苑路 8 号', tel: '0755-8888 0042', since: '2023-04' };

  const products = [
    { cat: 'frame', name: '金属半框 · 枪色', spec: '52□18-145', priceCents: 19800, stock: 12, on: true },
    { cat: 'frame', name: 'TR90 全框 · 哑黑', spec: '50□19-142', priceCents: 26800, stock: 8, on: true },
    { cat: 'frame', name: '钛合金 细边 · 银', spec: '54□17-148', priceCents: 39800, stock: 3, on: true },
    { cat: 'lens', name: '1.67 非球面 · 防蓝光', spec: '单光 / 绿膜', priceCents: 19800, stock: 40, on: true },
    { cat: 'lens', name: '1.60 单光 · 抗疲劳', spec: '单光 / 蓝膜', priceCents: 32800, stock: 26, on: true },
    { cat: 'contact', name: '日抛隐形 30 片', spec: '-3.00 / 基弧 8.6', priceCents: 12900, stock: 15, on: true },
    { cat: 'accessory', name: '镜片清洁液 60ml', spec: '含超细纤维布', priceCents: 2900, stock: 60, on: true },
  ];

  const baseRx = (a, b, c, d, e, f, g, h) => ({
    od: { sph: a, cyl: b, axis: c, pd: d, ph: '', add: '' },
    os: { sph: e, cyl: f, axis: g, pd: h, ph: '', add: '' },
  });
  const members = [
    { id: 'm1', name: '陈雨桐', gender: '女', age: 28, tag: 'VIP', color: '#ec4899', phone: '13884719265', bday: '1998-06-23', note: '对金属过敏 · 学生', type: 'member', rx: baseRx('-1.00', '-0.50', '65', '32.0', '-1.25', '-0.75', '70', '32.5') },
    { id: 'm2', name: '林书远', gender: '男', age: 34, tag: '', color: '#0ea5e9', phone: '13902557788', bday: '1992-03-14', note: '长期隐形 + 框架交替', type: 'member', rx: baseRx('-2.25', '-0.50', '90', '33.0', '-2.00', '-0.75', '95', '33.5') },
    { id: 'm3', name: '赵敏华', gender: '女', age: 52, tag: '老花', color: '#f59e0b', phone: '13711224455', bday: '1974-12-19', note: '看近为主 · 需渐进', type: 'member', rx: baseRx('+1.50', '-0.25', '15', '31.5', '+1.75', '-0.25', '20', '32.0') },
    { id: 'm4', name: '周予安', gender: '男', age: 19, tag: '学生', color: '#8b5cf6', phone: '13566778899', bday: '2007-09-02', note: '高度近视 · 半年复查', type: 'member', rx: baseRx('-3.50', '-0.75', '170', '30.5', '-3.75', '-0.50', '175', '31.0') },
    { id: 'm5', name: '吴太太', gender: '女', age: 45, tag: '散客', color: '#64748b', phone: '', bday: '', note: '未留手机号', type: 'walkin', rx: baseRx('-0.75', '0.00', '', '31.0', '-0.75', '0.00', '', '31.5') },
    { id: 'm6', name: '程先生', gender: '男', age: 38, tag: '散客', color: '#94a3b8', phone: '', bday: '', note: '路过客 · 未建档', type: 'walkin', rx: baseRx('-1.50', '-0.25', '80', '32.0', '-1.25', '-0.25', '85', '32.5') },
    { id: 'm7', name: '许文清', gender: '女', age: 31, tag: '', color: '#14b8a6', phone: '13600112233', bday: '1995-12-28', note: '90 天未到店 · 可回访', type: 'member', rx: baseRx('-2.00', '-0.50', '75', '32.5', '-2.25', '-0.50', '80', '33.0') },
  ];

  const counters = { orderNo: 232, memberSeq: 8 };
  members.forEach((m, i) => {
    Object.assign(m, {
      no: m.phone ? m.phone + '20230401' : 'WK' + String(10000001 + i),
      points: 0, spendCents: 0, visits: 0, lastVisit: '', status: 'active',
      prescriptions: [], createdAt: '2023-04-01',
    });
  });
  const orders = [];
  let no = counters.orderNo;
  const plan = [
    [0, 'm1', 0.85, 3000, 'printed'], [0, 'm2', 1, 0, 'settled'], [1, 'm3', 0.9, 0, 'printed'],
    [1, 'm4', 1, 2000, 'settled'], [2, 'm1', 0.85, 3000, 'printed'], [2, 'm7', 1, 0, 'settled'],
    [3, 'm2', 0.9, 1000, 'printed'], [3, 'm5', 1, 0, 'settled'], [4, 'm6', 1, 0, 'printed'],
    [4, 'm3', 0.85, 0, 'settled'], [5, 'm4', 1, 0, 'printed'], [5, 'm2', 0.8, 0, 'settled'],
    [6, 'm1', 1, 0, 'printed'], [6, 'm7', 0.85, 0, 'settled'], [9, 'm3', 1, 0, 'printed'],
    [23, 'm2', 0.9, 0, 'printed'], [61, 'm4', 1, 0, 'settled'], [140, 'm7', 1, 0, 'printed'],
    [200, 'm1', 1, 0, 'printed'], [96, 'm6', 1, 0, 'settled'],
  ];
  plan.forEach(([off, mid, dr, cp, st], idx) => {
    const m = members.find(x => x.id === mid);
    const frame = products[idx % 3], lens = products[3 + (idx % 2)];
    const items = [
      { cat: 'frame', name: frame.name, spec: frame.spec, qty: 1, unitPriceCents: frame.priceCents, amountCents: frame.priceCents, productId: idx % 3 + 1 },
      { cat: 'lens', name: lens.name, spec: lens.spec, qty: 1, unitPriceCents: lens.priceCents, amountCents: lens.priceCents, productId: 3 + (idx % 2) + 1 },
    ];
    const c = calcOrder(items, dr, cp, null);
    const d = offsetDay(off);
    const o = {
      id: 'o' + (idx + 1), no: String(++no).padStart(6, '0'), memberId: mid,
      walkinNo: m.type === 'walkin' ? 'WK' + d.replace(/-/g, '') + '-10200' + String(idx + 1).padStart(2, '0') : null,
      custName: m.name, date: d, usage: 'far', rx: JSON.parse(JSON.stringify(m.rx)), items,
      subtotalCents: c.subtotalCents, discountRate: dr, discountCents: c.discountCents, couponCents: cp,
      payableCents: c.payableCents, pointsEarned: c.points, status: st,
      createdBy: idx % 3 === 0 ? 'staff' : 'admin', createdAt: d + ' 10:20:00',
      settledAt: d + ' 10:21:00', printedAt: st === 'printed' ? d + ' 10:22:00' : null, voidedAt: null,
      agreed: false, agreedReason: '', createdByUserId: idx % 3 === 0 ? 2 : 1,
    };
    orders.push(o);
    m.visits++; m.spendCents += c.payableCents; m.points += c.points;
    if (!m.lastVisit || d > m.lastVisit) m.lastVisit = d;
    if (idx % 2 === 0) m.prescriptions.push({ id: 'rx' + o.id, date: d, usage: 'far', rx: JSON.parse(JSON.stringify(m.rx)), orderId: o.id });
  });
  members.forEach(m => {
    if (!m.prescriptions.length) m.prescriptions.push({ id: 'rxseed' + m.id, date: offsetDay(180), usage: 'far', rx: JSON.parse(JSON.stringify(m.rx)), orderId: null });
    m.prescriptions.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  });

  // 积分流水：按会员、时间升序生成 settle 记录，balance_after 与 members.points 对账一致
  const ledger = [];
  members.forEach(m => {
    let bal = 0;
    orders.filter(o => o.memberId === m.id && (o.status === 'settled' || o.status === 'printed'))
      .sort((a, b) => (a.date + a.createdAt).localeCompare(b.date + b.createdAt))
      .forEach((o, i) => {
        bal += o.pointsEarned;
        ledger.push({ id: 'l' + m.id + '_' + (i + 1), memberId: m.id, delta: o.pointsEarned, reason: 'settle', balanceAfter: bal, orderId: o.id, at: o.createdAt, giftId: null, note: '', refId: null, reversed: false });
      });
  });

  return {
    store,
    users: [
      { phone: '13884719265', pwd: 'bm123456', role: 'admin', name: '店主', enabled: 1 },
      { phone: '13900001111', pwd: 'bm123456', role: 'staff', name: '李小雨', enabled: 1 },
    ],
    staff: [{ id: 's1', name: '李小雨', phone: '139 0000 1111', role: '店员', orders: 23, enabled: 1, userPhone: '13900001111' }],
    members, products, orders, ledger,
    gifts: [
      { id: 'g1', name: '镜片清洁液', points: 200, emoji: '🧼', bg: '#fffbeb', note: '' },
      { id: 'g2', name: '眼镜盒（限量）', points: 500, emoji: '👓', bg: '#eff6ff', note: '限量' },
      { id: 'g3', name: '免费维修调整', points: 100, emoji: '🔧', bg: 'var(--em50)', note: '' },
    ],
    settings: {
      ticket: 'standard', printerName: 'CP-58 热敏 · 58mm',
      bt: { on: false, dev: '', mac: '' }, wifi: { on: false, dev: '' },
      appLock: { on: false, codeHash: null, auto: '1 分钟', bio: true, fail: 0, lockedUntil: null },
      exportLog: [], importLog: [],
    },
    counters: { orderNo: no, memberSeq: counters.memberSeq },
  };
}

module.exports = { buildSeed };
