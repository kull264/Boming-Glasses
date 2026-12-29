'use strict';
const { ApiError } = require('../lib/errors');
const { verifyJwt } = require('../lib/crypto');
const { timeStr } = require('../lib/time');
const { ADMIN_ONLY } = require('../lib/biz');
const { getSettingsRow } = require('../services/common');

function createAuth(db, cfg) {
  /** 校验 Bearer access token + 会话是否被注销 */
  function authRequired(req, res, next) {
    const h = req.headers.authorization || '';
    const m = /^Bearer\s+(.+)$/i.exec(h);
    if (!m) throw new ApiError(401, 40101, '未登录或登录已过期');
    let p;
    try { p = verifyJwt(m[1].trim(), cfg.jwtSecret); } catch { throw new ApiError(401, 40101, '未登录或登录已过期'); }
    if (p.typ !== 'access') throw new ApiError(401, 40101, '未登录或登录已过期');
    const sess = db.prepare('SELECT * FROM sessions WHERE id=?').get(p.sid);
    if (!sess || sess.revoked || sess.expires_at < timeStr()) throw new ApiError(401, 40101, '未登录或登录已过期');
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(p.sub);
    if (!u || !u.enabled) throw new ApiError(401, 40101, '账号已停用，请重新登录');
    req.user = { id: u.id, name: u.name, role: u.role, storeId: u.store_id, phone: u.phone, sid: sess.id };
    next();
  }

  /** 权限中间件：ADMIN_ONLY 动作仅管理员可调用，越权返回 403 40301 */
  function guard(action) {
    return (req, res, next) => {
      if (req.user.role === 'admin') return next();
      if (ADMIN_ONLY.has(action)) throw new ApiError(403, 40301, '员工无此权限 · 请联系管理员');
      next();
    };
  }

  function adminOnly(req, res, next) {
    if (req.user.role !== 'admin') throw new ApiError(403, 40301, '员工无此权限 · 请联系管理员');
    next();
  }

  /** 应用锁二次校验：仅当门店开启应用锁时要求 X-App-Lock-Token */
  function requireAppLock(req, res, next) {
    const s = getSettingsRow(db, req.user.storeId);
    if (!s || !s.appLock || !s.appLock.on) return next();
    const tok = req.headers['x-app-lock-token'] || req.query.lockToken;
    try {
      const p = verifyJwt(String(tok || ''), cfg.jwtSecret);
      if (p.typ === 'applock' && p.sub === req.user.id && p.storeId === req.user.storeId) return next();
    } catch { /* fallthrough */ }
    throw new ApiError(403, 40302, '导出完整手机号需先验证应用锁');
  }

  return { authRequired, guard, adminOnly, requireAppLock };
}

module.exports = { createAuth };
