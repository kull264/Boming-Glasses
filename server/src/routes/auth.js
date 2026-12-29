'use strict';
const express = require('express');
const { ok } = require('../lib/http');
const svc = require('../services/auth');

module.exports = function authRoutes({ db, cfg, auth }) {
  const r = express.Router();
  r.post('/auth/login', (req, res) => ok(res, svc.login(db, cfg, req.body || {})));
  r.post('/auth/refresh', (req, res) => ok(res, svc.refresh(db, cfg, req.body || {})));
  r.get('/auth/me', auth.authRequired, (req, res) => ok(res, svc.me(db, req)));
  r.post('/auth/logout', auth.authRequired, (req, res) => ok(res, svc.logout(db, req)));
  r.post('/auth/app-lock/verify', auth.authRequired, (req, res) => ok(res, svc.appLockVerify(db, cfg, req, req.body || {})));
  r.post('/auth/app-lock/change', auth.authRequired, auth.guard('applockReset'), (req, res) => ok(res, svc.appLockChange(db, cfg, req, req.body || {})));
  return r;
};
