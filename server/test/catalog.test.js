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

describe('商品 / 门店 / 员工 / 设置', () => {
  it('商品：查询、员工只读、管理员增改与校验', async () => {
    const list = await s.api('GET', '/products', S());
    assert.equal(list.status, 200);
    assert.equal(list.body.data.total, 7);
    const lens = await s.api('GET', '/products?cat=lens&on=true', S());
    assert.equal(lens.body.data.total, 2);
    const kw = await s.api('GET', '/products?q=' + encodeURIComponent('防蓝光'), S());
    assert.equal(kw.body.data.total, 1);

    const deny = await s.api('POST', '/products', { ...S(), body: { cat: 'frame', name: '员工新增', priceCents: 100 } });
    assert.equal(deny.status, 403);
    const denyPatch = await s.api('PATCH', '/products/1', { ...S(), body: { priceCents: 1 } });
    assert.equal(denyPatch.status, 403);

    const badCat = await s.api('POST', '/products', { ...A(), body: { cat: 'watches', name: 'x', priceCents: 100 } });
    assert.equal(badCat.status, 400);
    const badPrice = await s.api('POST', '/products', { ...A(), body: { cat: 'frame', name: 'x', priceCents: -1 } });
    assert.equal(badPrice.status, 400);
    const noName = await s.api('POST', '/products', { ...A(), body: { cat: 'frame', priceCents: 100 } });
    assert.equal(noName.status, 400);

    const add = await s.api('POST', '/products', { ...A(), body: { cat: 'accessory', name: '测试镜盒', spec: '硬壳', priceCents: 4500, stock: 5, on: true } });
    assert.equal(add.status, 201);
    const id = add.body.data.id;
    assert.equal(add.body.data.priceCents, 4500);

    const patch = await s.api('PATCH', '/products/' + id, { ...A(), body: { priceCents: 5000, on: false } });
    assert.equal(patch.status, 200);
    assert.equal(patch.body.data.priceCents, 5000);
    assert.equal(patch.body.data.on, false);

    const off = await s.api('GET', '/products?on=false', A());
    assert.ok(off.body.data.items.some(p => p.id === id));
    const notFound = await s.api('PATCH', '/products/999999', { ...A(), body: { priceCents: 1 } });
    assert.equal(notFound.status, 404);
    assert.equal(notFound.body.code, 40404);
  });

  it('门店信息：查询、管理员修改、店铺编码只读', async () => {
    const r = await s.api('GET', '/store', S());
    assert.equal(r.status, 200);
    assert.equal(r.body.data.code, 'GD-SZ-0042');

    const deny = await s.api('PATCH', '/store', { ...S(), body: { name: '员工改店名' } });
    assert.equal(deny.status, 403);

    const patch = await s.api('PATCH', '/store', { ...A(), body: { name: '明视眼镜旗舰店', code: 'HACK-001', addr: '新地址', tel: '0755-1234' } });
    assert.equal(patch.status, 200);
    assert.equal(patch.body.data.name, '明视眼镜旗舰店');
    assert.equal(patch.body.data.code, 'GD-SZ-0042');
    assert.equal(patch.body.data.addr, '新地址');

    const noName = await s.api('PATCH', '/store', { ...A(), body: { name: '' } });
    assert.equal(noName.status, 400);
    // 还原店名（作废确认文字依赖末两字）
    await s.api('PATCH', '/store', { ...A(), body: { name: '明视眼镜店' } });
  });

  it('员工：列表、邀请（返回初始密码且可登录）、启用/停用同步账号与 session', async () => {
    const deny = await s.api('GET', '/staff', S());
    assert.equal(deny.status, 403);

    const list = await s.api('GET', '/staff', A());
    assert.equal(list.status, 200);
    assert.equal(list.body.data.total, 1);
    assert.equal(list.body.data.items[0].name, '李小雨');
    assert.equal(list.body.data.items[0].accountRole, 'staff');

    const bad = await s.api('POST', '/staff/invite', { ...A(), body: { name: '新员工', phone: '123' } });
    assert.equal(bad.status, 400);

    const inv = await s.api('POST', '/staff/invite', { ...A(), body: { name: '王新', phone: '13700001234' } });
    assert.equal(inv.status, 201);
    const sid = inv.body.data.staff.id;
    const pwd = inv.body.data.initialPassword;
    assert.ok(pwd && pwd.length >= 6);
    assert.equal(inv.body.data.staff.role, '店员');
    assert.equal(inv.body.data.account.role, 'staff');

    // 重复手机号
    const dup = await s.api('POST', '/staff/invite', { ...A(), body: { name: '王新二号', phone: '137 0000 1234' } });
    assert.equal(dup.status, 409);

    // 新员工用初始密码登录
    const login = await s.api('POST', '/auth/login', { body: { phone: '13700001234', password: pwd } });
    assert.equal(login.status, 200);
    assert.equal(login.body.data.user.role, 'staff');
    const staffToken = login.body.data.accessToken;

    // 停用：账号立即失效
    const off = await s.api('PATCH', `/staff/${sid}/toggle`, { ...A(), body: {} });
    assert.equal(off.status, 200);
    assert.equal(off.body.data.enabled, false);
    const afterOff = await s.api('GET', '/auth/me', { token: staffToken });
    assert.equal(afterOff.status, 401);
    const loginOff = await s.api('POST', '/auth/login', { body: { phone: '13700001234', password: pwd } });
    assert.equal(loginOff.status, 403);
    assert.equal(loginOff.body.code, 40105);

    // 重新启用后可登录
    const on = await s.api('PATCH', `/staff/${sid}/toggle`, { ...A(), body: {} });
    assert.equal(on.body.data.enabled, true);
    const loginOn = await s.api('POST', '/auth/login', { body: { phone: '13700001234', password: pwd } });
    assert.equal(loginOn.status, 200);

    const missing = await s.api('PATCH', '/staff/nope/toggle', { ...A(), body: {} });
    assert.equal(missing.status, 404);
  });

  it('设置：读取脱敏、修改需管理员、乐观锁 version、校验', async () => {
    const get = await s.api('GET', '/settings', S());
    assert.equal(get.status, 200);
    assert.equal(get.body.data.ticket, 'standard');
    assert.equal(get.body.data.appLock.on, false);
    assert.ok(!('codeHash' in get.body.data.appLock));
    assert.ok(!JSON.stringify(get.body.data).includes('scrypt'));

    const deny = await s.api('PATCH', '/settings', { ...S(), body: { ticket: 'large' } });
    assert.equal(deny.status, 403);

    const v0 = get.body.data.version;
    const patch = await s.api('PATCH', '/settings', { ...A(), body: { version: v0, ticket: 'large', printerName: '新打印机', wifi: { on: true, dev: '192.168.1.50:9100' }, bt: { on: true, dev: 'CP-58', mac: 'AA:BB:CC:DD:EE:FF' } } });
    assert.equal(patch.status, 200);
    assert.equal(patch.body.data.ticket, 'large');
    assert.equal(patch.body.data.version, v0 + 1);
    assert.equal(patch.body.data.wifi.dev, '192.168.1.50:9100');

    // 旧版本号冲突 409 40911
    const stale = await s.api('PATCH', '/settings', { ...A(), body: { version: v0, ticket: 'slim' } });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 40911);
    assert.equal(stale.body.data.currentVersion, v0 + 1);

    const badTicket = await s.api('PATCH', '/settings', { ...A(), body: { ticket: 'huge' } });
    assert.equal(badTicket.status, 400);
    const badWifi = await s.api('PATCH', '/settings', { ...A(), body: { wifi: { on: true, dev: 'not-an-ip' } } });
    assert.equal(badWifi.status, 400);
  });
});
