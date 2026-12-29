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

describe('整库快照与数据迁移', () => {
  it('GET /sync/snapshot：与 localStorage 同构，积分余额与流水对账一致，员工 403', async () => {
    const deny = await s.api('GET', '/sync/snapshot', S());
    assert.equal(deny.status, 403);

    const r = await s.api('GET', '/sync/snapshot', A());
    assert.equal(r.status, 200);
    const d = r.body.data;
    assert.equal(d.v, 2);
    assert.ok(d.version >= 1);
    assert.equal(d.store.code, 'GD-SZ-0042');
    assert.equal(d.users.length, 2);
    assert.ok(d.users.every(u => u.pwd === '' && !('password_hash' in u)));
    assert.equal(d.members.length, 7);
    assert.ok(d.members.every(m => Array.isArray(m.prescriptions) && (m.phone.length === 11 || m.phone === '')));
    assert.equal(d.products.length, 7);
    assert.equal(d.gifts.length, 3);
    assert.equal(d.orders.length, 20);
    assert.ok(d.orders.every(o => Array.isArray(o.items) && o.items.length === 2));
    assert.equal(d.ledger.length, 20);
    assert.equal(d.seq.orderNo, 252);
    assert.equal(d.settings.ticket, 'standard');
    assert.equal(d.settings.appLock.on, false);

    const pointsSum = d.members.reduce((a, m) => a + m.points, 0);
    const ledgerSum = d.ledger.reduce((a, l) => a + l.delta, 0);
    assert.equal(pointsSum, ledgerSum, 'members.points must equal ledger sum');
    assert.equal(d.orders.reduce((a, o) => a + o.payableCents, 0), s.db.prepare('SELECT COALESCE(SUM(payable_cents),0) AS s FROM orders').get().s);
  });

  it('PUT /sync/snapshot：版本乐观锁 409，覆盖数据后对账一致、版本递增', async () => {
    const snap = (await s.api('GET', '/sync/snapshot', A())).body.data;
    const version = snap.version;
    snap.members.push({
      id: 'mx1', no: 'MX0001', name: '快照新客', gender: '男', age: 30, phone: '', bday: '', note: '', tag: '',
      color: '#0ea5e9', type: 'member', points: 0, spendCents: 0, visits: 0, lastVisit: '', status: 'active',
      rx: {}, prescriptions: [], createdAt: '2026-12-18',
    });
    snap.store.name = '明视眼镜测试店';
    snap.settings.ticket = 'slim';
    snap.gifts = snap.gifts.filter(g => g.id !== 'g3');

    const noVer = await s.api('PUT', '/sync/snapshot', { ...A(), body: { snapshot: snap } });
    assert.equal(noVer.status, 400);

    const stale = await s.api('PUT', '/sync/snapshot', { ...A(), body: { version: version - 1, snapshot: snap } });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 40911);
    assert.equal(stale.body.data.currentVersion, version);

    const put = await s.api('PUT', '/sync/snapshot', { ...A(), body: { version, snapshot: snap } });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(put.body.data.version, version + 1);
    const rep = put.body.data.report;
    assert.equal(rep.members, 8);
    assert.equal(rep.orders, 20);
    assert.equal(rep.gifts, 2);
    assert.equal(rep.pointsConsistent, true);

    const after = (await s.api('GET', '/sync/snapshot', A())).body.data;
    assert.equal(after.version, version + 1);
    assert.equal(after.members.length, 8);
    assert.ok(after.members.some(m => m.id === 'mx1' && m.name === '快照新客'));
    assert.equal(after.store.name, '明视眼镜测试店');
    assert.equal(after.settings.ticket, 'slim');
    assert.equal(after.gifts.length, 2);
    // 新成员的积分流水一致
    const ps = after.members.reduce((a, m) => a + m.points, 0);
    const ls = after.ledger.reduce((a, l) => a + l.delta, 0);
    assert.equal(ps, ls);

    // 用旧版本再次提交仍冲突
    const stale2 = await s.api('PUT', '/sync/snapshot', { ...A(), body: { version, snapshot: snap } });
    assert.equal(stale2.status, 409);

    // 还原门店名
    snap.store.name = '明视眼镜店';
    const restore = await s.api('PUT', '/sync/snapshot', { ...A(), body: { version: version + 1, snapshot: snap } });
    assert.equal(restore.status, 200);
  });

  it('快照结构校验：重复 id、重复单号、流水引用不存在会员、非法礼品积分、缺字段均 400 且不落库', async () => {
    const baseSnap = (await s.api('GET', '/sync/snapshot', A())).body.data;
    const version = baseSnap.version;
    const clone = () => JSON.parse(JSON.stringify(baseSnap));

    const cases = [];
    let snap = clone(); snap.members.push({ ...snap.members[0] }); cases.push(['重复会员 id', snap]);
    snap = clone(); snap.members[1].no = snap.members[0].no; cases.push(['重复会员 ID', snap]);
    snap = clone(); snap.orders.push({ ...snap.orders[0], id: 'odup' }); cases.push(['重复订单号', snap]);
    snap = clone(); snap.ledger.push({ id: 'lbad', memberId: 'ghost', delta: 10, reason: 'settle', balanceAfter: 10 }); cases.push(['流水引用不存在会员', snap]);
    snap = clone(); snap.gifts[0].points = 0; cases.push(['礼品积分为 0', snap]);
    snap = clone(); snap.members = 'oops'; cases.push(['members 非数组', snap]);
    snap = clone(); snap.orders[0].items = [{ qty: 1, unitPriceCents: 100 }]; cases.push(['商品行缺名称', snap]);

    for (const [label, bad] of cases) {
      const r = await s.api('PUT', '/sync/snapshot', { ...A(), body: { version, snapshot: bad } });
      assert.equal(r.status, 400, label + ' => ' + r.status + ' ' + JSON.stringify(r.body));
      assert.equal(r.body.code, 40003);
    }
    const cur = (await s.api('GET', '/sync/snapshot', A())).body.data;
    assert.equal(cur.version, version, 'failed validation must not bump version');
    assert.equal(cur.members.length, 8);
  });

  it('POST /migrate/snapshot：导入前端 localStorage 整库，生成对账报告，不改登录账号，应用锁生效', async () => {
    const frontendSnapshot = {
      v: 2,
      store: { name: '迁移测试眼镜店', code: 'GD-SZ-0042', addr: '迁移地址', tel: '0755-0000', since: '2024-01' },
      users: [{ phone: '13884719265', pwd: 'bm999999', role: 'admin', name: '前端店主', on: true }],
      staff: [{ id: 's9', name: '迁移员工', phone: '139 1111 2222', role: '店员', orders: 5, on: true }],
      members: [
        {
          id: 'mig1', no: '1380000111120240101', name: '迁移会员', gender: '女', age: 33, phone: '13800001111',
          bday: '1993-05-06', note: '来自旧库', tag: 'VIP', type: 'member', points: 198, spendCents: 19800,
          visits: 1, lastVisit: '2026-12-01', status: 'active',
          rx: { od: { sph: '-1.00', cyl: '-0.50', axis: '90', pd: '30.0', ph: '', add: '' }, os: { sph: '-1.25', cyl: '-0.75', axis: '95', pd: '30.5', ph: '', add: '' } },
          prescriptions: [{ id: 'rxmig1', date: '2026-12-01', usage: 'far', rx: { od: { sph: '-1.00' }, os: { sph: '-1.25' } }, orderId: 'omig1' }],
          createdAt: '2024-01-01',
        },
        {
          id: 'mig2', no: 'M19900101ABCD', name: '无号迁移客', gender: '男', age: 36, phone: '', bday: '1990-01-01',
          note: '', tag: '', type: 'member', points: 0, spendCents: 0, visits: 0, lastVisit: '', status: 'active', rx: {}, prescriptions: [], createdAt: '2025-06-01',
        },
      ],
      products: [{ id: 1, cat: 'frame', name: '迁移镜架', spec: '50□18-142', priceCents: 19800, stock: 9, on: true }],
      gifts: [{ id: 'g1', name: '迁移礼品', points: 200, emoji: '🎁', bg: '#fffbeb', note: '' }],
      orders: [{
        id: 'omig1', no: '000301', memberId: 'mig1', walkinNo: null, custName: '迁移会员', date: '2026-12-01', usage: 'far',
        rx: { od: { sph: '-1.00' }, os: { sph: '-1.25' } },
        items: [{ cat: 'frame', name: '迁移镜架', spec: '50□18-142', qty: 1, unitPriceCents: 19800, amountCents: 19800, productId: 1 }],
        subtotalCents: 19800, discountRate: 1, discountCents: 0, couponCents: 0, payableCents: 19800, pointsEarned: 198,
        status: 'settled', createdBy: 'admin', createdAt: '2026-12-01 10:00:00', settledAt: '2026-12-01 10:00:00',
        printedAt: null, voidedAt: null, agreed: false, agreedReason: '',
      }],
      ledger: [{ id: 'lmig1', memberId: 'mig1', delta: 198, reason: 'settle', balanceAfter: 198, orderId: 'omig1', at: '2026-12-01 10:00:00' }],
      settings: {
        ticket: 'large', printerName: '迁移打印机', bt: { on: false, dev: '', mac: '' }, wifi: { on: false, dev: '' },
        appLock: { on: true, code: '4321', auto: '1 分钟', bio: true, fail: 0, lockedUntil: 0 },
        exportLog: [], importLog: [],
      },
      seq: { orderNo: 301, memberSeq: 9 },
    };

    const deny = await s.api('POST', '/migrate/snapshot', { ...S(), body: { snapshot: frontendSnapshot } });
    assert.equal(deny.status, 403);

    const r = await s.api('POST', '/migrate/snapshot', { ...A(), body: { snapshot: frontendSnapshot } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const rep = r.body.data.report;
    assert.equal(rep.members, 2);
    assert.equal(rep.prescriptions, 1);
    assert.equal(rep.products, 1);
    assert.equal(rep.gifts, 1);
    assert.equal(rep.orders, 1);
    assert.equal(rep.orderItems, 1);
    assert.equal(rep.ledger, 1);
    assert.equal(rep.membersPointsSum, 198);
    assert.equal(rep.ledgerNetSum, 198);
    assert.equal(rep.pointsConsistent, true);
    assert.equal(rep.orderPayableSum, 19800);

    // 快照读回一致
    const after = (await s.api('GET', '/sync/snapshot', A())).body.data;
    assert.equal(after.members.length, 2);
    assert.equal(after.orders.length, 1);
    assert.equal(after.orders[0].no, '000301');
    assert.equal(after.orders[0].items[0].name, '迁移镜架');
    assert.equal(after.members.find(m => m.id === 'mig1').points, 198);
    assert.equal(after.members.find(m => m.id === 'mig1').prescriptions.length, 1);
    assert.equal(after.store.name, '迁移测试眼镜店');
    assert.equal(after.settings.ticket, 'large');
    assert.equal(after.seq.orderNo, 301);
    assert.equal(after.seq.memberSeq, 9);

    // 登录账号保持原样：旧密码可登录，前端快照里的明文密码不生效
    const oldPwd = await s.api('POST', '/auth/login', { body: { phone: '13884719265', password: 'bm123456' } });
    assert.equal(oldPwd.status, 200);
    assert.equal(oldPwd.body.data.user.name, '店主');
    const snapPwd = await s.api('POST', '/auth/login', { body: { phone: '13884719265', password: 'bm999999' } });
    assert.equal(snapPwd.status, 401);

    // 快照中的应用锁密码生效
    const me = await s.api('GET', '/auth/me', A());
    assert.equal(me.body.data.appLock.on, true);
    const wrong = await s.api('POST', '/auth/app-lock/verify', { ...A(), body: { code: '0000' } });
    assert.equal(wrong.status, 401);
    const right = await s.api('POST', '/auth/app-lock/verify', { ...A(), body: { code: '4321' } });
    assert.equal(right.status, 200);

    // 迁移后单号接着 seq 递增
    const newOrder = await s.api('POST', '/orders', {
      ...A(), body: { memberId: 'mig2', usage: 'far', items: [{ cat: 'frame', name: '迁移后新单', qty: 1, unitPriceCents: 10000 }] },
    });
    assert.equal(newOrder.status, 200);
    assert.equal(newOrder.body.data.order.no, '000302');
  });

  it('迁移对账：旧库无流水时报告 pointsConsistent=false 但仍可导入', async () => {
    const inconsistent = {
      v: 2,
      store: { name: '明视眼镜店', code: 'GD-SZ-0042', addr: '', tel: '', since: '2023-04' },
      staff: [],
      members: [{
        id: 'old1', no: 'OLD0001', name: '旧库会员', gender: '男', age: 40, phone: '', bday: '', note: '', tag: '', type: 'member',
        points: 500, spendCents: 50000, visits: 2, lastVisit: '2026-11-01', status: 'active', rx: {}, prescriptions: [], createdAt: '2023-04-01',
      }],
      products: [], gifts: [], orders: [], ledger: [],
      settings: { ticket: 'standard', printerName: '', bt: { on: false, dev: '', mac: '' }, wifi: { on: false, dev: '' }, appLock: { on: false, code: '', auto: '1 分钟', bio: true, fail: 0, lockedUntil: 0 }, exportLog: [], importLog: [] },
      seq: { orderNo: 10, memberSeq: 1 },
    };
    const r = await s.api('POST', '/migrate/snapshot', { ...A(), body: inconsistent });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.report.membersPointsSum, 500);
    assert.equal(r.body.data.report.ledgerNetSum, 0);
    assert.equal(r.body.data.report.pointsConsistent, false);
    const snap = (await s.api('GET', '/sync/snapshot', A())).body.data;
    assert.equal(snap.members.length, 1);
    assert.equal(snap.members[0].points, 500);
  });
});
