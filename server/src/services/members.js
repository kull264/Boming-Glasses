'use strict';
const { ApiError, E } = require('../lib/errors');
const { uid } = require('../lib/crypto');
const { dateStr, timeStr, compactDate, offsetDay, daysBetween } = require('../lib/time');
const { normName, normBday, normPhone, excelSerialToDate, identityCode, sanitizeRx, validateRx } = require('../lib/biz');
const { tx } = require('../db/index');
const { memberOut, rxOut, ledgerOut, parseJson, audit } = require('./common');

function likeArg(q) {
  return '%' + String(q).replace(/[%_\\]/g, m => '\\' + m) + '%';
}

/** 会员 ID：有手机号 = 手机号+建档日；无手机号 = M+生日+姓名码（冲突追加序号） */
function genMemberNo(db, phone, name, bday) {
  let base;
  if (phone) base = phone + compactDate();
  else base = 'M' + (normBday(bday) || compactDate()).replace(/-/g, '') + identityCode(normName(name) || 'X');
  let no = base, i = 1;
  while (db.prepare('SELECT 1 FROM members WHERE no=?').get(no)) {
    no = base + String(i).padStart(2, '0');
    i++;
  }
  return no;
}

/** 字段校验：partial=true 用于 PATCH，仅处理出现的字段 */
function validateMemberFields(body, { partial = false } = {}) {
  const out = {};
  if (!partial || body.name !== undefined) {
    const name = String(body.name == null ? '' : body.name).replace(/\s+/g, ' ').trim();
    if (!name) throw E.badRequest('姓名必填');
    if (name.length > 64) throw E.badRequest('姓名过长（最多 64 字）');
    out.name = name;
  }
  if (body.phone !== undefined) {
    const raw = String(body.phone == null ? '' : body.phone).trim();
    if (raw) {
      const r = normPhone(raw);
      if (r.err || !r.phone) throw E.badRequest(r.err || '手机号格式不对');
      out.phone = r.phone;
    } else out.phone = '';
  }
  if (body.gender !== undefined) {
    const g = String(body.gender == null ? '' : body.gender).trim();
    out.gender = /^男|^male$|^m$/i.test(g) ? '男' : (/^女|^female$|^f$/i.test(g) ? '女' : '');
  }
  if (body.age !== undefined) {
    const age = parseInt(body.age, 10);
    out.age = (isNaN(age) || age < 0 || age > 150) ? 0 : age;
  }
  if (body.bday !== undefined) {
    const raw = String(body.bday == null ? '' : body.bday).trim();
    if (raw) {
      let b = normBday(raw);
      if (!b && /^\d{5}(?:\.\d+)?$/.test(raw) && +raw > 20000 && +raw < 80000) b = excelSerialToDate(parseFloat(raw));
      if (!b) throw E.badRequest('生日格式不对，应为 YYYY-MM-DD');
      out.bday = b;
    } else out.bday = '';
  }
  if (body.note !== undefined) out.note = String(body.note == null ? '' : body.note).replace(/\s+/g, ' ').trim().slice(0, 255);
  if (body.tag !== undefined) out.tag = String(body.tag == null ? '' : body.tag).trim().slice(0, 16);
  if (body.color !== undefined) out.color = String(body.color == null ? '' : body.color).trim().slice(0, 32) || '#0ea5e9';
  return out;
}

function memberRow(db, storeId, id) {
  return db.prepare('SELECT * FROM members WHERE id=? AND store_id=?').get(id, storeId);
}

function prescriptionsOf(db, memberId) {
  return db.prepare('SELECT * FROM member_rx WHERE member_id=? ORDER BY date DESC, created_at DESC, rowid DESC').all(memberId).map(rxOut);
}

function listMembers(db, storeId, query, user) {
  const where = ['m.store_id=?'];
  const params = [storeId];
  const status = query.status === undefined || query.status === '' ? 'active' : String(query.status);
  if (status !== 'all') { where.push('m.status=?'); params.push(status); }

  const f = String(query.filter == null ? '全部' : query.filter).trim();
  if (['会员', 'member'].includes(f)) where.push("m.type='member'");
  else if (['散客', 'walkin'].includes(f)) where.push("m.type='walkin'");
  else if (f === 'VIP') where.push("m.tag='VIP'");
  else if (['本月生日', 'birthday'].includes(f)) { where.push('substr(m.bday,6,2)=?'); params.push(dateStr().slice(5, 7)); }
  else if (['90 天未到店', '90天未到店', 'inactive'].includes(f)) { where.push("(m.last_visit='' OR m.last_visit < ?)"); params.push(offsetDay(90)); }

  const q = String(query.q == null ? '' : query.q).trim();
  if (q) {
    const like = likeArg(q);
    const parts = ["m.name LIKE ? ESCAPE '\\'", "m.phone LIKE ? ESCAPE '\\'", "m.no LIKE ? ESCAPE '\\'"];
    params.push(like, like, like);
    const digits = q.replace(/\D/g, '');
    if (digits && digits !== q) { parts.push("m.phone LIKE ? ESCAPE '\\'"); params.push(likeArg(digits)); }
    where.push('(' + parts.join(' OR ') + ')');
  }

  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const size = Math.min(100, Math.max(1, parseInt(query.size, 10) || 20));
  const whereSql = where.join(' AND ');
  const total = db.prepare(`SELECT COUNT(*) AS c FROM members m WHERE ${whereSql}`).get(...params).c;
  const rows = db.prepare(`SELECT m.* FROM members m WHERE ${whereSql} ORDER BY m.created_at DESC, m.rowid DESC LIMIT ? OFFSET ?`)
    .all(...params, size, (page - 1) * size);
  const full = user.role === 'admin';
  return { items: rows.map(r => memberOut(r, { fullPhone: full })), total, page, size };
}

function getMemberDetail(db, storeId, id, user) {
  const row = memberRow(db, storeId, id);
  if (!row) throw new ApiError(404, 40401, '会员不存在');
  const prescriptions = prescriptionsOf(db, id);
  const ledger = db.prepare('SELECT * FROM points_ledger WHERE member_id=? AND store_id=? ORDER BY at DESC, rowid DESC LIMIT 20').all(id, storeId).map(ledgerOut);
  return { ...memberOut(row, { fullPhone: user.role === 'admin', prescriptions }), ledger };
}

/** 会员识别：手机号 > 姓名+生日消歧 > 姓名唯一；同名多条返回候选，绝不自动合并 */
function lookupMember(db, storeId, body, user) {
  const full = user.role === 'admin';
  const phoneRaw = body.phone == null ? '' : String(body.phone).trim();
  if (phoneRaw) {
    const digits = phoneRaw.replace(/\D/g, '');
    if (/^1\d{10}$/.test(digits)) {
      const hit = db.prepare("SELECT * FROM members WHERE store_id=? AND status='active' AND phone=?").get(storeId, digits);
      if (hit) return { source: 'phone', member: memberOut(hit, { fullPhone: full }), candidates: [] };
      return { source: 'new', member: null, candidates: [] };
    }
    if (body.name === undefined && body.bday === undefined) return { source: 'new', member: null, candidates: [] };
  }
  const nm = normName(body.name);
  if (!nm) throw E.badRequest('请输入姓名或手机号');
  const cands = db.prepare("SELECT * FROM members WHERE store_id=? AND status='active' AND type='member'").all(storeId)
    .filter(m => normName(m.name) === nm);
  const b = normBday(body.bday);
  if (b) {
    const exact = cands.filter(m => m.bday === b);
    if (exact.length === 1) return { source: 'nameBday', member: memberOut(exact[0], { fullPhone: full }), candidates: [] };
    if (exact.length > 1) return { source: 'ambiguous', member: null, candidates: exact.map(m => memberOut(m, { fullPhone: full })) };
  }
  if (cands.length === 1) return { source: 'name', member: memberOut(cands[0], { fullPhone: full }), candidates: [] };
  if (cands.length > 1) return { source: 'ambiguous', member: null, candidates: cands.map(m => memberOut(m, { fullPhone: full })) };
  return { source: 'new', member: null, candidates: [] };
}

function createMember(db, storeId, body, req) {
  const f = validateMemberFields(body);
  const type = body.type === 'walkin' ? 'walkin' : 'member';
  return tx(db, () => {
    const id = uid('m');
    const no = genMemberNo(db, f.phone || '', f.name, f.bday || '');
    const now = timeStr();
    db.prepare(`INSERT INTO members(id,store_id,no,name,gender,age,phone,bday,note,tag,color,type,points,spend_cents,visits,last_visit,status,rx,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,0,0,'','active','{}',?)`)
      .run(id, storeId, no, f.name, f.gender || '', f.age || 0, f.phone || '', f.bday || '', f.note || '', f.tag || '',
        f.color || '#0ea5e9', type, now.slice(0, 10));
    audit(db, req, 'member.create', id, { no, name: f.name });
    return memberOut(memberRow(db, storeId, id), { fullPhone: true });
  });
}

function updateMember(db, storeId, id, body, req) {
  const row = memberRow(db, storeId, id);
  if (!row) throw new ApiError(404, 40401, '会员不存在');
  const f = validateMemberFields(body, { partial: true });
  const keys = Object.keys(f);
  if (!keys.length) return memberOut(row, { fullPhone: true });
  return tx(db, () => {
    const sets = keys.map(k => `${k}=?`).join(', ');
    db.prepare(`UPDATE members SET ${sets} WHERE id=? AND store_id=?`).run(...keys.map(k => f[k]), id, storeId);
    audit(db, req, 'member.update', id, f);
    return memberOut(memberRow(db, storeId, id), { fullPhone: true });
  });
}

function disableMember(db, storeId, id, req) {
  const row = memberRow(db, storeId, id);
  if (!row) throw new ApiError(404, 40401, '会员不存在');
  return tx(db, () => {
    db.prepare("UPDATE members SET status='disabled' WHERE id=? AND store_id=?").run(id, storeId);
    audit(db, req, 'member.disable', id, { name: row.name });
    return memberOut(memberRow(db, storeId, id), { fullPhone: true });
  });
}

function listPrescriptions(db, storeId, memberId) {
  const row = memberRow(db, storeId, memberId);
  if (!row) throw new ApiError(404, 40401, '会员不存在');
  return prescriptionsOf(db, memberId);
}

function addPrescription(db, storeId, memberId, body, req) {
  const row = memberRow(db, storeId, memberId);
  if (!row) throw new ApiError(404, 40401, '会员不存在');
  if (row.status !== 'active') throw E.conflict('会员已停用，不能新增处方', 40906);
  const usage = body.usage === 'near' ? 'near' : 'far';
  const rx = sanitizeRx(body.rx);
  const rxErrs = validateRx(rx, usage);
  if (rxErrs.length) throw new ApiError(400, 40002, '处方校验失败', { rxErrs });
  return tx(db, () => {
    const id = uid('rx');
    const now = timeStr();
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '')) ? body.date : now.slice(0, 10);
    db.prepare('INSERT INTO member_rx(id,store_id,member_id,date,usage,rx,order_id,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(id, storeId, memberId, date, usage, JSON.stringify(rx), body.orderId || null, now);
    db.prepare('UPDATE members SET rx=? WHERE id=?').run(JSON.stringify(rx), memberId);
    audit(db, req, 'member.rx.add', memberId, { rxId: id, usage });
    return rxOut(db.prepare('SELECT * FROM member_rx WHERE id=?').get(id));
  });
}

/** 未来 N 天内过生日的活跃会员（2 月 29 日按 3 月 1 日前后兼容处理） */
function birthdays(db, storeId, days = 3, user) {
  const n = Math.min(366, Math.max(0, parseInt(days, 10) || 0));
  const today = dateStr();
  const year = new Date().getFullYear();
  const full = user && user.role === 'admin';
  const rows = db.prepare("SELECT * FROM members WHERE store_id=? AND status='active' AND bday<>''").all(storeId);
  const out = [];
  for (const m of rows) {
    const md = String(m.bday).slice(5);
    if (!/^\d{2}-\d{2}$/.test(md)) continue;
    let bd = `${year}-${md}`;
    let diff = daysBetween(today, bd);
    if (isNaN(diff)) continue;
    if (diff < 0) { bd = `${year + 1}-${md}`; diff = daysBetween(today, bd); }
    if (diff >= 0 && diff <= n) out.push({ ...memberOut(m, { fullPhone: full }), diff, bd });
  }
  out.sort((a, b) => a.diff - b.diff || a.name.localeCompare(b.name, 'zh'));
  return out;
}

module.exports = {
  genMemberNo, validateMemberFields, listMembers, getMemberDetail, lookupMember, createMember, updateMember,
  disableMember, listPrescriptions, addPrescription, birthdays, memberRow,
};
