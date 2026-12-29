'use strict';
const express = require('express');
const multer = require('multer');
const { ok } = require('../lib/http');
const svc = require('../services/imports');
const exportSvc = require('../services/exports');

module.exports = function importExportRoutes({ db, cfg, auth }) {
  const r = express.Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: cfg.maxImportBytes, files: 1 } });

  r.post('/imports/parse', auth.authRequired, auth.guard('importData'), upload.single('file'), (req, res) =>
    ok(res, svc.parseImport(db, cfg, req.user.storeId, req.file, req)));
  r.post('/imports/commit', auth.authRequired, auth.guard('importData'), (req, res) =>
    ok(res, svc.commitImport(db, req.user.storeId, (req.body || {}).uploadId, req.user, req)));

  r.get('/exports', auth.authRequired, auth.guard('exportData'), (req, res, next) => {
    const body = req.body || {};
    const mask = req.query.mask === undefined || req.query.mask === ''
      ? true : !(String(req.query.mask) === 'false' || String(req.query.mask) === '0');
    // 导出完整手机号（mask=false）：管理员 + 应用锁二次校验
    if (!mask) return auth.requireAppLock(req, res, () => handleExport(req, res));
    return handleExport(req, res);
    function handleExport(req2, res2) {
      try {
        const out = exportSvc.exportData(db, req.user.storeId, req.user, req.query, req);
        res2.setHeader('Content-Type', out.contentType);
        res2.setHeader('Content-Disposition', `attachment; filename="export_${Date.now()}.${out.format}"; filename*=UTF-8''${encodeURIComponent(out.filename)}`);
        res2.setHeader('X-Export-Rows', String(out.rows));
        res2.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Export-Rows');
        res2.send(out.body);
      } catch (e) { next(e); }
    }
  });

  return r;
};
