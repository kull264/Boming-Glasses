'use strict';
const zlib = require('node:zlib');
const { ApiError, E } = require('../lib/errors');
const { uid } = require('../lib/crypto');
const { dateStr, timeStr } = require('../lib/time');
const { normName, normBday, normPhone, excelSerialToDate, identityCode } = require('../lib/biz');
const { tx } = require('../db/index');
const { audit } = require('./common');
const { genMemberNo } = require('./members');
const { appendSettingLog } = require('./catalog');

const IMPORT_COLS = {
  name: ['姓名', '名字', '会员姓名', '顾客姓名', '客户姓名', 'name'],
  phone: ['手机号', '手机号码', '手机', '联系电话', '电话', '联系方式', '号码', 'phone', 'mobile', 'tel'],
  gender: ['性别', 'gender', 'sex'],
  age: ['年龄', 'age'],
  bday: ['生日', '出生日期', '出生年月', 'birthday', 'birth'],
  note: ['备注', '说明', 'note', 'remark', 'memo'],
};

/* ================= 字节解码与表格解析（与前端导入保持同一套规则） ================= */
function decodeBytes(buf) {
  const u8 = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (!u8.length) return '';
  const tryDec = (enc, fatal) => { try { return new TextDecoder(enc, { fatal: !!fatal }).decode(u8); } catch { return null; } };
  if (u8.length >= 3 && u8[0] === 0xEF && u8[1] === 0xBB && u8[2] === 0xBF) return tryDec('utf-8', false) || '';
  if (u8.length >= 2 && u8[0] === 0xFF && u8[1] === 0xFE) return tryDec('utf-16le', false) || '';
  if (u8.length >= 2 && u8[0] === 0xFE && u8[1] === 0xFF) return tryDec('utf-16be', false) || '';
  if (u8.length >= 4) {
    let zOdd = 0, zEven = 0; const n = Math.min(u8.length, 4000);
    for (let i = 0; i < n; i++) if (u8[i] === 0) { if (i % 2) zOdd++; else zEven++; }
    if (zOdd > n / 8 && zOdd > zEven * 4) return tryDec('utf-16le', false) || '';
  }
  const utf8 = tryDec('utf-8', true);
  if (utf8 != null) return utf8;
  return tryDec('gb18030', false) || tryDec('gbk', false) || tryDec('utf-8', false) || '';
}
const stripSepLine = text => String(text || '').replace(/^\s*"?sep=([,;\t|])"?\s*(?:\r\n|\n|\r)/i, '');
function detectDelimiter(text) {
  const m = String(text || '').search(/\r\n|\n|\r/);
  const line = m < 0 ? String(text || '') : String(text).slice(0, m);
  const cnt = { ',': 0, '\t': 0, ';': 0, '|': 0 }; let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') { if (inQ && line[i + 1] === '"') i++; else inQ = !inQ; }
    else if (!inQ && cnt[c] != null) cnt[c]++;
  }
  let best = ',', n = 0;
  for (const k of Object.keys(cnt)) if (cnt[k] > n) { n = cnt[k]; best = k; }
  return best;
}
function parseDelimited(text, sep) {
  const src = String(text || ''); const rows = []; let row = [], cell = '', inQ = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQ) {
      if (c === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else inQ = false; }
      else cell += c;
    } else if (c === '"' && cell.trim() === '') { inQ = true; cell = ''; }
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\r' || c === '\n') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); cell = ''; rows.push(row); row = [];
    } else cell += c;
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
function decodeXml(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}
const stripTags = s => decodeXml(String(s || '').replace(/<[^>]*>/g, ''));
const attrOf = (attrs, name) => {
  const re = new RegExp('(?:^|\\s)(?:\\w+:)?' + name + '\\s*=\\s*"([^"]*)"', 'i');
  const m = re.exec(attrs || '');
  return m ? m[1] : '';
};

function parseSpreadsheetXml(text) {
  const rows = [];
  const rowRe = /<(?:\w+:)?Row\b[^>]*>([\s\S]*?)<\/(?:\w+:)?Row>/gi;
  let rm;
  while ((rm = rowRe.exec(text))) {
    const cells = []; let col = 0;
    const cellRe = /<(?:\w+:)?Cell\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?Cell>)/gi;
    let cm;
    while ((cm = cellRe.exec(rm[1]))) {
      const attrs = cm[1] || '', inner = cm[2] || '';
      const idx = parseInt(attrOf(attrs, 'Index'), 10);
      if (idx > 0) col = idx - 1;
      let v = '';
      const dataRe = /<(?:\w+:)?Data\b[^>]*>([\s\S]*?)<\/(?:\w+:)?Data>/gi;
      let dm, first = true;
      while ((dm = dataRe.exec(inner))) { v += (first ? '' : ' ') + stripTags(dm[1]); first = false; }
      if (!inner) v = '';
      cells[col] = v;
      col += 1 + (parseInt(attrOf(attrs, 'MergeAcross'), 10) || 0);
    }
    for (let c = 0; c < cells.length; c++) if (cells[c] == null) cells[c] = '';
    rows.push(cells);
  }
  return rows.length ? rows : null;
}

function parseHtmlTable(text) {
  const rows = [];
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let rm;
  while ((rm = trRe.exec(text))) {
    const cells = [];
    const tdRe = /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi;
    let cm;
    while ((cm = tdRe.exec(rm[1]))) cells.push(stripTags(cm[1]).replace(/\s+/g, ' ').trim());
    if (cells.length) rows.push(cells);
  }
  return rows.length > 1 ? rows : null;
}

/* ---- XLSX（ZIP + deflateRaw）---- */
function zipEntries(buf, want) {
  if (buf.length < 22) throw new Error('不是有效的 .xlsx 文件');
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 65557; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 .xlsx 文件');
  const count = buf.readUInt16LE(eocd + 10), cdOff = buf.readUInt32LE(eocd + 16);
  const found = {}; let p = cdOff;
  for (let i = 0; i < count && p + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), cmtLen = buf.readUInt16LE(p + 32);
    const lo = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    if ((!want || want.includes(name)) && lo + 30 <= buf.length && buf.readUInt32LE(lo) === 0x04034b50) {
      const ln = buf.readUInt16LE(lo + 26), le = buf.readUInt16LE(lo + 28); const start = lo + 30 + ln + le;
      found[name] = { method, data: buf.subarray(start, start + compSize) };
    }
    p += 46 + nameLen + extraLen + cmtLen;
  }
  return found;
}
function inflateEntry(e) {
  if (e.method === 0) return e.data;
  if (e.method !== 8) throw new Error('不支持的 xlsx 压缩方式');
  return zlib.inflateRawSync(e.data);
}
function colIndexFromRef(ref) {
  const m = /^([A-Z]+)/i.exec(ref || ''); if (!m) return -1;
  const s = m[1].toUpperCase(); let n = 0;
  for (let i = 0; i < s.length; i++) n = n * 26 + (s.charCodeAt(i) - 64);
  return n - 1;
}
function parseXlsx(buf) {
  const want = ['xl/sharedStrings.xml', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels'];
  const ent = zipEntries(buf, want);
  const shared = [];
  if (ent['xl/sharedStrings.xml']) {
    const xml = inflateEntry(ent['xl/sharedStrings.xml']).toString('utf8');
    const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g; let sm;
    while ((sm = siRe.exec(xml))) {
      let s = ''; const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g; let tm;
      while ((tm = tRe.exec(sm[1]))) s += decodeXml(tm[1]);
      shared.push(s);
    }
  }
  let sheetPath = 'xl/worksheets/sheet1.xml';
  try {
    if (ent['xl/workbook.xml'] && ent['xl/_rels/workbook.xml.rels']) {
      const wbXml = inflateEntry(ent['xl/workbook.xml']).toString('utf8');
      const shM = /<sheet\b([^>]*)\/?>/i.exec(wbXml);
      const rid = shM ? attrOf(shM[1], 'id') : '';
      if (rid) {
        const relXml = inflateEntry(ent['xl/_rels/workbook.xml.rels']).toString('utf8');
        const relRe = /<Relationship\b([^>]*)\/?>/gi; let rm;
        while ((rm = relRe.exec(relXml))) {
          if (attrOf(rm[1], 'Id') === rid) {
            let tgt = attrOf(rm[1], 'Target').replace(/^\/+/, '');
            if (tgt) sheetPath = tgt.startsWith('xl/') ? tgt : 'xl/' + tgt;
          }
        }
      }
    }
  } catch { /* 回退到 worksheet/sheet1.xml */ }
  let se = zipEntries(buf, [sheetPath])[sheetPath];
  if (!se) {
    const all = zipEntries(buf, null);
    const names = Object.keys(all).filter(n => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n)).sort();
    if (names.length) se = all[names[0]];
  }
  if (!se) throw new Error('工作表为空');
  const sxml = inflateEntry(se).toString('utf8');
  const rows = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/gi; let rm;
  while ((rm = rowRe.exec(sxml))) {
    const cells = [];
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gi; let cm;
    while ((cm = cellRe.exec(rm[1]))) {
      const attrs = cm[1] || '', inner = cm[2] || '';
      let ci = colIndexFromRef(attrOf(attrs, 'r')); if (ci < 0) ci = cells.length;
      const t = attrOf(attrs, 't');
      let v = '';
      if (t === 'inlineStr') {
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g; let tm;
        while ((tm = tRe.exec(inner))) v += decodeXml(tm[1]);
      } else {
        const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
        const raw = vm ? decodeXml(vm[1]) : '';
        if (t === 's') { const idx = parseInt(raw, 10); v = isNaN(idx) ? '' : (shared[idx] || ''); }
        else if (t === 'b') v = raw === '1' ? 'TRUE' : 'FALSE';
        else v = raw;
      }
      cells[ci] = v;
    }
    for (let c = 0; c < cells.length; c++) if (cells[c] == null) cells[c] = '';
    rows.push(cells);
  }
  return rows;
}

/* ================= 行级规则 ================= */
function normImportBday(v) {
  const s = String(v == null ? '' : v).trim(); if (!s) return '';
  const nb = normBday(s); if (nb) return nb;
  const m = /^(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*日?$/.exec(s);
  if (m) return normBday(m[1] + String(m[2]).padStart(2, '0') + String(m[3]).padStart(2, '0'));
  return '';
}
const normalizeHeaderCell = h => String(h == null ? '' : h).replace(/[\s\u3000]+/g, '').replace(/[：:*※]+$/, '').trim().toLowerCase();
function findImportCol(headers, keys) {
  for (const k of keys) { const j = headers.indexOf(k); if (j >= 0) return j; }
  for (const k of keys) { const j = headers.findIndex(h => h && h.includes(k)); if (j >= 0) return j; }
  return -1;
}
function buildImportTable(matrix) {
  const rowsIn = (matrix || []).map(r => (r || []).map(c => String(c == null ? '' : c).replace(/\u00a0/g, ' ').trim()));
  const nonEmpty = rowsIn.map((cells, i) => ({ cells, line: i + 1 })).filter(r => r.cells.some(c => c !== ''));
  if (!nonEmpty.length) return { headers: [], rows: [] };
  let hi = -1;
  for (let i = 0; i < Math.min(nonEmpty.length, 15); i++) {
    const norm = nonEmpty[i].cells.map(normalizeHeaderCell);
    if (norm.some(h => /姓名|名字/.test(h)) || norm.indexOf('name') >= 0) { hi = i; break; }
  }
  if (hi < 0) return { headers: nonEmpty[0].cells.map(normalizeHeaderCell), rows: nonEmpty.slice(1) };
  return { headers: nonEmpty[hi].cells.map(normalizeHeaderCell), rows: nonEmpty.slice(hi + 1) };
}
function rowToImportMember(cells, cols, line) {
  const cell = i => (i >= 0 && i < cells.length) ? String(cells[i] == null ? '' : cells[i]).trim() : '';
  const name = cell(cols.name).replace(/\s+/g, ' ');
  const ph = normPhone(cell(cols.phone));
  const g = cell(cols.gender);
  const gender = /^男|^male$|^m$/i.test(g) ? '男' : (/^女|^female$|^f$/i.test(g) ? '女' : '');
  const ageRaw = cell(cols.age); let age = parseInt(ageRaw, 10); if (isNaN(age) || age < 0 || age > 150) age = 0;
  const bdayRaw = cell(cols.bday); let bday = '';
  if (/^\d{5}(?:\.\d+)?$/.test(bdayRaw)) { const n = parseFloat(bdayRaw); if (n > 20000 && n < 80000) bday = excelSerialToDate(n); }
  if (!bday) bday = normImportBday(bdayRaw);
  const note = cell(cols.note).replace(/\s+/g, ' ');
  return { line, name, phone: ph.phone, phoneErr: ph.err, gender, age, bday, note };
}
/** 合并目标：优先手机号；无手机号按「姓名 + 生日」唯一命中，同名多位不擅自合并 */
function importMatch(members, row) {
  if (row.phone) {
    const p = row.phone;
    return members.find(m => String(m.phone || '').replace(/\D/g, '') === p) || null;
  }
  const nm = normName(row.name); if (!nm) return null;
  const all = members.filter(m => (m.status || 'active') === 'active' && normName(m.name) === nm);
  const b = normBday(row.bday);
  if (b) {
    const exact = all.filter(m => m.bday === b);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) return null;
  }
  return all.length === 1 ? all[0] : null;
}

function parseMatrix(buf) {
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4B && [0x03, 0x05, 0x07].includes(buf[2])) return parseXlsx(buf);
  if (buf.length >= 4 && buf[0] === 0xD0 && buf[1] === 0xCF && buf[2] === 0x11 && buf[3] === 0xE0) {
    throw E.badRequest('这是旧版二进制 .xls · 请在 Excel 中另存为 CSV 或 .xlsx 再导入');
  }
  const text = decodeBytes(buf).replace(/\u0000/g, '');
  if (/urn:schemas-microsoft-com:office:spreadsheet/i.test(text.slice(0, 4000)) || (/^\s*<\?xml/i.test(text) && /<Workbook[\s>]/i.test(text))) {
    const m = parseSpreadsheetXml(text);
    if (!m) throw E.badRequest('Excel XML 解析失败，请另存为 CSV');
    return m;
  }
  if (/<table[\s>]/i.test(text) && /<tr[\s>]/i.test(text)) {
    const m = parseHtmlTable(text);
    if (!m) throw E.badRequest('表格解析失败，请另存为 CSV');
    return m;
  }
  const t = stripSepLine(text.replace(/^\ufeff/, ''));
  return parseDelimited(t, detectDelimiter(t));
}

const REASONS_TEXT = reasons => {
  const out = {};
  for (const [k, v] of Object.entries(reasons)) out[k] = { total: v.total, lines: v.lines };
  return out;
};

/** 上传解析：返回预览统计，数据暂存 import_jobs，待 commit 落库 */
function parseImport(db, cfg, storeId, file, req) {
  if (!file || !file.buffer) throw E.badRequest('请选择要导入的文件');
  const fileName = String(file.originalname || 'import.csv');
  if (!/\.(csv|txt|xls|xlsx)$/i.test(fileName)) throw E.badRequest('仅支持 csv / txt / xls / xlsx 文件');
  if (file.size > cfg.maxImportBytes) throw E.badRequest('文件超过 12MB 上限');
  if (!file.size) throw E.badRequest('文件内容为空');
  let matrix;
  try { matrix = parseMatrix(file.buffer); } catch (e) {
    if (e instanceof ApiError) throw e;
    throw E.badRequest('文件解析失败：' + (e && e.message ? e.message : '格式不支持'));
  }
  if (!matrix || !matrix.length) throw E.badRequest('文件内容为空');
  const tb = buildImportTable(matrix);
  const nameCol = findImportCol(tb.headers, IMPORT_COLS.name);
  if (nameCol < 0) throw E.badRequest('文件缺少「姓名」列 · 请确认首行表头包含：姓名、手机号…');
  const cols = {
    name: nameCol,
    phone: findImportCol(tb.headers, IMPORT_COLS.phone),
    gender: findImportCol(tb.headers, IMPORT_COLS.gender),
    age: findImportCol(tb.headers, IMPORT_COLS.age),
    bday: findImportCol(tb.headers, IMPORT_COLS.bday),
    note: findImportCol(tb.headers, IMPORT_COLS.note),
  };
  const dataRows = tb.rows;
  if (dataRows.length > cfg.maxImportRows) throw E.badRequest(`超过 2 万行上限（本文件 ${dataRows.length} 行）`);
  const reasons = {}, clean = []; let skip = 0;
  const addReason = (k, line) => {
    if (!reasons[k]) reasons[k] = { total: 0, lines: [] };
    reasons[k].total++; if (reasons[k].lines.length < 4) reasons[k].lines.push(line);
  };
  for (const r of dataRows) {
    const row = rowToImportMember(r.cells, cols, r.line);
    if (!row.name) { skip++; addReason('缺姓名', row.line); continue; }
    if (row.phoneErr) { skip++; addReason(row.phoneErr, row.line); continue; }
    clean.push(row);
  }
  const members = db.prepare('SELECT * FROM members WHERE store_id=?').all(storeId);
  const shadow = members.slice(); let fresh = 0, merged = 0;
  for (const r of clean) {
    const hit = importMatch(shadow, r);
    if (hit) merged++;
    else { fresh++; shadow.push({ name: r.name, phone: r.phone, bday: r.bday, status: 'active' }); }
  }
  const uploadId = uid('up');
  const stat = { total: dataRows.length, ok: clean.length, skip, merged, fresh };
  db.prepare(`INSERT INTO import_jobs(upload_id,store_id,file_name,total,ok,skip,merged,fresh,reasons,rows,status,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(uploadId, storeId, fileName, stat.total, stat.ok, stat.skip, stat.merged, stat.fresh,
      JSON.stringify(reasons), JSON.stringify(clean), 'parsed', timeStr());
  audit(db, req, 'import.parse', uploadId, { fileName, ...stat });
  return { uploadId, fileName, ...stat, reasons: REASONS_TEXT(reasons), preview: clean.slice(0, 50) };
}

/** 确认导入：逐行合并/新增会员，写导入日志 */
function commitImport(db, storeId, uploadId, user, req) {
  if (!uploadId) throw E.badRequest('缺少 uploadId');
  const job = db.prepare('SELECT * FROM import_jobs WHERE upload_id=? AND store_id=?').get(String(uploadId), storeId);
  if (!job) throw new ApiError(404, 40406, '导入任务不存在或已提交');
  if (job.status !== 'parsed') throw new ApiError(404, 40406, '导入任务不存在或已提交');
  let rows;
  try { rows = JSON.parse(job.rows); } catch { rows = []; }
  if (!Array.isArray(rows) || !rows.length) throw E.badRequest('没有可导入的数据');
  return tx(db, () => {
    const members = db.prepare('SELECT * FROM members WHERE store_id=?').all(storeId);
    const today = dateStr();
    let fresh = 0, merged = 0;
    for (const r of rows) {
      const exist = importMatch(members, r);
      if (exist) {
        // 与前端 commitImport 一致：导入的非空字段覆盖旧值，空值不覆盖
        if (r.gender && exist.gender !== r.gender) exist.gender = r.gender;
        if (r.age > 0 && exist.age !== r.age) exist.age = r.age;
        if (r.bday && exist.bday !== r.bday) exist.bday = r.bday;
        if (r.note && exist.note !== r.note) exist.note = r.note;
        if (r.phone && !exist.phone) exist.phone = r.phone;
        if (r.phone) {
          if (exist.type !== 'member') exist.type = 'member';
          if (exist.tag === '散客') exist.tag = '';
          if (!exist.no || String(exist.no).startsWith('WK')) exist.no = genMemberNo(db, r.phone, exist.name, exist.bday);
        }
        db.prepare('UPDATE members SET gender=?, age=?, bday=?, note=?, phone=?, type=?, tag=?, no=? WHERE id=?')
          .run(exist.gender || '', exist.age || 0, exist.bday || '', exist.note || '', exist.phone || '', exist.type || 'member',
            exist.tag || '', exist.no, exist.id);
        merged++;
      } else {
        const id = uid('m');
        const phone = r.phone || '';
        const bday = r.bday || '';
        const no = phone ? genMemberNo(db, phone, r.name, bday) : genMemberNo(db, '', r.name, bday);
        db.prepare(`INSERT INTO members(id,store_id,no,name,gender,age,phone,bday,note,tag,color,type,points,spend_cents,visits,last_visit,status,rx,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,'','#0ea5e9','member',0,0,0,'','active','{}',?)`)
          .run(id, storeId, no, r.name, r.gender || '', r.age || 0, phone, bday, r.note || '', today);
        members.push({ id, no, name: r.name, phone, bday, gender: r.gender || '', age: r.age || 0, note: r.note || '', type: 'member', tag: '', status: 'active' });
        fresh++;
      }
    }
    db.prepare("UPDATE import_jobs SET status='committed' WHERE upload_id=?").run(String(uploadId));
    const log = { at: timeStr(), file: job.file_name, imported: fresh, merged, skipped: job.skip, total: job.total };
    appendSettingLog(db, storeId, 'importLog', log);
    audit(db, req, 'import.commit', String(uploadId), log);
    return { uploadId: String(uploadId), fileName: job.file_name, fresh, merged, skipped: job.skip, total: job.total, log };
  });
}

module.exports = {
  IMPORT_COLS, decodeBytes, parseDelimited, detectDelimiter, parseSpreadsheetXml, parseHtmlTable, parseXlsx,
  parseMatrix, buildImportTable, findImportCol, rowToImportMember, importMatch, normImportBday,
  parseImport, commitImport,
};
