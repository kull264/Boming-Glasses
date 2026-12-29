'use strict';
const express = require('express');
const { ok, created } = require('../lib/http');
const svc = require('../services/points');

module.exports = function pointsRoutes({ db, auth }) {
  const r = express.Router();
  r.get('/gifts', auth.authRequired, (req, res) => {
    const items = svc.listGifts(db, req.user.storeId);
    ok(res, { items, total: items.length });
  });
  r.post('/gifts', auth.authRequired, auth.guard('giftManage'), (req, res) =>
    created(res, svc.createGift(db, req.user.storeId, req.body || {}, req)));
  r.patch('/gifts/:id', auth.authRequired, auth.guard('giftManage'), (req, res) =>
    ok(res, svc.updateGift(db, req.user.storeId, req.params.id, req.body || {}, req)));
  r.delete('/gifts/:id', auth.authRequired, auth.guard('giftManage'), (req, res) =>
    ok(res, svc.deleteGift(db, req.user.storeId, req.params.id, req)));
  r.post('/ledger/:id/undo-exchange', auth.authRequired, (req, res) =>
    ok(res, svc.undoExchange(db, req.user.storeId, req.params.id, req)));
  return r;
};
