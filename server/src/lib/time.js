'use strict';
const z = n => String(n).padStart(2, '0');

function dateStr(d = new Date()) {
  return d.getFullYear() + '-' + z(d.getMonth() + 1) + '-' + z(d.getDate());
}
function timeStr(d = new Date()) {
  return dateStr(d) + ' ' + z(d.getHours()) + ':' + z(d.getMinutes()) + ':' + z(d.getSeconds());
}
function compactDate(d = new Date()) {
  return dateStr(d).replace(/-/g, '');
}
function offsetDay(n, base = new Date()) {
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate());
  d.setDate(d.getDate() - n);
  return dateStr(d);
}
function daysBetween(a, b) {
  return Math.round((new Date(b + 'T00:00:00') - new Date(a + 'T00:00:00')) / 86400000);
}
function addMinutes(d, mins) {
  return new Date(d.getTime() + mins * 60000);
}
/** 解析 'YYYY-MM-DD HH:mm:ss'（本地时区） */
function parseTime(s) {
  if (!s) return null;
  const d = new Date(String(s).replace(' ', 'T'));
  return isNaN(+d) ? null : d;
}

module.exports = { dateStr, timeStr, compactDate, offsetDay, daysBetween, addMinutes, parseTime };
