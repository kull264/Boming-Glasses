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
const today = () => {
  const d = new Date(); const z = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + z(d.getMonth() + 1) + '-' + z(d.getDate());
};

describe('经营看板与分析', () => {
  it('管理员概览：会员数、今日营业额/单数/散客、积分兑换笔数、复购率与种子数据一致', async () => {
    const r = await s.api('GET', '/analytics/overview', A());
    assert.equal(r.status, 200);
    const d = r.body.data;
    assert.equal(d.limited, false);
    assert.equal(d.today, today());
    const activeMembers = s.db.prepare("SELECT COUNT(*) AS c FROM members WHERE status='active'").get().c;
    assert.equal(d.memberTotal, activeMembers);
    const todays = s.db.prepare("SELECT * FROM orders WHERE status IN ('settled','printed') AND date=?").all(today());
    assert.equal(d.todayCount, todays.length);
    assert.equal(d.todayCents, todays.reduce((a, o) => a + o.payable_cents, 0));
    assert.equal(d.todayWalkinCount, todays.filter(o => o.walkin_no).length);
    const exchanges = s.db.prepare("SELECT COUNT(*) AS c FROM points_ledger WHERE reason='exchange' AND reversed=0").get().c;
    assert.equal(d.exchanges, exchanges);
    assert.equal(typeof d.repeatRate, 'number');
    assert.ok(d.repeatRate >= 0 && d.repeatRate <= 100);
    assert.equal(d.birthdaysCount, (await s.api('GET', '/analytics/birthdays?days=3', A())).body.data.length);
  });

  it('员工概览：仅返回本人当日开单，其余指标为 null', async () => {
    const r = await s.api('GET', '/analytics/overview', S());
    assert.equal(r.status, 200);
    const d = r.body.data;
    assert.equal(d.limited, true);
    const mine = s.db.prepare("SELECT * FROM orders WHERE status IN ('settled','printed') AND date=? AND created_by_user_id=?").all(today(), 2);
    assert.equal(d.todayCount, mine.length);
    assert.equal(d.todayCents, mine.reduce((a, o) => a + o.payable_cents, 0));
    for (const k of ['memberTotal', 'newThisMonth', 'exchanges', 'repeatRate', 'todayWalkinCount', 'todayWalkinCents', 'birthdaysCount']) {
      assert.equal(d[k], null, k + ' should be null for staff');
    }
    // 员工无权访问趋势
    const tr = await s.api('GET', '/analytics/trend', S());
    assert.equal(tr.status, 403);
  });

  it('近 7 日趋势：7 个自然日、合计与当日一致、员工 403', async () => {
    const r = await s.api('GET', '/analytics/trend?days=7', A());
    assert.equal(r.status, 200);
    const d = r.body.data;
    assert.equal(d.days, 7);
    assert.equal(d.week.length, 7);
    assert.equal(d.week[6].date, today());
    for (const day of d.week) assert.ok(typeof day.label === 'string' && day.label.length === 1);
    assert.equal(d.totalCents, d.week.reduce((a, x) => a + x.cents, 0));
    assert.equal(d.totalCount, d.week.reduce((a, x) => a + x.count, 0));
    assert.equal(d.week[6].count, s.db.prepare("SELECT COUNT(*) AS c FROM orders WHERE status IN ('settled','printed') AND date=?").get(today()).c);
    // 散客合计口径
    assert.equal(d.walkinCents, d.week.reduce((a, x) => a + x.walkinCents, 0));

    const clamped = await s.api('GET', '/analytics/trend?days=999', A());
    assert.equal(clamped.body.data.week.length, 31);
  });

  it('积分兑换笔数随即时兑换与撤回变化', async () => {
    const before = (await s.api('GET', '/analytics/overview', A())).body.data.exchanges;
    const ex = await s.api('POST', '/members/m2/exchange', { ...A(), body: { giftId: 'g1' } });
    assert.equal(ex.status, 200);
    assert.equal((await s.api('GET', '/analytics/overview', A())).body.data.exchanges, before + 1);
    const undo = await s.api('POST', `/ledger/${ex.body.data.ledger.id}/undo-exchange`, { ...A(), body: {} });
    assert.equal(undo.status, 200);
    assert.equal((await s.api('GET', '/analytics/overview', A())).body.data.exchanges, before);
  });

  it('结算与作废对今日营业额的影响', async () => {
    const before = (await s.api('GET', '/analytics/overview', A())).body.data;
    const settle = await s.api('POST', '/orders', {
      ...A(),
      body: { memberId: 'm4', usage: 'far', items: [{ cat: 'frame', name: '看板统计镜架', qty: 1, unitPriceCents: 50000 }] },
    });
    assert.equal(settle.status, 200);
    const mid = (await s.api('GET', '/analytics/overview', A())).body.data;
    assert.equal(mid.todayCount, before.todayCount + 1);
    assert.equal(mid.todayCents, before.todayCents + 50000);

    const voided = await s.api('POST', `/orders/${settle.body.data.order.id}/void`, { ...A(), body: { confirmText: '镜店' } });
    assert.equal(voided.status, 200);
    const after = (await s.api('GET', '/analytics/overview', A())).body.data;
    assert.equal(after.todayCount, before.todayCount);
    assert.equal(after.todayCents, before.todayCents);
  });

  it('生日提醒接口：未来 N 天、字段包含 diff 与 bd', async () => {
    const r = await s.api('GET', '/analytics/birthdays?days=15', S());
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.body.data));
    for (const m of r.body.data) {
      assert.ok(m.diff >= 0 && m.diff <= 15);
      assert.match(m.bd, /^\d{4}-\d{2}-\d{2}$/);
    }
  });
});
