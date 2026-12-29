'use strict';
const { test, before, after, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { startServer } = require('./helpers');

let s, admin, staff;
before(async () => {
  s = await startServer();
  admin = await s.loginAdmin();
  staff = await s.loginStaff();
});
after(async () => { await s.close(); });

const A = () => ({ token: admin.accessToken });
const S = () => ({ token: staff.accessToken });

async function upload(buf, filename, token = admin.accessToken) {
  const fd = new FormData();
  fd.append('file', new Blob([buf]), filename);
  return s.api('POST', '/imports/parse', { token, body: fd });
}
const todayCompact = () => new Date().toISOString().slice(0, 10).replace(/-/g, '');

/* ---- 极简 ZIP 写入（测试用，method=0 存储） ---- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function makeZip(files) {
  const chunks = [], central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10); local.writeUInt16LE(0, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0, 8); cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(0, 12); cd.writeUInt16LE(0, 14); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24); cd.writeUInt16LE(nameBuf.length, 28); cd.writeUInt16LE(0, 30); cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34); cd.writeUInt16LE(0, 36); cd.writeUInt32LE(0, 38); cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Object.keys(files).length, 8); eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16); eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, cdBuf, eocd]);
}

describe('导入解析与导出', () => {
  it('CSV 解析：跳过说明行与 sep 行、统计新增/合并/跳过原因，commit 落库并写日志', async () => {
    const csv = [
      'sep=,',
      '会员导入模板（说明行）',
      '姓名,手机号,性别,年龄,生日,备注',
      '陈雨桐,138 8471 9265,女,29,1998-06-23,导入更新备注',
      '新客户甲,13512345678,男,30,1994/5/6,新备注',
      '坏手机,12345,男,20,,',
      ',13600000000,女,20,,',
      '重复新人,13512345678,男,31,1994-05-06,同文件重复手机号',
    ].join('\r\n');
    const buf = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(csv, 'utf8')]);
    const p = await upload(buf, 'members.csv');
    assert.equal(p.status, 200, JSON.stringify(p.body));
    const d = p.body.data;
    assert.equal(d.total, 5);
    assert.equal(d.ok, 3);
    assert.equal(d.skip, 2);
    assert.equal(d.fresh, 1);
    assert.equal(d.merged, 2);
    assert.equal(d.reasons['手机号不是 11 位'].total, 1);
    assert.equal(d.reasons['缺姓名'].total, 1);
    assert.equal(d.preview.length, 3);
    assert.ok(d.uploadId);

    // 员工无权导入
    const deny = await s.api('POST', '/imports/commit', { ...S(), body: { uploadId: d.uploadId } });
    assert.equal(deny.status, 403);

    const c = await s.api('POST', '/imports/commit', { ...A(), body: { uploadId: d.uploadId } });
    assert.equal(c.status, 200);
    assert.equal(c.body.data.fresh, 1);
    assert.equal(c.body.data.merged, 2);
    assert.equal(c.body.data.skipped, 2);
    assert.equal(c.body.data.total, 5);

    // 合并：非空字段覆盖旧值
    const m1 = await s.api('GET', '/members/m1', A());
    assert.equal(m1.body.data.note, '导入更新备注');
    assert.equal(m1.body.data.age, 29);

    // 新增会员：手机号 + 建档日
    const added = await s.api('GET', '/members?q=13512345678', A());
    assert.equal(added.body.data.total, 1);
    assert.equal(added.body.data.items[0].name, '新客户甲');
    assert.equal(added.body.data.items[0].bday, '1994-05-06');
    assert.equal(added.body.data.items[0].no, '13512345678' + todayCompact());
    assert.equal(added.body.data.items[0].note, '同文件重复手机号'); // 同文件后一行合并覆盖

    // 重复提交同一任务被拒绝
    const again = await s.api('POST', '/imports/commit', { ...A(), body: { uploadId: d.uploadId } });
    assert.equal(again.status, 404);
    assert.equal(again.body.code, 40406);

    const log = await s.api('GET', '/logs/import', A());
    assert.equal(log.status, 200);
    assert.equal(log.body.data.items.at(-1).file, 'members.csv');
    assert.equal(log.body.data.items.at(-1).imported, 1);
    assert.equal(log.body.data.items.at(-1).merged, 2);
  });

  it('GBK 编码 CSV 正确解码（中文表头与姓名）', async () => {
    // "姓名,手机号\n李四,13500001111" 的 GBK 字节
    const gbk = Buffer.from([
      0xD0, 0xD5, 0xC3, 0xFB, 0x2C, 0xCA, 0xD6, 0xBB, 0xFA, 0xBA, 0xC5, 0x0A,
      0xC0, 0xEE, 0xCB, 0xC4, 0x2C, 0x31, 0x33, 0x35, 0x30, 0x30, 0x30, 0x30, 0x31, 0x31, 0x31, 0x31, 0x0A,
    ]);
    const p = await upload(gbk, 'gbk.csv');
    assert.equal(p.status, 200, JSON.stringify(p.body));
    assert.equal(p.body.data.ok, 1);
    assert.equal(p.body.data.preview[0].name, '李四');
    assert.equal(p.body.data.preview[0].phone, '13500001111');
  });

  it('TSV（制表符分隔）解析', async () => {
    const tsv = '姓名\t手机号\t生日\n王五\t13612345678\t1990-03-04\n';
    const p = await upload(Buffer.from(tsv, 'utf8'), 'members.txt');
    assert.equal(p.status, 200);
    assert.equal(p.body.data.ok, 1);
    assert.equal(p.body.data.preview[0].name, '王五');
  });

  it('SpreadsheetML .xls 与 HTML 表格 .xls 解析', async () => {
    const xml = `<?xml version="1.0"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
<Worksheet ss:Name="Sheet1"><Table>
<Row><Cell><Data ss:Type="String">姓名</Data></Cell><Cell><Data ss:Type="String">手机号</Data></Cell></Row>
<Row><Cell><Data ss:Type="String">XML客户</Data></Cell><Cell><Data ss:Type="String">13712345678</Data></Cell></Row>
</Table></Worksheet></Workbook>`;
    const p1 = await upload(Buffer.from(xml, 'utf8'), 'members.xls');
    assert.equal(p1.status, 200, JSON.stringify(p1.body));
    assert.equal(p1.body.data.ok, 1);
    assert.equal(p1.body.data.preview[0].name, 'XML客户');

    const html = `<html><body><table>
      <tr><th>姓名</th><th>手机号</th></tr>
      <tr><td>HTML客户</td><td>13800001234</td></tr>
    </table></body></html>`;
    const p2 = await upload(Buffer.from(html, 'utf8'), 'html.xls');
    assert.equal(p2.status, 200, JSON.stringify(p2.body));
    assert.equal(p2.body.data.ok, 1);
    assert.equal(p2.body.data.preview[0].name, 'HTML客户');
  });

  it('XLSX 解析（ZIP + 共享字符串）', async () => {
    const shared = ['姓名', '手机号', 'XLSX客户', '13911112222'];
    const sharedXml = '<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      shared.map(v => `<si><t>${v}</t></si>`).join('') + '</sst>';
    const sheetXml = '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
      '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="s"><v>3</v></c></row>' +
      '</sheetData></worksheet>';
    const wb = '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>';
    const rels = '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>';
    const zip = makeZip({
      'xl/workbook.xml': wb,
      'xl/_rels/workbook.xml.rels': rels,
      'xl/sharedStrings.xml': sharedXml,
      'xl/worksheets/sheet1.xml': sheetXml,
    });
    const p = await upload(zip, 'members.xlsx');
    assert.equal(p.status, 200, JSON.stringify(p.body));
    assert.equal(p.body.data.ok, 1);
    assert.equal(p.body.data.preview[0].name, 'XLSX客户');
    assert.equal(p.body.data.preview[0].phone, '13911112222');
  });

  it('导入异常：缺姓名列、旧版二进制 xls、不支持扩展名、空文件', async () => {
    const noName = await upload(Buffer.from('手机号,性别\n13800000000,女\n', 'utf8'), 'a.csv');
    assert.equal(noName.status, 400);
    assert.ok(noName.body.message.includes('姓名'));

    const ole = Buffer.concat([Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]), Buffer.alloc(600)]);
    const oldXls = await upload(ole, 'old.xls');
    assert.equal(oldXls.status, 400);
    assert.ok(oldXls.body.message.includes('另存为'));

    const exe = await upload(Buffer.from('abc'), 'evil.exe');
    assert.equal(exe.status, 400);

    const empty = await upload(Buffer.alloc(0), 'empty.csv');
    assert.equal(empty.status, 400);

    const noFile = await s.api('POST', '/imports/parse', { ...A(), body: {} });
    assert.equal(noFile.status, 400);
  });

  it('导出 CSV：UTF-8 BOM、CRLF、默认脱敏、表头字段与行数', async () => {
    const r = await s.api('GET', '/exports?scope=member&format=csv', A());
    assert.equal(r.status, 200);
    assert.ok(r.headers.get('content-type').includes('text/csv'));
    assert.ok(r.buffer[0] === 0xEF && r.buffer[1] === 0xBB && r.buffer[2] === 0xBF, 'UTF-8 BOM');
    const text = r.buffer.slice(3).toString('utf8');
    assert.ok(text.includes('\r\n'));
    const lines = text.trim().split('\r\n');
    assert.equal(lines[0], '姓名,性别,年龄,手机号,生日,备注,会员ID,类型,积分,累计消费,到店次数,最近到店,状态');
    const chen = lines.find(l => l.startsWith('陈雨桐,'));
    assert.ok(chen, 'contains 陈雨桐 row');
    assert.ok(chen.includes('138****9265'), 'phone masked: ' + chen);
    assert.ok(!text.includes('13884719265'), 'full phone hidden by default');
    const total = Number(r.headers.get('x-export-rows'));
    assert.equal(total, lines.length - 1);

    // 员工不能导出
    const deny = await s.api('GET', '/exports?scope=member&format=csv', S());
    assert.equal(deny.status, 403);
  });

  it('导出完整手机号：应用锁开启时必须带 lockToken', async () => {
    // 未开启应用锁时管理员可导出完整手机号
    const r1 = await s.api('GET', '/exports?scope=member&format=csv&mask=false', A());
    assert.equal(r1.status, 200);
    assert.ok(r1.text.includes('13884719265'));
    assert.ok(!r1.text.includes('138****9265'));

    // 开启应用锁
    const on = await s.api('POST', '/auth/app-lock/change', { ...A(), body: { on: true, code: '8642' } });
    assert.equal(on.status, 200);
    const blocked = await s.api('GET', '/exports?scope=member&format=csv&mask=false', A());
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.code, 40302);

    const verify = await s.api('POST', '/auth/app-lock/verify', { ...A(), body: { code: '8642' } });
    const lockToken = verify.body.data.lockToken;
    const allowed = await s.api('GET', '/exports?scope=member&format=csv&mask=false', { ...A(), headers: { 'X-App-Lock-Token': lockToken } });
    assert.equal(allowed.status, 200);
    assert.ok(allowed.text.includes('13884719265'));

    // 默认 mask=true 不受应用锁影响
    const masked = await s.api('GET', '/exports?scope=member&format=csv', A());
    assert.equal(masked.status, 200);
    assert.ok(!masked.text.includes('13884719265'));

    await s.api('POST', '/auth/app-lock/change', { ...A(), body: { on: false } });
  });

  it('导出 SpreadsheetML .xls 与全量 scope=all，写导出日志', async () => {
    const xls = await s.api('GET', '/exports?scope=rx&format=xls', A());
    assert.equal(xls.status, 200);
    assert.ok(xls.headers.get('content-type').includes('ms-excel'));
    assert.ok(xls.text.includes('<Workbook'));
    assert.ok(xls.text.includes('Worksheet ss:Name="处方订单"'));
    assert.ok(xls.text.includes('已结算'));
    assert.ok(xls.text.includes('陈雨桐'));
    assert.ok(xls.headers.get('content-disposition').includes("filename*=UTF-8''"));

    const all = await s.api('GET', '/exports?scope=all&format=csv', A());
    assert.equal(all.status, 200);
    assert.ok(all.text.includes('姓名,性别,年龄,手机号'));
    assert.ok(all.text.includes('单号,日期,会员,R球镜'));
    assert.ok(all.text.includes('处方订单') === false); // CSV 不带工作表名
    const allXls = await s.api('GET', '/exports?scope=all&format=xls', A());
    assert.ok(allXls.text.includes('Worksheet ss:Name="会员清单"'));
    assert.ok(allXls.text.includes('Worksheet ss:Name="处方订单"'));

    const bad = await s.api('GET', '/exports?scope=hack&format=csv', A());
    assert.equal(bad.status, 400);
    const badFmt = await s.api('GET', '/exports?scope=member&format=pdf', A());
    assert.equal(badFmt.status, 400);

    const logs = await s.api('GET', '/logs/export', A());
    assert.equal(logs.status, 200);
    assert.ok(logs.body.data.items.length >= 4);
    const last = logs.body.data.items.at(-1);
    assert.equal(last.scope, 'all');
    assert.equal(last.fmt, 'xls');
    assert.equal(last.app, true);
    assert.ok(last.at);
    const denyLogs = await s.api('GET', '/logs/export', S());
    assert.equal(denyLogs.status, 403);
  });
});
