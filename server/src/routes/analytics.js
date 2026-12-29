'use strict';
const express = require('express');
const { ok } = require('../lib/http');
const svc = require('../services/analytics');
const memberSvc = require('../services/members');

module.exports = function analyticsRoutes({ db, auth }) {
  const r = express.Router();
  r.get('/analytics/overview', auth.authRequired, (req, res) => ok(res, svc.overview(db, req.user.storeId, req.user)));
  r.get('/analytics/trend', auth.authRequired, auth.guard('viewFullAnalytics'), (req, res) =>
    ok(res, svc.trend(db, req.user.storeId, req.user, req.query.days)));
  r.get('/analytics/birthdays', auth.authRequired, (req, res) =>
    ok(res, memberSvc.birthdays(db, req.user.storeId, req.query.days, req.user)));
  return r;
};
