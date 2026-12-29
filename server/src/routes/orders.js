'use strict';
const express = require('express');
const { ok, created } = require('../lib/http');
const svc = require('../services/orders');

module.exports = function orderRoutes({ db, cfg, auth }) {
  const r = express.Router();
  const settle = (req, res) => {
    const body = { ...(req.body || {}) };
    if (req.params.id && !body.draftId) body.draftId = req.params.id;
    const idemKey = req.headers['idempotency-key'] || req.headers['x-idempotency-key'] || body.clientOpId || null;
    ok(res, svc.settleOrder(db, cfg, req.user.storeId, req.user, body, { idemKey }, req));
  };

  r.post('/orders/calc', auth.authRequired, (req, res) => ok(res, svc.calcPreview(db, req.body || {})));
  r.post('/orders/drafts', auth.authRequired, (req, res) => created(res, svc.saveDraft(db, req.user.storeId, req.user, req.body || {}, req)));
  r.get('/orders', auth.authRequired, (req, res) => ok(res, svc.listOrders(db, req.user.storeId, req.query)));
  r.get('/orders/:id', auth.authRequired, (req, res) => ok(res, svc.getOrder(db, req.user.storeId, req.params.id)));
  r.post('/orders', auth.authRequired, settle);
  r.post('/orders/settle', auth.authRequired, settle);
  r.post('/orders/:id/settle', auth.authRequired, settle);
  r.post('/orders/:id/void', auth.authRequired, auth.guard('voidOrder'), (req, res) =>
    ok(res, svc.voidOrder(db, req.user.storeId, req.user, req.params.id, req.body || {}, req)));
  r.post('/orders/:id/printed', auth.authRequired, (req, res) =>
    ok(res, svc.markPrinted(db, req.user.storeId, req.user, req.params.id, req.body || {}, req)));
  return r;
};
