'use strict';
const { test, before, after, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');

let s;
before(async () => { s = await startServer(); });
after(async () => { await s.close(); });

describe('认证与权限', () => {
  it('管理员登录成功，返回 token、用户、门店与应用锁状态', async () => {
    const r = await s.api('POST', '/auth/login', { body: { phone: '13884719265', password: 'bm123456', role: 'admin' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.code, 0);
    const d = r.body.data;
    assert.ok(d.accessToken && d.refreshToken);
    assert.equal(d.user.role, 'admin');
    assert.equal(d.user.storeCode, 'GD-SZ-0042');
    assert.equal(d.store.name, '明视眼镜店');
    assert.equal(d.appLock.on, false);
    // token 内不含密码哈希
    assert.ok(!JSON.stringify(r.body).includes('scrypt'));
  });

  it('密码错误与账号不存在统一提示，不区分原因', async () => {
    const a = await s.api('POST', '/auth/login', { body: { phone: '13884719265', password: 'wrong' } });
    assert.equal(a.status, 401);
    assert.equal(a.body.code, 40102);
    assert.equal(a.body.message, '账号或密码不对');
    const b = await s.api('POST', '/auth/login', { body: { phone: '13000000000', password: 'bm123456' } });
    assert.equal(b.status, 401);
    assert.equal(b.body.message, '账号或密码不对');
  });

  it('角色不匹配按登录失败处理', async () => {
    const r = await s.api('POST', '/auth/login', { body: { phone: '13884719265', password: 'bm123456', role: 'staff' } });
    assert.equal(r.status, 401);
    assert.equal(r.body.code, 40102);
  });

  it('连续 5 次失败锁定 10 分钟', async () => {
    for (let i = 0; i < 5; i++) {
      const r = await s.api('POST', '/auth/login', { body: { phone: '13900001111', password: 'bad' } });
      assert.ok([401, 423].includes(r.status));
      if (i === 4) {
        assert.equal(r.status, 423);
        assert.equal(r.body.code, 40103);
      }
    }
    const ok = await s.api('POST', '/auth/login', { body: { phone: '13900001111', password: 'bm123456' } });
    assert.equal(ok.status, 423);
    // 直接清锁，避免影响后续用例
    s.db.prepare("UPDATE users SET failed_count=0, locked_until=NULL WHERE phone='13900001111'").run();
    const again = await s.api('POST', '/auth/login', { body: { phone: '13900001111', password: 'bm123456' } });
    assert.equal(again.status, 200);
  });

  it('未登录访问受保护接口返回 401', async () => {
    const r = await s.api('GET', '/members');
    assert.equal(r.status, 401);
    assert.equal(r.body.code, 40101);
    const bad = await s.api('GET', '/members', { token: 'not-a-token' });
    assert.equal(bad.status, 401);
  });

  it('me、refresh、logout 与 token 失效', async () => {
    const d = await s.loginAdmin();
    const me = await s.api('GET', '/auth/me', { token: d.accessToken });
    assert.equal(me.status, 200);
    assert.equal(me.body.data.user.name, '店主');

    const ref = await s.api('POST', '/auth/refresh', { body: { refreshToken: d.refreshToken } });
    assert.equal(ref.status, 200);
    assert.ok(ref.body.data.accessToken);

    // 旧 refresh token 已轮换
    const old = await s.api('POST', '/auth/refresh', { body: { refreshToken: d.refreshToken } });
    assert.equal(old.status, 401);

    const out = await s.api('POST', '/auth/logout', { token: ref.body.data.accessToken });
    assert.equal(out.status, 200);
    const after = await s.api('GET', '/members', { token: ref.body.data.accessToken });
    assert.equal(after.status, 401);
  });

  it('员工越权访问管理接口返回 403 40301', async () => {
    const st = await s.loginStaff();
    const cases = [
      ['POST', '/gifts', { name: '违规礼品', points: 10 }],
      ['POST', '/products', { cat: 'frame', name: '违规', priceCents: 100 }],
      ['GET', '/staff'],
      ['GET', '/exports?scope=member&format=csv'],
      ['PATCH', '/store', { name: '改名' }],
      ['GET', '/analytics/trend'],
      ['GET', '/sync/snapshot'],
      ['POST', '/settings/app-lock', { on: true, code: '1234' }],
    ];
    for (const [method, path, body] of cases) {
      const r = await s.api(method, path, { token: st.accessToken, body });
      assert.equal(r.status, 403, `${method} ${path} => ${r.status}`);
      assert.equal(r.body.code, 40301);
    }
    // 员工可以正常查询会员
    const ok = await s.api('GET', '/members', { token: st.accessToken });
    assert.equal(ok.status, 200);
  });

  it('员工不能修改协议价（changePrice）', async () => {
    const st = await s.loginStaff();
    const r = await s.api('POST', '/orders/calc', { token: st.accessToken, body: { items: [], agreedCents: 100 } });
    // calc 仅试算允许；结算时拦截
    assert.equal(r.status, 200);
    const settle = await s.api('POST', '/orders', {
      token: st.accessToken,
      body: {
        memberId: 'm1', usage: 'far', rx: {}, discountRate: 1, couponCents: 0, agreedCents: 100, agreedReason: '员工擅自改价',
        items: [{ cat: 'frame', name: '测试镜架', qty: 1, unitPriceCents: 10000 }],
      },
    });
    assert.equal(settle.status, 403);
    assert.equal(settle.body.code, 40301);
  });

  it('应用锁：开启、校验、错误锁定、修改密码、关闭', async () => {
    const ad = await s.loginAdmin();
    // 开启需要 4~6 位数字
    const bad = await s.api('POST', '/auth/app-lock/change', { token: ad.accessToken, body: { on: true, code: 'abc' } });
    assert.equal(bad.status, 400);
    // 员工无权开启
    const st = await s.loginStaff();
    const deny = await s.api('POST', '/settings/app-lock', { token: st.accessToken, body: { on: true, code: '1234' } });
    assert.equal(deny.status, 403);

    const on = await s.api('POST', '/auth/app-lock/change', { token: ad.accessToken, body: { on: true, code: '2468', auto: '5 分钟', bio: false } });
    assert.equal(on.status, 200);
    assert.equal(on.body.data.on, true);
    assert.equal(on.body.data.bio, false);

    const wrong = await s.api('POST', '/auth/app-lock/verify', { token: ad.accessToken, body: { code: '0000' } });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.code, 40104);

    const right = await s.api('POST', '/auth/app-lock/verify', { token: ad.accessToken, body: { code: '2468' } });
    assert.equal(right.status, 200);
    assert.ok(right.body.data.lockToken);

    // 修改密码需当前密码或 lockToken
    const noCur = await s.api('POST', '/auth/app-lock/change', { token: ad.accessToken, body: { on: true, code: '1357' } });
    assert.equal(noCur.status, 401);
    const withCur = await s.api('POST', '/auth/app-lock/change', { token: ad.accessToken, body: { on: true, currentCode: '2468', code: '1357' } });
    assert.equal(withCur.status, 200);
    const verifyNew = await s.api('POST', '/auth/app-lock/verify', { token: ad.accessToken, body: { code: '1357' } });
    assert.equal(verifyNew.status, 200);

    // 关闭
    const off = await s.api('POST', '/auth/app-lock/change', { token: ad.accessToken, body: { on: false } });
    assert.equal(off.status, 200);
    assert.equal(off.body.data.on, false);
    const verifyOff = await s.api('POST', '/auth/app-lock/verify', { token: ad.accessToken, body: { code: '1357' } });
    assert.equal(verifyOff.status, 400);
  });
});
