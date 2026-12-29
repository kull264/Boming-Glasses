'use strict';
/** 纯业务规则：与前端 index.html 的 core 段保持同口径 */

/** 金额一律整数分；折扣金额四舍五入到元；实收不足 0 置 0 */
function calcOrder(items, discountRate, couponCents, agreedCents) {
  const list = Array.isArray(items) ? items : [];
  const rate = Number.isFinite(Number(discountRate)) ? Number(discountRate) : 1;
  const coupon = Math.max(0, Math.round(Number(couponCents) || 0));
  const subtotal = list.reduce((s, i) => s + Math.round(Number(i.unitPriceCents) || 0) * Math.max(0, Math.round(Number(i.qty) || 0)), 0);
  const discount = Math.min(subtotal, Math.round(subtotal * (1 - rate) / 100) * 100);
  const payable = (agreedCents !== null && agreedCents !== undefined && Number(agreedCents) >= 0)
    ? Math.max(0, Math.round(Number(agreedCents)))
    : Math.max(0, subtotal - discount - coupon);
  return { subtotalCents: subtotal, discountCents: discount, payableCents: payable, points: Math.floor(payable / 100) };
}

const RX_META = {
  sph: { min: -25, max: 25, step: 0.25, dec: 2, sign: true, label: '球镜', free: true },
  cyl: { min: -10, max: 0, step: 0.25, dec: 2, label: '柱镜', free: true },
  axis: { min: 0, max: 180, step: 1, dec: 0, int: true, label: '轴位' },
  pd: { min: 20, max: 45, step: 0.5, dec: 1, label: '瞳距' },
  ph: { min: 0, max: 50, step: 0.5, dec: 1, optional: true, label: '瞳高' },
  add: { label: '下加', free: true },
};
const RX_COLS = ['sph', 'cyl', 'axis', 'pd', 'ph', 'add'];

/** 处方逐格校验：仅轴位／瞳距／瞳高做数值核验；球镜／柱镜／下加 free 列完全自由 */
function validateRx(rx, usage) {
  const errs = [];
  const safe = rx && typeof rx === 'object' ? rx : {};
  ['od', 'os'].forEach(eye => {
    RX_COLS.forEach(k => {
      const v = (safe[eye] && safe[eye][k] != null) ? String(safe[eye][k]) : '';
      const label = RX_META[k].label;
      const key = eye + '_' + k;
      if (RX_META[k].free) return;
      if (!v) return;
      const n = parseFloat(v);
      if (isNaN(n)) { errs.push({ cell: key, msg: label + '格式错误' }); return; }
      if (n < RX_META[k].min || n > RX_META[k].max) errs.push({ cell: key, msg: label + '超出 ' + RX_META[k].min + '~' + RX_META[k].max });
      if (RX_META[k].int && !Number.isInteger(n)) errs.push({ cell: key, msg: label + '需为整数' });
      if (RX_META[k].step && Math.abs(n / RX_META[k].step - Math.round(n / RX_META[k].step)) > 1e-6) errs.push({ cell: key, msg: label + '需为 ' + RX_META[k].step + ' 的倍数' });
    });
  });
  const seen = new Set();
  return errs.filter(e => seen.has(e.cell) ? false : (seen.add(e.cell), true));
}
/** 处方归一化：只保留双眼六列字符串，不修改数值 */
function sanitizeRx(rx) {
  const out = {};
  const src = rx && typeof rx === 'object' ? rx : {};
  ['od', 'os'].forEach(eye => {
    out[eye] = {};
    const e = src[eye] && typeof src[eye] === 'object' ? src[eye] : {};
    RX_COLS.forEach(k => { out[eye][k] = e[k] == null ? '' : String(e[k]).trim().slice(0, 16); });
  });
  return out;
}

function maskPhone(p) {
  p = String(p || '');
  return p.length === 11 ? p.slice(0, 3) + '****' + p.slice(7) : (p || '未登记');
}
function normName(v) { return String(v == null ? '' : v).replace(/\s+/g, '').trim().toLowerCase(); }
/** 生日归一化：1998-06-23 / 19980623 / 1998/6/23 / 1998年6月23日 → 1998-06-23（非法返回空串） */
function normBday(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  let y, m, day;
  const mt = /^(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*日?$/.exec(s);
  if (mt) {
    y = +mt[1]; m = +mt[2]; day = +mt[3];
  } else {
    const d = s.replace(/\D/g, '');
    if (d.length !== 8) return '';
    y = +d.slice(0, 4); m = +d.slice(4, 6); day = +d.slice(6, 8);
  }
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || day < 1 || day > 31) return '';
  const dt = new Date(Date.UTC(y, m - 1, day));
  if (dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== day) return '';
  return String(y) + '-' + String(m).padStart(2, '0') + '-' + String(day).padStart(2, '0');
}
/** 手机号归一化（导入/建档通用）：剥离 =""、空格、+86、全角；返回 {phone, err} */
function normPhone(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return { phone: '', err: '' };
  if (/^\d+(?:\.\d+)?\s*[eE][+-]?\d+$/.test(s)) return { phone: '', err: '手机号被 Excel 转成了科学计数法' };
  if (s.indexOf('*') >= 0) return { phone: '', err: '手机号含 * 已脱敏' };
  s = s.replace(/^=/, '').replace(/^["'\s]+|["'\s]+$/g, '').trim();
  s = s.replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
  const digits = s.replace(/\D/g, '');
  if (!digits) {
    if (/^(无|暂无|没有|未知|空|null|none|n\/a|-|—|\/)+$/i.test(s)) return { phone: '', err: '' };
    return { phone: '', err: '手机号格式不对' };
  }
  let d = digits;
  if (d.length === 13 && d.startsWith('86')) d = d.slice(2);
  else if (d.length === 15 && d.startsWith('0086')) d = d.slice(4);
  else if (d.length === 14 && d.startsWith('086')) d = d.slice(3);
  if (!/^1\d{10}$/.test(d)) return { phone: '', err: '手机号不是 11 位' };
  return { phone: d, err: '' };
}
function excelSerialToDate(n) {
  const d = new Date(Date.UTC(1899, 11, 30) + Math.round(n) * 86400000);
  const z = x => String(x).padStart(2, '0');
  return d.getUTCFullYear() + '-' + z(d.getUTCMonth() + 1) + '-' + z(d.getUTCDate());
}
function identityCode(s) {
  let h = 7;
  for (const c of String(s || '')) h = (h * 131 + c.charCodeAt(0)) >>> 0;
  return String(h).slice(-4).padStart(4, '0');
}
const WALKIN_CUST_NAME = '一般消费';
function custDisplayName(v) { return (!v || v === '散客') ? WALKIN_CUST_NAME : String(v).trim(); }

const CATS = ['frame', 'lens', 'contact', 'accessory', 'other'];
const ORDER_STATUSES = ['draft', 'settled', 'printed', 'void'];
const LEDGER_REASONS = ['settle', 'exchange', 'exchangeBack', 'void'];
const TICKETS = ['standard', 'large', 'slim', 'label'];
const ADMIN_ONLY = new Set([
  'changePrice', 'voidOrder', 'disableMember', 'deleteMember', 'productWrite', 'giftManage',
  'staffManage', 'exportData', 'storeWrite', 'viewFullAnalytics', 'applockReset', 'importData',
]);

module.exports = {
  calcOrder, validateRx, sanitizeRx, maskPhone, normName, normBday, normPhone, excelSerialToDate,
  identityCode, custDisplayName, RX_META, RX_COLS, CATS, ORDER_STATUSES, LEDGER_REASONS, TICKETS,
  ADMIN_ONLY, WALKIN_CUST_NAME,
};
