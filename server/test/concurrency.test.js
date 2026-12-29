'use strict';
const { test, before, after, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');

let s, admin;
before(async () => {
  s = await startServer();
  admin = await s.loginAdmin();
});
after(async () => { await s.close(); });
const A = () => ({ token: admin.accessToken });

describe('并发与幂等', () => {
  it('同一会员并发 6 单带礼品：不重号、不超扣、流水与余额一致', async () => {
    const p0 = (await s.api('GET', '/members/m1', A())).body.data.points;
    const nosBefore = s.db.prepare('SELECT COUNT(*) AS c FROM orders').get().c;
    const requests = [];
    for (let i = 1; i <= 6; i++) {
      requests.push(s.api('POST', '/orders', {
        ...A(),
        headers: { 'Idempotency-Key': 'conc-' + i },
        body: {
          memberId: 'm1', usage: 'far',
          items: [
            { cat: 'frame', name: '并发测试镜架 ' + i, qty: 1, unitPriceCents: 30000 },
            { cat: 'other', name: '镜片清洁液', qty: 1, unitPriceCents: 0, gift: true, giftId: 'g1', giftPoints: 200 },
          ],
        },
      }));
    }
    const results = await Promise.all(requests);
    for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.body));
    const nos = results.map(r => r.body.data.order.no);
    assert.equal(new Set(nos).size, 6, 'order numbers must be unique: ' + nos.join(','));
    assert.equal(s.db.prepare('SELECT COUNT(*) AS c FROM orders').get().c, nosBefore + 6);

    // 每单 +300 -200 = +100，余额与流水完全一致
    const finalPoints = (await s.api('GET', '/members/m1', A())).body.data.points;
    assert.equal(finalPoints, p0 + 6 * 100);
    const ledger = (await s.api('GET', '/members/m1/ledger?size=100', A())).body.data;
    const net = ledger.items.reduce((a, l) => a + l.delta, 0);
    assert.equal(net, finalPoints, 'ledger net sum must equal member points');
    const orderIds = new Set(results.map(r => r.body.data.order.id));
    const rows = ledger.items.filter(l => orderIds.has(l.orderId));
    assert.equal(rows.length, 12, '6 settle + 6 exchange rows');
    // 每条 exchange 的 balanceAfter 等于前一条 settle 的 balanceAfter - 200
    for (const id of orderIds) {
      const settle = rows.find(l => l.orderId === id && l.reason === 'settle');
      const ex = rows.find(l => l.orderId === id && l.reason === 'exchange');
      assert.equal(ex.balanceAfter, settle.balanceAfter - 200);
      assert.equal(ex.reversed, false);
    }
  });

  it('同一 Idempotency-Key 并发 5 次：只生成一张单，全部返回同一订单', async () => {
    const p0 = (await s.api('GET', '/members/m2', A())).body.data.points;
    const count0 = s.db.prepare('SELECT COUNT(*) AS c FROM orders').get().c;
    const body = { memberId: 'm2', usage: 'near', items: [{ cat: 'lens', name: '并发幂等镜片', qty: 1, unitPriceCents: 20000 }] };
    const results = await Promise.all(Array.from({ length: 5 }, () =>
      s.api('POST', '/orders', { ...A(), headers: { 'Idempotency-Key': 'conc-same-key' }, body })));
    for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.body));
    const ids = new Set(results.map(r => r.body.data.order.id));
    assert.equal(ids.size, 1);
    assert.equal(results.filter(r => r.body.data.duplicate === false).length, 1);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS c FROM orders').get().c, count0 + 1);
    assert.equal((await s.api('GET', '/members/m2', A())).body.data.points, p0 + 200);
  });

  it('同一会员并发兑换同一礼品：积分不足时仅允许成功到余额下限', async () => {
    // 新会员只有 350 分，同时发起 4 次 100 分兑换（不同幂等键）→ 最多成功 3 次
    const m = await s.api('POST', '/members', { ...A(), body: { name: '并发兑换客', phone: '13955556666' } });
    const id = m.body.data.id;
    s.db.prepare('UPDATE members SET points=350 WHERE id=?').run(id);
    const g = await s.api('POST', '/gifts', { ...A(), body: { name: '并发兑换礼品', points: 100 } });
    const results = await Promise.all([1, 2, 3, 4].map(() =>
      s.api('POST', `/members/${id}/exchange`, { ...A(), body: { giftId: g.body.data.id } })));
    const okCount = results.filter(r => r.status === 200).length;
    const failCount = results.filter(r => r.status === 409 && r.body.code === 40901).length;
    assert.equal(okCount, 3, JSON.stringify(results.map(r => [r.status, r.body.code])));
    assert.equal(failCount, 1);
    const after = await s.api('GET', '/members/' + id, A());
    assert.equal(after.body.data.points, 50);
    const lg = await s.api('GET', `/members/${id}/ledger?size=100`, A());
    assert.equal(lg.body.data.items.length, 3, 'exactly 3 exchange rows');
    assert.equal(lg.body.data.items.reduce((a, l) => a + l.delta, 0), -300, '350 injected + (-300) ledger = 50');
    assert.equal(lg.body.data.items.reduce((a, l) => a + l.delta, 0) + 350, after.body.data.points);
  });
});
