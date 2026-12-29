'use strict';
const express = require('express');
const { ok, created } = require('../lib/http');
const svc = require('../services/members');
const points = require('../services/points');

module.exports = function memberRoutes({ db, auth }) {
  const r = express.Router();
  r.get('/members', auth.authRequired, (req, res) => ok(res, svc.listMembers(db, req.user.storeId, req.query, req.user)));
  r.get('/members/birthdays', auth.authRequired, (req, res) => ok(res, svc.birthdays(db, req.user.storeId, req.query.days, req.user)));
  r.post('/members/lookup', auth.authRequired, (req, res) => ok(res, svc.lookupMember(db, req.user.storeId, req.body || {}, req.user)));
  r.post('/members', auth.authRequired, (req, res) => created(res, svc.createMember(db, req.user.storeId, req.body || {}, req)));
  r.get('/members/:id', auth.authRequired, (req, res) => ok(res, svc.getMemberDetail(db, req.user.storeId, req.params.id, req.user)));
  r.patch('/members/:id', auth.authRequired, (req, res) => ok(res, svc.updateMember(db, req.user.storeId, req.params.id, req.body || {}, req)));
  r.post('/members/:id/disable', auth.authRequired, auth.guard('disableMember'), (req, res) => ok(res, svc.disableMember(db, req.user.storeId, req.params.id, req)));
  r.get('/members/:id/prescriptions', auth.authRequired, (req, res) => ok(res, svc.listPrescriptions(db, req.user.storeId, req.params.id)));
  r.post('/members/:id/prescriptions', auth.authRequired, (req, res) => created(res, svc.addPrescription(db, req.user.storeId, req.params.id, req.body || {}, req)));
  r.get('/members/:id/ledger', auth.authRequired, (req, res) => ok(res, points.listLedger(db, req.user.storeId, req.params.id, req.query)));
  r.post('/members/:id/exchange', auth.authRequired, (req, res) => ok(res, points.exchangeGift(db, req.user.storeId, req.params.id, req.body || {}, req)));
  return r;
};
