'use strict';
const { hashPassword, verifyPassword, signJwt, verifyJwt, uid } = require('../lib/crypto');
const { ApiError, E } = require('../lib/errors');
const { timeStr, addMinutes } = require('../lib/time');
const { tx } = require('../db/index');
const { getSettingsRow, audit, storeOut } = require('./common');

function appLockPublic(db, storeId) {
  const s = getSettingsRow(db, storeId);
  const a = (s && s.appLock) || {};
  return { on: !!a.on, auto: a.auto || '1 分钟', bio: !!a.bio };
}

function issueTokens(db, cfg, user, sid) {
  const accessToken = signJwt({ typ: 'access', sub: user.id, role: user.role, storeId: user.store_id, name: user.name, sid }, cfg.jwtSecret, cfg.accessTtl);
  const refreshJti = uid('r');
  const refreshToken = signJwt({ typ: 'refresh', sub: user.id, sid, jti: refreshJti }, cfg.jwtSecret, cfg.refreshTtl);
  db.prepare('UPDATE sessions SET refresh_jti=?, expires_at=? WHERE id=?').run(refreshJti, timeStr(addMinutes(new Date(), cfg.refreshTtl / 60)), sid);
  return { accessToken, refreshToken };
}

function authPayload(db, cfg, user, sid) {
  const store = db.prepare('SELECT * FROM stores WHERE id=?').get(user.store_id);
  const tokens = issueTokens(db, cfg, user, sid);
  return {
    ...tokens,
    user: { id: user.id, name: user.name, role: user.role, storeId: user.store_id, storeCode: store ? store.code : '', phone: user.phone },
    store: store ? storeOut(store) : null,
    appLock: appLockPublic(db, user.store_id),
  };
}

/** 登录：手机号 + 密码 + 角色；失败统一提示，连续 5 次锁定 10 分钟 */
function login(db, cfg, body) {
  const phone = String(body.phone == null ? '' : body.phone).replace(/\D/g, '');
  const password = String(body.password == null ? '' : body.password);
  const role = body.role ? String(body.role) : '';
  if (!phone || !password) throw new ApiError(400, 40003, '请输入手机号和密码');
  if (role && role !== 'admin' && role !== 'staff') throw new ApiError(400, 40003, '角色只能为 admin 或 staff');
  const u = db.prepare('SELECT * FROM users WHERE phone=?').get(phone);
  if (!u) throw new ApiError(401, 40102, '账号或密码不对');
  const now = new Date();
  if (u.locked_until && u.locked_until > timeStr(now)) throw new ApiError(423, 40103, '账号已锁定，请 10 分钟后再试');
  if (!u.enabled) throw new ApiError(403, 40105, '账号已停用，请联系管理员');
  const okPwd = verifyPassword(password, u.password_hash);
  const okRole = !role || role === u.role;
  if (!okPwd || !okRole) {
    const failed = (u.failed_count || 0) + 1;
    if (failed >= cfg.lockMaxFail) {
      db.prepare('UPDATE users SET failed_count=0, locked_until=? WHERE id=?').run(timeStr(addMinutes(now, cfg.lockLockMinutes)), u.id);
      throw new ApiError(423, 40103, `连续 ${cfg.lockMaxFail} 次失败，账号锁定 ${cfg.lockLockMinutes} 分钟`);
    }
    db.prepare('UPDATE users SET failed_count=? WHERE id=?').run(failed, u.id);
    throw new ApiError(401, 40102, '账号或密码不对');
  }
  db.prepare('UPDATE users SET failed_count=0, locked_until=NULL, last_login_at=? WHERE id=?').run(timeStr(now), u.id);
  const sid = uid('sess');
  db.prepare('INSERT INTO sessions(id,user_id,refresh_jti,expires_at,created_at) VALUES(?,?,?,?,?)')
    .run(sid, u.id, 'pending', timeStr(addMinutes(now, cfg.refreshTtl / 60)), timeStr(now));
  return authPayload(db, cfg, u, sid);
}

function refresh(db, cfg, body) {
  const token = body.refreshToken;
  let p;
  try { p = verifyJwt(token, cfg.jwtSecret); } catch { throw new ApiError(401, 40101, '登录已过期，请重新登录'); }
  if (p.typ !== 'refresh') throw new ApiError(401, 40101, '登录已过期，请重新登录');
  const sess = db.prepare('SELECT * FROM sessions WHERE id=?').get(p.sid);
  if (!sess || sess.revoked || sess.expires_at < timeStr() || sess.refresh_jti !== p.jti) throw new ApiError(401, 40101, '登录已过期，请重新登录');
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(p.sub);
  if (!u || !u.enabled) throw new ApiError(401, 40101, '账号已停用，请重新登录');
  return authPayload(db, cfg, u, sess.id);
}

function logout(db, req) {
  if (req.user && req.user.sid) db.prepare('UPDATE sessions SET revoked=1 WHERE id=?').run(req.user.sid);
  return { loggedOut: true };
}

function me(db, req) {
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  const store = db.prepare('SELECT * FROM stores WHERE id=?').get(u.store_id);
  return {
    user: { id: u.id, name: u.name, role: u.role, storeId: u.store_id, storeCode: store ? store.code : '', phone: u.phone },
    store: store ? storeOut(store) : null,
    appLock: appLockPublic(db, u.store_id),
  };
}

/** 校验应用锁密码，成功返回 10 分钟有效的 lockToken；连续失败 5 次锁 10 分钟 */
function appLockVerify(db, cfg, req, body) {
  const s = getSettingsRow(db, req.user.storeId);
  const lock = (s && s.appLock) || {};
  if (!lock.on) throw E.badRequest('应用锁未开启');
  const code = String(body.code == null ? '' : body.code).trim();
  const now = new Date();
  if (lock.lockedUntil && lock.lockedUntil > timeStr(now)) throw new ApiError(423, 40106, '应用锁已锁定，请稍后再试');
  if (!/^\d{4,6}$/.test(code) || !verifyPassword(code, lock.codeHash)) {
    const fail = (Number(lock.fail) || 0) + 1;
    if (fail >= cfg.lockMaxFail) {
      lock.fail = 0; lock.lockedUntil = timeStr(addMinutes(now, cfg.lockLockMinutes));
    } else {
      lock.fail = fail;
    }
    db.prepare('UPDATE settings SET app_lock=? WHERE store_id=?').run(JSON.stringify(lock), req.user.storeId);
    throw new ApiError(401, 40104, '应用锁密码不对');
  }
  lock.fail = 0; lock.lockedUntil = null;
  db.prepare('UPDATE settings SET app_lock=? WHERE store_id=?').run(JSON.stringify(lock), req.user.storeId);
  const lockToken = signJwt({ typ: 'applock', sub: req.user.id, storeId: req.user.storeId }, cfg.jwtSecret, cfg.appLockTtl);
  return { lockToken, expiresIn: cfg.appLockTtl };
}

/** 开启 / 关闭 / 修改应用锁（管理员） */
function appLockChange(db, cfg, req, body) {
  const s = getSettingsRow(db, req.user.storeId);
  const lock = { on: false, codeHash: null, auto: '1 分钟', bio: true, fail: 0, lockedUntil: null, ...((s && s.appLock) || {}) };
  const on = body.on === undefined ? true : !!body.on;
  return tx(db, () => {
    if (!on) {
      lock.on = false; lock.fail = 0; lock.lockedUntil = null;
    } else {
      const newCode = body.code == null ? '' : String(body.code).trim();
      if (lock.on && lock.codeHash) {
        // 已开启时修改密码需要当前密码或有效的应用锁令牌
        const cur = String(body.currentCode == null ? '' : body.currentCode).trim();
        const tok = req.headers['x-app-lock-token'];
        let tokenOk = false;
        if (tok) { try { const p = verifyJwt(tok, cfg.jwtSecret); tokenOk = p.typ === 'applock' && p.sub === req.user.id; } catch { /* ignore */ } }
        const curOk = cur && verifyPassword(cur, lock.codeHash);
        if (newCode && newCode !== '' && !curOk && !tokenOk) throw new ApiError(401, 40104, '请输入当前应用锁密码');
      }
      if (newCode) {
        if (!/^\d{4,6}$/.test(newCode)) throw E.badRequest('应用锁密码需为 4~6 位数字');
        lock.codeHash = hashPassword(newCode);
      }
      if (!lock.codeHash) throw E.badRequest('开启应用锁需设置 4~6 位数字密码');
      lock.on = true;
      if (body.auto !== undefined) lock.auto = String(body.auto || '1 分钟').slice(0, 16);
      if (body.bio !== undefined) lock.bio = !!body.bio;
      lock.fail = 0; lock.lockedUntil = null;
    }
    db.prepare('UPDATE settings SET app_lock=?, version=version+1, updated_at=? WHERE store_id=?')
      .run(JSON.stringify(lock), timeStr(), req.user.storeId);
    audit(db, req, 'settings.appLock', String(req.user.storeId), { on: lock.on });
    return appLockPublic(db, req.user.storeId);
  });
}

module.exports = { login, refresh, logout, me, appLockVerify, appLockChange, appLockPublic };
