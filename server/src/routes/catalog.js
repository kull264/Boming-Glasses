'use strict';
const express = require('express');
const { ok, created } = require('../lib/http');
const svc = require('../services/catalog');
const authSvc = require('../services/auth');

module.exports = function catalogRoutes({ db, cfg, auth }) {
  const r = express.Router();

  // 商品
  r.get('/products', auth.authRequired, (req, res) => {
    const items = svc.listProducts(db, req.user.storeId, req.query);
    ok(res, { items, total: items.length });
  });
  r.post('/products', auth.authRequired, auth.guard('productWrite'), (req, res) =>
    created(res, svc.createProduct(db, req.user.storeId, req.body || {}, req)));
  r.patch('/products/:id', auth.authRequired, auth.guard('productWrite'), (req, res) =>
    ok(res, svc.updateProduct(db, req.user.storeId, req.params.id, req.body || {}, req)));

  // 门店
  r.get('/store', auth.authRequired, (req, res) => ok(res, svc.getStore(db, req.user.storeId)));
  r.patch('/store', auth.authRequired, auth.guard('storeWrite'), (req, res) =>
    ok(res, svc.updateStore(db, req.user.storeId, req.body || {}, req)));

  // 员工
  r.get('/staff', auth.authRequired, auth.guard('staffManage'), (req, res) => {
    const items = svc.listStaff(db, req.user.storeId);
    ok(res, { items, total: items.length });
  });
  r.post('/staff/invite', auth.authRequired, auth.guard('staffManage'), (req, res) =>
    created(res, svc.inviteStaff(db, req.user.storeId, req.body || {}, req)));
  r.patch('/staff/:id/toggle', auth.authRequired, auth.guard('staffManage'), (req, res) =>
    ok(res, svc.toggleStaff(db, req.user.storeId, req.params.id, req)));

  // 设置
  r.get('/settings', auth.authRequired, (req, res) => ok(res, svc.getSettings(db, req.user.storeId)));
  r.patch('/settings', auth.authRequired, auth.guard('storeWrite'), (req, res) =>
    ok(res, svc.updateSettings(db, req.user.storeId, req.body || {}, req)));
  r.post('/settings/app-lock', auth.authRequired, auth.guard('applockReset'), (req, res) =>
    ok(res, authSvc.appLockChange(db, cfg, req, req.body || {})));

  // 导入导出日志
  r.get('/logs/import', auth.authRequired, auth.guard('importData'), (req, res) => ok(res, { items: svc.getLogs(db, req.user.storeId, 'import') }));
  r.get('/logs/export', auth.authRequired, auth.guard('exportData'), (req, res) => ok(res, { items: svc.getLogs(db, req.user.storeId, 'export') }));

  return r;
};
