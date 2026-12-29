'use strict';
const express = require('express');
const { ok } = require('../lib/http');
const { ApiError } = require('../lib/errors');
const { getSettingsRow } = require('../services/common');
const snapSvc = require('../services/snapshot');

module.exports = function systemRoutes({ db, auth }) {
  const r = express.Router();

  r.get('/health', (req, res) => ok(res, { ok: true, time: new Date().toISOString() }));

  // 整库快照（与 localStorage["boming_glasses_db_v1"] 同构）
  r.get('/sync/snapshot', auth.authRequired, auth.adminOnly, (req, res) =>
    ok(res, snapSvc.snapshotOut(db, req.user.storeId)));

  r.put('/sync/snapshot', auth.authRequired, auth.adminOnly, (req, res) => {
    const body = req.body || {};
    const isWrapper = body && typeof body === 'object' && body.snapshot && typeof body.snapshot === 'object';
    const snap = isWrapper ? body.snapshot : body;
    const version = isWrapper ? body.version : body.version;
    if (version === undefined || version === null) throw new ApiError(400, 40003, '缺少 version（乐观锁版本号）');
    const cur = getSettingsRow(db, req.user.storeId);
    if (Number(version) !== cur.version) {
      throw new ApiError(409, 40911, '快照版本冲突，请先拉取最新数据', { currentVersion: cur.version });
    }
    const out = snapSvc.replaceStoreData(db, req.user.storeId, snap, { user: req.user, req, migrate: false });
    ok(res, out);
  });

  // localStorage 整库一次性迁移（无需版本号）
  r.post('/migrate/snapshot', auth.authRequired, auth.adminOnly, (req, res) => {
    const body = req.body || {};
    const snap = body.snapshot && typeof body.snapshot === 'object' ? body.snapshot : body;
    if (!snap || !Array.isArray(snap.members)) throw new ApiError(400, 40003, 'snapshot 需包含 members 数组');
    const out = snapSvc.replaceStoreData(db, req.user.storeId, snap, { user: req.user, req, migrate: true });
    ok(res, out);
  });

  return r;
};
