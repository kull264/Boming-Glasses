'use strict';
const { E } = require('../lib/errors');
const { dateStr, timeStr, compactDate } = require('../lib/time');
const { maskPhone } = require('../lib/biz');
const { tx } = require('../db/index');
const { parseJson, audit } = require('./common');
const { appendSettingLog } = require('./catalog');

const STATUS_ZH = { draft: '草稿', settled: '已结算', printed: '已打印', void: '已作废' };
const TYPE_ZH = { member: '会员', walkin: '散客' };
const isWalkin = o => !!o.walkinNo || String(o.memberId || '').startsWith('walkin:');

function csvCell(v) {
  const s = String(v == null ? '' : v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function yuan(cents) { return (Number(cents || 0) / 100).toFixed(2); }
function xmlEsc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function sheetXml(name, rows) {
  return `<Worksheet ss:Name="${xmlEsc(name).slice(0, 31)}"><Table>` +
    rows.map(r => '<Row>' + r.map(c => `<Cell><Data ss:Type="String">${xmlEsc(c)}</Data></Cell>`).join('') + '</Row>').join('') +
    '</Table></Worksheet>';
}
function workbookXml(sheets) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n<?mso-application progid="Excel.Sheet"?>\n' +
    '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:o="urn:schemas-microsoft-com:office:office" ' +
    'xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">' +
    sheets.map(s => sheetXml(s.name, s.rows)).join('') + '</Workbook>';
}
function csvText(rows) {
  return '\uFEFF' + rows.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

function collect(db, storeId) {
  const members = db.prepare('SELECT * FROM members WHERE store_id=? ORDER BY created_at, no').all(storeId);
  const memberName = new Map(members.map(m => [m.id, m.name]));
  const orders = db.prepare("SELECT * FROM orders WHERE store_id=? AND status IN ('settled','printed','void') ORDER BY date, created_at, no").all(storeId);

  const memberRows = [['姓名', '性别', '年龄', '手机号', '生日', '备注', '会员ID', '类型', '积分', '累计消费', '到店次数', '最近到店', '状态']];
  for (const m of members) {
    memberRows.push([
      m.name, m.gender || '', m.age || 0, m.phone || '', m.bday || '', m.note || '', m.no,
      TYPE_ZH[m.type] || m.type, m.points || 0, yuan(m.spend_cents), m.visits || 0, m.last_visit || '',
      m.status === 'disabled' ? '停用' : '正常',
    ]);
  }
  const rxRows = [['单号', '日期', '会员', 'R球镜', 'R柱镜', 'R轴位', 'L球镜', 'L柱镜', 'L轴位', '原价', '折扣', '优惠', '实收', '积分', '状态']];
  for (const o of orders) {
    const rx = parseJson(o.rx, {});
    const od = rx.od || {}, os = rx.os || {};
    let cust;
    if (memberName.has(o.member_id)) cust = memberName.get(o.member_id);
    else if (isWalkin(o)) cust = ((o.cust_name || '一般消费') + (o.walkin_no ? ' ' + o.walkin_no : ''));
    else cust = o.cust_name || '';
    rxRows.push([
      o.no, o.date, cust, od.sph || '', od.cyl || '', od.axis || '', os.sph || '', os.cyl || '', os.axis || '',
      yuan(o.subtotal_cents), yuan(o.discount_cents + o.coupon_cents), yuan(o.coupon_cents), yuan(o.payable_cents),
      o.points_earned || 0, STATUS_ZH[o.status] || o.status,
    ]);
  }
  return { members, orders, memberRows, rxRows };
}

/** 导出会员 / 订单处方 / 全量；CSV 带 BOM+CRLF，或 SpreadsheetML .xls */
function exportData(db, storeId, user, query, req) {
  const scope = String(query.scope || 'member');
  if (!['member', 'rx', 'all'].includes(scope)) throw E.badRequest('scope 需为 member / rx / all');
  const format = String(query.format || 'csv').toLowerCase();
  if (!['csv', 'xls'].includes(format)) throw E.badRequest('format 需为 csv / xls');
  const mask = query.mask === undefined || query.mask === '' ? true : !(String(query.mask) === 'false' || String(query.mask) === '0');
  const { memberRows, rxRows, members, orders } = collect(db, storeId);
  // 先把已收集的行按脱敏要求改写手机号列（会员清单第 4 列）
  const mRows = memberRows.map((r, i) => {
    if (!i) return r;
    const m = members[i - 1];
    const phone = m.phone || '';
    const row = r.slice();
    if (mask) {
      row[3] = phone ? maskPhone(phone) : '';
      // 会员ID 形如「手机号+建档日」：脱敏时同步打码，避免从会员ID 反推完整手机号
      if (phone.length === 11 && String(m.no || '').startsWith(phone)) row[6] = maskPhone(phone) + String(m.no).slice(11);
    } else row[3] = phone;
    return row;
  });

  let sheets, rows, body, base;
  if (scope === 'member') { sheets = [{ name: '会员清单', rows: mRows }]; rows = memberRows.length - 1; base = '会员清单'; }
  else if (scope === 'rx') { sheets = [{ name: '处方订单', rows: rxRows }]; rows = rxRows.length - 1; base = '处方订单'; }
  else {
    sheets = [{ name: '会员清单', rows: mRows }, { name: '处方订单', rows: rxRows }];
    rows = (memberRows.length - 1) + (rxRows.length - 1); base = '经营数据';
  }
  if (format === 'csv') {
    const lines = [];
    sheets.forEach((s, i) => { if (i) lines.push([]); s.rows.forEach(r => lines.push(r)); });
    body = Buffer.from(csvText(lines), 'utf8');
  } else {
    body = Buffer.from(workbookXml(sheets), 'utf8');
  }
  const filename = `${base}_${compactDate()}${format === 'csv' ? '.csv' : '.xls'}`;
  const logEntry = { at: timeStr(), scope, fmt: format, mask, app: true, rows, user: user.name };
  tx(db, () => {
    appendSettingLog(db, storeId, 'exportLog', logEntry);
    audit(db, req, 'export.data', scope, logEntry);
  });
  return {
    filename, body, rows, scope, format, mask, memberCount: members.length, orderCount: orders.length,
    contentType: format === 'csv' ? 'text/csv; charset=utf-8' : 'application/vnd.ms-excel; charset=utf-8',
  };
}

module.exports = { exportData, csvCell, csvText, workbookXml, yuan };
