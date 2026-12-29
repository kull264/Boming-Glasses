'use strict';
const { test, before, after, describe, it } = require('node:test');
const assert = require('node:assert/strict');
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

describe('会员档案', () => {
  it('列表：默认只返回 active 会员，分页结构正确', async () => {
    const r = await s.api('GET', '/members', A());
    assert.equal(r.status, 200);
    assert.equal(r.body.data.total, 7);
    assert.equal(r.body.data.page, 1);
    assert.equal(r.body.data.items.length, 7);
    assert.equal(r.body.data.size, 20);
  });

  it('手机号脱敏：管理员看完整，员工看脱敏', async () => {
    const a = await s.api('GET', '/members?q=陈雨桐', A());
    assert.equal(a.body.data.items[0].phone, '13884719265');
    assert.equal(a.body.data.items[0].phoneMasked, '138****9265');
    const b = await s.api('GET', '/members?q=陈雨桐', S());
    assert.equal(b.body.data.items[0].phone, '138****9265');
    assert.equal(b.body.data.items[0].phoneMasked, '138****9265');
  });

  it('搜索与筛选：姓名/手机号/会员ID，会员/散客/VIP/本月生日', async () => {
    const byPhone = await s.api('GET', '/members?q=1390255', A());
    assert.equal(byPhone.body.data.total, 1);
    assert.equal(byPhone.body.data.items[0].name, '林书远');

    const byNo = await s.api('GET', '/members?q=' + encodeURIComponent('1388471926520230401'), A());
    assert.equal(byNo.body.data.total, 1);

    const byName = await s.api('GET', '/members?q=' + encodeURIComponent('赵'), A());
    assert.equal(byName.body.data.total, 1);
    assert.equal(byName.body.data.items[0].name, '赵敏华');

    const member = await s.api('GET', '/members?filter=' + encodeURIComponent('会员'), A());
    assert.equal(member.body.data.total, 5);
    assert.ok(member.body.data.items.every(m => m.type === 'member'));

    const walkin = await s.api('GET', '/members?filter=' + encodeURIComponent('散客'), A());
    assert.equal(walkin.body.data.total, 2);
    assert.ok(walkin.body.data.items.every(m => m.type === 'walkin'));

    const vip = await s.api('GET', '/members?filter=VIP', A());
    assert.equal(vip.body.data.total, 1);
    assert.equal(vip.body.data.items[0].name, '陈雨桐');

    const month = new Date().getMonth() + 1;
    const mm = String(month).padStart(2, '0');
    const bd = await s.api('GET', '/members?filter=' + encodeURIComponent('本月生日'), A());
    const expected = s.db.prepare("SELECT COUNT(*) AS c FROM members WHERE status='active' AND substr(bday,6,2)=?").get(mm).c;
    assert.equal(bd.body.data.total, expected);

    // SQL 通配符按字面处理（不会把 % 当成任意匹配）
    const pct = await s.api('GET', '/members?q=' + encodeURIComponent('%'), A());
    assert.equal(pct.body.data.total, 0);
  });

  it('会员识别 lookup：手机号优先于姓名', async () => {
    const phone = await s.api('POST', '/members/lookup', { ...A(), body: { phone: '138-8471-9265', name: '不存在' } });
    assert.equal(phone.status, 200);
    assert.equal(phone.body.data.source, 'phone');
    assert.equal(phone.body.data.member.id, 'm1');
    assert.equal(phone.body.data.candidates.length, 0);

    const none = await s.api('POST', '/members/lookup', { ...A(), body: { phone: '13000000000' } });
    assert.equal(none.body.data.source, 'new');
    assert.equal(none.body.data.member, null);

    const byName = await s.api('POST', '/members/lookup', { ...A(), body: { name: ' 陈 雨 桐 ' } });
    assert.equal(byName.body.data.source, 'name');
    assert.equal(byName.body.data.member.id, 'm1');

    const byNameBday = await s.api('POST', '/members/lookup', { ...A(), body: { name: '陈雨桐', bday: '1998/6/23' } });
    assert.equal(byNameBday.body.data.source, 'nameBday');
    assert.equal(byNameBday.body.data.member.id, 'm1');

    // 姓名唯一命中但生日不同：仍按姓名唯一命中（生日只作消歧线索）
    const mismatch = await s.api('POST', '/members/lookup', { ...A(), body: { name: '陈雨桐', bday: '2000-01-01' } });
    assert.equal(mismatch.body.data.source, 'name');
  });

  it('同名会员返回候选，不自动合并；带生日可消歧', async () => {
    const a = await s.api('POST', '/members', { ...A(), body: { name: '张伟', gender: '男', phone: '13611112222', bday: '1990-01-01' } });
    const b = await s.api('POST', '/members', { ...A(), body: { name: '张伟', gender: '男', phone: '13611113333', bday: '1991-02-02' } });
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.equal(a.body.data.no, '13611112222' + new Date().toISOString().slice(0, 10).replace(/-/g, ''));

    const ambiguous = await s.api('POST', '/members/lookup', { ...A(), body: { name: '张伟' } });
    assert.equal(ambiguous.body.data.source, 'ambiguous');
    assert.equal(ambiguous.body.data.member, null);
    assert.equal(ambiguous.body.data.candidates.length, 2);

    const pick = await s.api('POST', '/members/lookup', { ...A(), body: { name: '张伟', bday: '1991-02-02' } });
    assert.equal(pick.body.data.source, 'nameBday');
    assert.equal(pick.body.data.member.id, b.body.data.id);
  });

  it('建档校验与会员 ID 生成', async () => {
    const noName = await s.api('POST', '/members', { ...A(), body: { name: '  ' } });
    assert.equal(noName.status, 400);
    const badPhone = await s.api('POST', '/members', { ...A(), body: { name: '测试', phone: '12345' } });
    assert.equal(badPhone.status, 400);
    const badBday = await s.api('POST', '/members', { ...A(), body: { name: '测试', bday: '1998-13-40' } });
    assert.equal(badBday.status, 400);

    const noPhone = await s.api('POST', '/members', { ...A(), body: { name: '无号客', bday: '1995-05-20', note: ' 测试 备注 ' } });
    assert.equal(noPhone.status, 201);
    assert.match(noPhone.body.data.no, /^M19950520\d{4}$/);
    assert.equal(noPhone.body.data.points, 0);
    assert.equal(noPhone.body.data.status, 'active');
    assert.equal(noPhone.body.data.note, '测试 备注');
    // 同名同生日再建档：会员 ID 追加序号不冲突
    const dup = await s.api('POST', '/members', { ...A(), body: { name: '无号客', bday: '1995-05-20' } });
    assert.equal(dup.status, 201);
    assert.notEqual(dup.body.data.no, noPhone.body.data.no);
    assert.ok(dup.body.data.no.startsWith(noPhone.body.data.no));
  });

  it('修改档案只允许白名单字段；员工可改备注', async () => {
    const r = await s.api('PATCH', '/members/m2', { ...A(), body: { note: '新备注', points: 999999, status: 'disabled', no: 'HACK' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.note, '新备注');
    assert.notEqual(r.body.data.points, 999999);
    assert.equal(r.body.data.status, 'active');
    assert.notEqual(r.body.data.no, 'HACK');

    const st = await s.api('PATCH', '/members/m2', { ...S(), body: { note: '员工改备注' } });
    assert.equal(st.status, 200);
    assert.equal(st.body.data.note, '员工改备注');
  });

  it('停用会员：仅管理员，停用后不再出现在列表与识别结果中', async () => {
    const deny = await s.api('POST', '/members/m7/disable', { ...S(), body: {} });
    assert.equal(deny.status, 403);
    const ok = await s.api('POST', '/members/m7/disable', { ...A(), body: {} });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.status, 'disabled');
    const list = await s.api('GET', '/members?q=' + encodeURIComponent('许文清'), A());
    assert.equal(list.body.data.total, 0);
    const all = await s.api('GET', '/members?q=' + encodeURIComponent('许文清') + '&status=all', A());
    assert.equal(all.body.data.total, 1);
    const lookup = await s.api('POST', '/members/lookup', { ...A(), body: { phone: '13600112233' } });
    assert.equal(lookup.body.data.source, 'new');
  });

  it('处方历史：校验规则、写入与查询', async () => {
    const goodRx = {
      od: { sph: '-1.50', cyl: '-0.50', axis: '90', pd: '30.0', ph: '', add: '' },
      os: { sph: '-1.75', cyl: '-0.75', axis: '150', pd: '30.5', ph: '20', add: '' },
    };
    const add = await s.api('POST', '/members/m1/prescriptions', { ...A(), body: { usage: 'far', rx: goodRx } });
    assert.equal(add.status, 201);
    assert.equal(add.body.data.rx.od.sph, '-1.50');

    const bad = await s.api('POST', '/members/m1/prescriptions', {
      ...A(), body: { usage: 'far', rx: { od: { sph: '-1.00', axis: '200', pd: '50' }, os: {} } },
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 40002);
    const cells = bad.body.data.rxErrs.map(e => e.cell).sort();
    assert.deepEqual(cells, ['od_axis', 'od_pd']);

    // 球镜/柱镜/下加自由文本不拦
    const free = await s.api('POST', '/members/m1/prescriptions', {
      ...A(), body: { usage: 'near', rx: { od: { sph: '任意值', cyl: 'abc', add: '+1.25' }, os: {} } },
    });
    assert.equal(free.status, 201);

    const list = await s.api('GET', '/members/m1/prescriptions', A());
    assert.equal(list.status, 200);
    assert.ok(list.body.data.length >= 3);
    assert.equal(list.body.data[0].usage, 'near'); // 新写入的同日期排最前
    const detail = await s.api('GET', '/members/m1', A());
    assert.equal(detail.body.data.rx.od.sph, '任意值'); // 最近一次处方同步到档案
    assert.ok(detail.body.data.prescriptions.length >= 3);
    assert.ok(Array.isArray(detail.body.data.ledger));

    const noMember = await s.api('POST', '/members/not-exist/prescriptions', { ...A(), body: { rx: goodRx } });
    assert.equal(noMember.status, 404);
    assert.equal(noMember.body.code, 40401);
  });

  it('生日提醒：未来 N 天，按天数升序', async () => {
    const r = await s.api('GET', '/members/birthdays?days=365', A());
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.body.data));
    assert.ok(r.body.data.length >= 4);
    assert.ok(r.body.data.every(m => m.status === 'active'));
    assert.ok(!r.body.data.some(m => m.id === 'm7'), 'disabled member excluded');
    for (let i = 0; i < r.body.data.length; i++) {
      assert.ok(r.body.data[i].diff >= 0 && r.body.data[i].diff <= 365);
      if (i) assert.ok(r.body.data[i].diff >= r.body.data[i - 1].diff);
    }
    const three = await s.api('GET', '/members/birthdays?days=3', A());
    assert.ok(three.body.data.every(m => m.diff <= 3));
  });
});
