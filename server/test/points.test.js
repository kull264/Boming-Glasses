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

async function points(id) {
  return (await s.api('GET', '/members/' + id, A())).body.data.points;
}
async function ledgerOf(id, qs = '') {
  return (await s.api('GET', `/members/${id}/ledger?size=100${qs}`, A())).body.data;
}

describe('积分与礼品', () => {
  it('礼品清单：读取、新增、修改、删除与校验', async () => {
    const list = await s.api('GET', '/gifts', S());
    assert.equal(list.status, 200);
    assert.equal(list.body.data.total, 3);
    assert.equal(list.body.data.items[0].id, 'g1');

    // 校验
    for (const body of [
      { name: '', points: 100 },
      { name: '测试', points: 0 },
      { name: '测试', points: -5 },
      { name: '测试', points: 1.5 },
      { name: '测试', points: 1000000 },
      { name: '测试', points: 'abc' },
    ]) {
      const bad = await s.api('POST', '/gifts', { ...A(), body });
      assert.equal(bad.status, 400, JSON.stringify(body));
      assert.equal(bad.body.code, 40003);
    }

    const add = await s.api('POST', '/gifts', { ...A(), body: { name: '测试礼品', points: '300', note: '限量', emoji: '🎁', bg: '#fff' } });
    assert.equal(add.status, 201);
    assert.equal(add.body.data.points, 300);
    const gid = add.body.data.id;

    const patch = await s.api('PATCH', '/gifts/' + gid, { ...A(), body: { points: 350, note: '改备注' } });
    assert.equal(patch.status, 200);
    assert.equal(patch.body.data.points, 350);
    assert.equal(patch.body.data.note, '改备注');

    const badPatch = await s.api('PATCH', '/gifts/' + gid, { ...A(), body: { points: 0 } });
    assert.equal(badPatch.status, 400);

    const missing = await s.api('PATCH', '/gifts/nope', { ...A(), body: { points: 10 } });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 40403);

    const del = await s.api('DELETE', '/gifts/' + gid, A());
    assert.equal(del.status, 200);
    assert.equal(del.body.data.deleted, true);
    const delAgain = await s.api('DELETE', '/gifts/' + gid, A());
    assert.equal(delAgain.status, 404);
    const after = await s.api('GET', '/gifts', A());
    assert.equal(after.body.data.total, 3);
  });

  it('即时兑换：扣分并写 exchange 流水（不关联订单）', async () => {
    const p0 = await points('m1');
    const r = await s.api('POST', '/members/m1/exchange', { ...S(), body: { giftId: 'g1' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.points, p0 - 200);
    assert.equal(r.body.data.ledger.delta, -200);
    assert.equal(r.body.data.ledger.reason, 'exchange');
    assert.equal(r.body.data.ledger.orderId, null);
    assert.equal(r.body.data.ledger.giftId, 'g1');
    assert.equal(r.body.data.ledger.note, '镜片清洁液');
    assert.equal(r.body.data.ledger.balanceAfter, p0 - 200);
    assert.equal(r.body.data.ledger.reversed, false);
    assert.equal(await points('m1'), p0 - 200);
  });

  it('即时兑换拦截：积分不足 409 40901；散客/停用会员 409 40902；礼品不存在 404', async () => {
    const p = await points('m1');
    const rich = await s.api('POST', '/gifts', { ...A(), body: { name: '超贵礼品', points: 999999 } });
    const r = await s.api('POST', '/members/m1/exchange', { ...A(), body: { giftId: rich.body.data.id } });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 40901);
    assert.equal(r.body.data.short, 999999 - p);
    assert.equal(await points('m1'), p);

    const walkin = await s.api('POST', '/members/m5/exchange', { ...A(), body: { giftId: 'g1' } });
    assert.equal(walkin.status, 409);
    assert.equal(walkin.body.code, 40902);

    const noGift = await s.api('POST', '/members/m1/exchange', { ...A(), body: { giftId: 'nope' } });
    assert.equal(noGift.status, 404);
    assert.equal(noGift.body.code, 40403);

    const noMember = await s.api('POST', '/members/nope/exchange', { ...A(), body: { giftId: 'g1' } });
    assert.equal(noMember.status, 404);
    assert.equal(noMember.body.code, 40401);
  });

  it('撤回即时兑换：标记 reversed、写 exchangeBack、返还积分；重复撤回报 409', async () => {
    const p0 = await points('m3');
    const ex = await s.api('POST', '/members/m3/exchange', { ...A(), body: { giftId: 'g3' } });
    assert.equal(ex.status, 200);
    const ledgerId = ex.body.data.ledger.id;
    assert.equal(await points('m3'), p0 - 100);

    const undo = await s.api('POST', `/ledger/${ledgerId}/undo-exchange`, { ...S(), body: {} });
    assert.equal(undo.status, 200);
    assert.equal(undo.body.data.reversed, ledgerId);
    assert.equal(undo.body.data.points, p0);
    assert.equal(undo.body.data.ledger.reason, 'exchangeBack');
    assert.equal(undo.body.data.ledger.delta, 100);
    assert.equal(undo.body.data.ledger.refId, ledgerId);
    assert.equal(undo.body.data.ledger.note, '撤回兑换：免费维修调整');
    assert.equal(undo.body.data.member.points, p0);
    assert.equal(await points('m3'), p0);

    const twice = await s.api('POST', `/ledger/${ledgerId}/undo-exchange`, { ...A(), body: {} });
    assert.equal(twice.status, 409);
    assert.equal(twice.body.code, 40906);

    const missing = await s.api('POST', '/ledger/nope/undo-exchange', { ...A(), body: {} });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 40405);

    // 流水里原记录 reversed=true，返还记录 refId 指向原记录
    const lg = await ledgerOf('m3');
    const orig = lg.items.find(l => l.id === ledgerId);
    assert.equal(orig.reversed, true);
    const back = lg.items.find(l => l.refId === ledgerId);
    assert.equal(back.reason, 'exchangeBack');
  });

  it('只能撤回最近一次即时兑换；结算礼品流水不能走撤回接口', async () => {
    const p0 = await points('m4');
    const ex1 = await s.api('POST', '/members/m4/exchange', { ...A(), body: { giftId: 'g3' } }); // -100
    const ex2 = await s.api('POST', '/members/m4/exchange', { ...A(), body: { giftId: 'g1' } }); // -200
    assert.equal(ex1.status, 200);
    assert.equal(ex2.status, 200);

    // 先撤较早的一笔 → 40905
    const oldUndo = await s.api('POST', `/ledger/${ex1.body.data.ledger.id}/undo-exchange`, { ...A(), body: {} });
    assert.equal(oldUndo.status, 409);
    assert.equal(oldUndo.body.code, 40905);

    // 撤最新的一笔成功
    const undo2 = await s.api('POST', `/ledger/${ex2.body.data.ledger.id}/undo-exchange`, { ...A(), body: {} });
    assert.equal(undo2.status, 200);
    assert.equal(undo2.body.data.points, p0 - 100);

    // 现在第一笔成为最近一次未撤回兑换，可撤回
    const undo1 = await s.api('POST', `/ledger/${ex1.body.data.ledger.id}/undo-exchange`, { ...A(), body: {} });
    assert.equal(undo1.status, 200);
    assert.equal(undo1.body.data.points, p0);

    // 结算产生的礼品兑换流水：禁止走撤回接口
    const settled = await s.api('POST', '/orders', {
      ...A(),
      body: {
        memberId: 'm4', usage: 'far',
        items: [
          { cat: 'frame', name: '撤回测试镜架', qty: 1, unitPriceCents: 10000 },
          { cat: 'other', name: '免费维修调整', qty: 1, unitPriceCents: 0, gift: true, giftId: 'g3', giftPoints: 100 },
        ],
      },
    });
    assert.equal(settled.status, 200);
    const ofOrder = (await ledgerOf('m4')).items.find(l => l.orderId === settled.body.data.order.id && l.reason === 'exchange');
    assert.ok(ofOrder);
    const deny = await s.api('POST', `/ledger/${ofOrder.id}/undo-exchange`, { ...A(), body: {} });
    assert.equal(deny.status, 409);
    assert.equal(deny.body.code, 40904);

    // 非 exchange 流水也拒绝
    const settleRow = (await ledgerOf('m4')).items.find(l => l.orderId === settled.body.data.order.id && l.reason === 'settle');
    const notEx = await s.api('POST', `/ledger/${settleRow.id}/undo-exchange`, { ...A(), body: {} });
    assert.equal(notEx.status, 409);
    assert.equal(notEx.body.code, 40906);
  });

  it('积分流水查询：按 reason / reversed 过滤、分页与汇总余额', async () => {
    const all = await ledgerOf('m1');
    assert.ok(all.total >= 5);
    assert.equal(all.points, await points('m1'));
    assert.equal(all.page, 1);

    const ex = await ledgerOf('m1', '&reason=exchange');
    assert.ok(ex.items.length >= 1);
    assert.ok(ex.items.every(l => l.reason === 'exchange'));

    const back = await ledgerOf('m1', '&reason=exchangeBack');
    assert.ok(back.items.every(l => l.reason === 'exchangeBack'));

    const bad = await s.api('GET', '/members/m1/ledger?reason=hack', A());
    assert.equal(bad.status, 400);

    const paged = await s.api('GET', '/members/m1/ledger?page=1&size=2', A());
    assert.equal(paged.body.data.items.length, 2);
    const paged2 = await s.api('GET', '/members/m1/ledger?page=2&size=2', A());
    assert.notEqual(paged2.body.data.items[0].id, paged.body.data.items[0].id);

    const noMember = await s.api('GET', '/members/nope/ledger', A());
    assert.equal(noMember.status, 404);
  });

  it('删除礼品不改写已产生的积分流水', async () => {
    const g = await s.api('POST', '/gifts', { ...A(), body: { name: '临时礼品', points: 50 } });
    const ex = await s.api('POST', '/members/m1/exchange', { ...A(), body: { giftId: g.body.data.id } });
    assert.equal(ex.status, 200);
    const ledgerId = ex.body.data.ledger.id;
    const del = await s.api('DELETE', '/gifts/' + g.body.data.id, A());
    assert.equal(del.status, 200);
    const lg = await ledgerOf('m1');
    const row = lg.items.find(l => l.id === ledgerId);
    assert.ok(row, 'ledger row must remain after gift deletion');
    assert.equal(row.giftId, g.body.data.id);
  });
});
