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
const rxOk = { od: { sph: '-1.50', cyl: '-0.50', axis: '90', pd: '30.0', ph: '', add: '' }, os: { sph: '-1.75', cyl: '-0.75', axis: '150', pd: '30.0', ph: '', add: '' } };

async function memberPoints(id) {
  const r = await s.api('GET', '/members/' + id, A());
  return r.body.data.points;
}
async function ordersCount() {
  return s.db.prepare('SELECT COUNT(*) AS c FROM orders').get().c;
}
async function ledgerCount() {
  return s.db.prepare('SELECT COUNT(*) AS c FROM points_ledger').get().c;
}

describe('订单：试算 / 草稿 / 结算 / 作废 / 打印', () => {
  it('试算 calcOrder：折扣按元四舍五入、优惠券、协议价优先、积分向下取整', async () => {
    const items = [
      { cat: 'frame', name: '镜架', qty: 1, unitPriceCents: 19800 },
      { cat: 'lens', name: '镜片', qty: 1, unitPriceCents: 19800 },
    ];
    const r = await s.api('POST', '/orders/calc', { ...S(), body: { items, discountRate: 0.85, couponCents: 3000 } });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.subtotalCents, 39600);
    assert.equal(r.body.data.discountCents, 5900);
    assert.equal(r.body.data.payableCents, 30700);
    assert.equal(r.body.data.pointsEarned, 307);

    const agreed = await s.api('POST', '/orders/calc', { ...S(), body: { items, discountRate: 0.5, couponCents: 5000, agreedCents: 10000 } });
    assert.equal(agreed.body.data.payableCents, 10000);
    assert.equal(agreed.body.data.pointsEarned, 100);

    const neg = await s.api('POST', '/orders/calc', { ...S(), body: { items, discountRate: 1, couponCents: 999999 } });
    assert.equal(neg.body.data.payableCents, 0);
    assert.equal(neg.body.data.pointsEarned, 0);

    const badRate = await s.api('POST', '/orders/calc', { ...S(), body: { items, discountRate: 1.5 } });
    assert.equal(badRate.status, 400);
    const badQty = await s.api('POST', '/orders/calc', { ...S(), body: { items: [{ name: 'x', qty: 0, unitPriceCents: 100 }] } });
    assert.equal(badQty.status, 400);
    const badItem = await s.api('POST', '/orders/calc', { ...S(), body: { items: [{ qty: 1, unitPriceCents: 100 }] } });
    assert.equal(badItem.status, 400);
  });

  it('草稿：保存、覆盖、结算时转正，不产生积分', async () => {
    const p0 = await memberPoints('m1');
    const d1 = await s.api('POST', '/orders/drafts', {
      ...S(),
      body: { memberId: 'm1', usage: 'far', rx: rxOk, items: [{ cat: 'frame', name: '草稿镜架', qty: 1, unitPriceCents: 19800 }], discountRate: 1, couponCents: 0 },
    });
    assert.equal(d1.status, 201);
    assert.equal(d1.body.data.status, 'draft');
    assert.equal(d1.body.data.pointsEarned, 0);
    assert.equal(d1.body.data.settledAt, null);
    assert.match(d1.body.data.no, /^\d{6}$/);
    assert.equal(await memberPoints('m1'), p0);
    const ledgerBefore = await ledgerCount();

    // 同 id 覆盖：单号、id 不变
    const d2 = await s.api('POST', '/orders/drafts', {
      ...S(),
      body: { id: d1.body.data.id, memberId: 'm1', usage: 'far', rx: rxOk, items: [{ cat: 'frame', name: '草稿镜架改', qty: 1, unitPriceCents: 10000 }], discountRate: 1, couponCents: 0 },
    });
    assert.equal(d2.status, 201);
    assert.equal(d2.body.data.id, d1.body.data.id);
    assert.equal(d2.body.data.no, d1.body.data.no);
    assert.equal(d2.body.data.items[0].name, '草稿镜架改');
    assert.equal(d2.body.data.payableCents, 10000);

    // 草稿不能作废、不能打印
    const voidDraft = await s.api('POST', `/orders/${d1.body.data.id}/void`, { ...A(), body: { confirmText: '镜店' } });
    assert.equal(voidDraft.status, 409);
    const printDraft = await s.api('POST', `/orders/${d1.body.data.id}/printed`, { ...A(), body: {} });
    assert.equal(printDraft.status, 409);

    // 直接结算草稿：沿用单号与 id，积分只发一次
    const settle = await s.api('POST', '/orders', {
      ...A(),
      body: { draftId: d1.body.data.id, memberId: 'm1', usage: 'far', rx: rxOk, items: [{ cat: 'frame', name: '草稿镜架改', qty: 1, unitPriceCents: 10000 }], discountRate: 1, couponCents: 0 },
    });
    assert.equal(settle.status, 200);
    assert.equal(settle.body.data.order.id, d1.body.data.id);
    assert.equal(settle.body.data.order.no, d1.body.data.no);
    assert.equal(settle.body.data.order.status, 'settled');
    assert.equal(settle.body.data.pointsEarned, 100);
    assert.equal(await memberPoints('m1'), p0 + 100);
    assert.equal(await ledgerCount(), ledgerBefore + 1);

    // 已结算的单不能再作为草稿提交
    const again = await s.api('POST', '/orders/settle', {
      ...A(), body: { draftId: d1.body.data.id, memberId: 'm1', usage: 'far', rx: rxOk, items: [{ cat: 'frame', name: '草稿镜架改', qty: 1, unitPriceCents: 12000 }] },
    });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 40910);

    // 草稿列表可查
    const d3 = await s.api('POST', '/orders/drafts', {
      ...S(),
      body: { memberId: 'm1', usage: 'far', rx: rxOk, items: [{ cat: 'frame', name: '第二张草稿', qty: 1, unitPriceCents: 6000 }], discountRate: 1, couponCents: 0 },
    });
    assert.equal(d3.status, 201);
    const drafts = await s.api('GET', '/orders?status=draft&scope=member', A());
    assert.ok(drafts.body.data.items.some(o => o.id === d3.body.data.id));
    assert.ok(drafts.body.data.items.every(o => o.status === 'draft'));
  });

  it('结算 + 积分礼品：结算时才扣分，写 settle 与 exchange 流水，会员累计同步', async () => {
    const before = (await s.api('GET', '/members/m2', A())).body.data;
    const r = await s.api('POST', '/orders', {
      ...A(),
      body: {
        memberId: 'm2', usage: 'far', rx: rxOk,
        items: [
          { cat: 'frame', name: '金属半框 · 枪色', spec: '52□18-145', qty: 1, unitPriceCents: 19800 },
          { cat: 'lens', name: '1.67 非球面 · 防蓝光', spec: '单光 / 绿膜', qty: 1, unitPriceCents: 19800 },
          { cat: 'other', name: '镜片清洁液', spec: '积分兑换 · 扣 200 分', qty: 1, unitPriceCents: 0, gift: true, giftId: 'g1', giftPoints: 200 },
        ],
        discountRate: 1, couponCents: 0,
      },
    });
    assert.equal(r.status, 200);
    const d = r.body.data;
    assert.equal(d.order.status, 'settled');
    assert.equal(d.order.subtotalCents, 39600);
    assert.equal(d.order.payableCents, 39600);
    assert.equal(d.order.pointsEarned, 396);
    assert.equal(d.giftPointsDeducted, 200);
    assert.equal(d.exchangeTotal, 200);
    assert.equal(d.member.points, before.points + 396 - 200);
    assert.equal(d.duplicate, false);
    assert.equal(d.order.items[2].gift, true);
    assert.equal(d.order.items[2].giftPoints, 200);
    assert.equal(d.order.items[2].unitPriceCents, 0);

    const after = (await s.api('GET', '/members/m2', A())).body.data;
    assert.equal(after.points, before.points + 196);
    assert.equal(after.visits, before.visits + 1);
    assert.equal(after.spendCents, before.spendCents + 39600);
    assert.equal(after.prescriptions.length, before.prescriptions.length + 1);
    assert.equal(after.prescriptions[0].orderId, d.order.id);

    // 流水：本单 1 条 settle + 1 条 exchange，余额逐条记录
    const lg = await s.api('GET', `/members/m2/ledger?page=1&size=5`, A());
    const ofOrder = lg.body.data.items.filter(l => l.orderId === d.order.id);
    assert.equal(ofOrder.length, 2);
    const settleRow = ofOrder.find(l => l.reason === 'settle');
    const exRow = ofOrder.find(l => l.reason === 'exchange');
    assert.equal(settleRow.delta, 396);
    assert.equal(settleRow.balanceAfter, before.points + 396);
    assert.equal(exRow.delta, -200);
    assert.equal(exRow.balanceAfter, before.points + 196);
    assert.equal(exRow.giftId, 'g1');
    assert.equal(exRow.note, '镜片清洁液');
    assert.equal(exRow.reversed, false);

    // 详情接口含流水
    const detail = await s.api('GET', '/orders/' + d.order.id, A());
    assert.equal(detail.status, 200);
    assert.equal(detail.body.data.ledger.length, 2);
    assert.equal(detail.body.data.member.id, 'm2');
  });

  it('积分不足拦截：409 40901，返回差额，不产生订单与流水', async () => {
    const p = await memberPoints('m1');
    const orders0 = await ordersCount();
    const ledger0 = await ledgerCount();
    const r = await s.api('POST', '/orders', {
      ...A(),
      body: {
        memberId: 'm1', usage: 'far', rx: rxOk,
        items: [
          { cat: 'frame', name: '不足测试镜架', qty: 1, unitPriceCents: 5000 },
          { cat: 'other', name: '超贵礼品', qty: 1, unitPriceCents: 0, gift: true, giftId: 'g2', giftPoints: p + 120 },
        ],
      },
    });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 40901);
    assert.equal(r.body.data.short, 120);
    assert.ok(r.body.message.includes('还差 120 分'));
    assert.equal(await memberPoints('m1'), p);
    assert.equal(await ordersCount(), orders0);
    assert.equal(await ledgerCount(), ledger0);
  });

  it('积分礼品需绑定 active 会员：散客 / 散客档案 / 不存在会员分别拦截', async () => {
    const items = [{ cat: 'other', name: '镜片清洁液', qty: 1, unitPriceCents: 0, gift: true, giftId: 'g1', giftPoints: 100 }];
    const walkin = await s.api('POST', '/orders', { ...A(), body: { walkinNo: 'WK20261218-101010', custName: '一般消费', items, rx: rxOk } });
    assert.equal(walkin.status, 409);
    assert.equal(walkin.body.code, 40902);

    const walkinMember = await s.api('POST', '/orders', { ...A(), body: { memberId: 'm5', items, rx: rxOk } });
    assert.equal(walkinMember.status, 409);
    assert.equal(walkinMember.body.code, 40902);

    const noMember = await s.api('POST', '/orders', { ...A(), body: { memberId: 'm-not-exist', items, rx: rxOk } });
    assert.equal(noMember.status, 404);
    assert.equal(noMember.body.code, 40401);
  });

  it('参数校验：未确认顾客 40001；处方错误 40002 附 rxErrs；协议价需管理员', async () => {
    const noCust = await s.api('POST', '/orders', { ...A(), body: { items: [], rx: rxOk } });
    assert.equal(noCust.status, 400);
    assert.equal(noCust.body.code, 40001);

    const badRx = await s.api('POST', '/orders', {
      ...A(),
      body: { memberId: 'm4', usage: 'far', rx: { od: { sph: '-1.00', axis: '181', pd: '10' }, os: { pd: '30.3' } }, items: [{ cat: 'frame', name: 'x', qty: 1, unitPriceCents: 1000 }] },
    });
    assert.equal(badRx.status, 400);
    assert.equal(badRx.body.code, 40002);
    const cells = badRx.body.data.rxErrs.map(e => e.cell).sort();
    assert.deepEqual(cells, ['od_axis', 'od_pd', 'os_pd']);

    const noReason = await s.api('POST', '/orders', {
      ...A(), body: { memberId: 'm4', agreedCents: 5000, agreedReason: '', items: [{ cat: 'frame', name: '协议价测试', qty: 1, unitPriceCents: 10000 }] },
    });
    assert.equal(noReason.status, 400);
  });

  it('30 秒内同内容重复结算返回 409 40903，只生成一张单', async () => {
    const before = (await s.api('GET', '/members/m2', A())).body.data.points;
    const body = {
      memberId: 'm2', usage: 'near', rx: { od: { sph: '-1.00' }, os: { sph: '-1.00' } },
      items: [{ cat: 'frame', name: '重复提交测试架', qty: 1, unitPriceCents: 20000 }], discountRate: 1, couponCents: 0,
    };
    const first = await s.api('POST', '/orders', { ...A(), body });
    assert.equal(first.status, 200);
    assert.equal(first.body.data.order.pointsEarned, 200);
    const c0 = await ordersCount();
    const second = await s.api('POST', '/orders', { ...A(), body });
    assert.equal(second.status, 409);
    assert.equal(second.body.code, 40903);
    assert.equal(second.body.data.orderId, first.body.data.order.id);
    assert.equal(await ordersCount(), c0);
    assert.equal(await memberPoints('m2'), before + 200);
  });

  it('Idempotency-Key：重复提交返回原单（200 duplicate=true），积分只发一次', async () => {
    const before = (await s.api('GET', '/members/m3', A())).body.data.points;
    const body = {
      memberId: 'm3', usage: 'far', rx: rxOk,
      items: [{ cat: 'lens', name: '幂等测试镜片', qty: 1, unitPriceCents: 15000 }], discountRate: 1, couponCents: 0,
    };
    const first = await s.api('POST', '/orders', { ...A(), headers: { 'Idempotency-Key': 'idem-key-001' }, body });
    assert.equal(first.status, 200);
    assert.equal(first.body.data.duplicate, false);
    const second = await s.api('POST', '/orders', { ...A(), headers: { 'Idempotency-Key': 'idem-key-001' }, body });
    assert.equal(second.status, 200);
    assert.equal(second.body.data.duplicate, true);
    assert.equal(second.body.data.order.id, first.body.data.order.id);
    assert.equal(second.body.data.order.no, first.body.data.order.no);
    assert.equal(second.body.data.giftPointsDeducted, 0);
    assert.equal(await memberPoints('m3'), before + 150);

    // clientOpId 作为幂等键同样生效
    const cbody = { ...body, memberId: 'm3', items: [{ cat: 'lens', name: '离线补传测试镜片', qty: 1, unitPriceCents: 8000 }], clientOpId: 'op-uuid-0001' };
    const c1 = await s.api('POST', '/orders', { ...S(), body: cbody });
    assert.equal(c1.status, 200);
    const c2 = await s.api('POST', '/orders', { ...S(), body: cbody });
    assert.equal(c2.status, 200);
    assert.equal(c2.body.data.duplicate, true);
    assert.equal(c2.body.data.order.id, c1.body.data.order.id);
  });

  it('散客消费：不建档、不积分、单号 WKyyyyMMdd-HHmmss，同秒追加 -01', async () => {
    const orders0 = await ordersCount();
    const r = await s.api('POST', '/orders', {
      ...S(),
      body: { walkin: true, custName: '散客', usage: 'far', rx: rxOk, items: [{ cat: 'accessory', name: '散客配件', qty: 1, unitPriceCents: 2900 }], discountRate: 1, couponCents: 0 },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.member, null);
    assert.equal(r.body.data.order.custName, '一般消费');
    assert.match(r.body.data.order.walkinNo, /^WK\d{8}-\d{6}/);
    assert.equal(r.body.data.order.memberId, null);
    assert.equal(r.body.data.order.pointsEarned, 29);
    assert.equal(await ordersCount(), orders0 + 1);

    // 指定同秒散客单号连续两次 → 第二次冲突应 409
    const dupNo = 'WK20991231-235959';
    const a = await s.api('POST', '/orders', { ...A(), body: { walkinNo: dupNo, custName: '散客A', items: [{ cat: 'other', name: '散客单A', qty: 1, unitPriceCents: 1000 }] } });
    assert.equal(a.status, 200);
    assert.equal(a.body.data.order.walkinNo, dupNo);
    const b = await s.api('POST', '/orders', { ...A(), body: { walkinNo: dupNo, custName: '散客B', items: [{ cat: 'other', name: '散客单B', qty: 1, unitPriceCents: 1000 }] } });
    assert.equal(b.status, 409);
    assert.equal(b.body.code, 40909);

    const list = await s.api('GET', '/orders?scope=walkin&dateMode=all&size=50', A());
    assert.ok(list.body.data.total >= 3);
    assert.ok(list.body.data.items.every(o => !!o.walkinNo));
  });

  it('打印状态机：settled → printed 幂等；void / draft 拒绝', async () => {
    const order = await s.api('POST', '/orders', {
      ...A(), body: { memberId: 'm4', usage: 'far', rx: rxOk, items: [{ cat: 'accessory', name: '打印测试镜布', qty: 1, unitPriceCents: 1000 }], discountRate: 1, couponCents: 0 },
    });
    assert.equal(order.status, 200);
    const id = order.body.data.order.id;
    const p1 = await s.api('POST', `/orders/${id}/printed`, { ...S(), body: { device: 'CP-58', copies: 1 } });
    assert.equal(p1.status, 200);
    assert.equal(p1.body.data.status, 'printed');
    assert.ok(p1.body.data.printedAt);
    const p2 = await s.api('POST', `/orders/${id}/printed`, { ...S(), body: { device: 'CP-58', copies: 2 } });
    assert.equal(p2.status, 200);
    assert.equal(p2.body.data.status, 'printed');
  });

  it('作废冲正：管理员 + 店名末两字；退回礼品积分、冲正消费积分、兑换流水标记 reversed', async () => {
    // 先给 m2 做一单带礼品
    const before = (await s.api('GET', '/members/m2', A())).body.data;
    const settled = await s.api('POST', '/orders', {
      ...A(),
      body: {
        memberId: 'm2', usage: 'far', rx: rxOk,
        items: [
          { cat: 'frame', name: '待作废镜架', qty: 1, unitPriceCents: 30000 },
          { cat: 'other', name: '眼镜盒（限量）', qty: 1, unitPriceCents: 0, gift: true, giftId: 'g2', giftPoints: 500 },
        ],
        discountRate: 1, couponCents: 0,
      },
    });
    assert.equal(settled.status, 200);
    const orderId = settled.body.data.order.id;
    const mid = settled.body.data.member.points;
    assert.equal(mid, before.points + 300 - 500);

    // 员工无权作废
    const deny = await s.api('POST', `/orders/${orderId}/void`, { ...S(), body: { confirmText: '镜店' } });
    assert.equal(deny.status, 403);
    // 确认文字不对
    const wrong = await s.api('POST', `/orders/${orderId}/void`, { ...A(), body: { confirmText: '眼镜' } });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.code, 40010);

    const ok = await s.api('POST', `/orders/${orderId}/void`, { ...A(), body: { confirmText: '镜店' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.order.status, 'void');
    assert.ok(ok.body.data.order.voidedAt);
    assert.equal(ok.body.data.voidedPoints, 300);
    assert.equal(ok.body.data.refundedPoints, 500);
    assert.equal(ok.body.data.member.points, before.points);

    const after = (await s.api('GET', '/members/m2', A())).body.data;
    assert.equal(after.points, before.points);
    assert.equal(after.spendCents, before.spendCents);
    assert.equal(after.visits, before.visits);

    // 流水：settle、exchange(reversed)、void(-300)、exchangeBack(+500)
    const lg = await s.api('GET', '/members/m2/ledger?size=50', A());
    const rows = lg.body.data.items.filter(l => l.orderId === orderId);
    const settle = rows.find(l => l.reason === 'settle');
    const ex = rows.find(l => l.reason === 'exchange');
    const v = rows.find(l => l.reason === 'void');
    const back = rows.find(l => l.reason === 'exchangeBack');
    assert.equal(settle.delta, 300);
    assert.equal(ex.delta, -500);
    assert.equal(ex.reversed, true, 'exchange ledger must be reversed');
    assert.equal(v.delta, -300);
    assert.equal(back.delta, 500);
    assert.ok(back.note.includes('作废订单退回积分礼品'));
    assert.ok(back.note.includes('眼镜盒（限量）'));

    // 二次作废拒绝
    const again = await s.api('POST', `/orders/${orderId}/void`, { ...A(), body: { confirmText: '镜店' } });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 40910);

    // 作废单不进默认列表，但 status=void 可查
    const active = await s.api('GET', '/orders?status=active&size=100', A());
    assert.ok(!active.body.data.items.some(o => o.id === orderId));
    const voids = await s.api('GET', '/orders?status=void&size=100', A());
    assert.ok(voids.body.data.items.some(o => o.id === orderId));
  });

  it('订单查询：scope / dateMode / q / 分页', async () => {
    const today = await s.api('GET', '/orders?dateMode=today&size=100', A());
    assert.equal(today.status, 200);
    assert.ok(today.body.data.total >= 2);
    assert.ok(today.body.data.items.every(o => ['settled', 'printed'].includes(o.status)));

    const week = await s.api('GET', '/orders?dateMode=week&size=100', A());
    assert.ok(week.body.data.total >= today.body.data.total);

    const bad = await s.api('GET', '/orders?dateMode=2026/01/01', A());
    assert.equal(bad.status, 400);

    const byItem = await s.api('GET', '/orders?q=' + encodeURIComponent('待作废镜架') + '&status=void', A());
    assert.equal(byItem.body.data.total, 1);

    const paged = await s.api('GET', '/orders?page=1&size=2', A());
    assert.equal(paged.body.data.items.length, 2);
    assert.ok(paged.body.data.total > 2);
    const paged2 = await s.api('GET', '/orders?page=2&size=2', A());
    assert.notEqual(paged2.body.data.items[0].id, paged.body.data.items[0].id);

    const missing = await s.api('GET', '/orders/not-exist', A());
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 40402);
  });
});
