'use strict';
const crypto = require('node:crypto');

/** scrypt 密码哈希：返回 `scrypt$salt$hash`，禁止明文落库 */
function hashPassword(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pwd), salt, 32).toString('hex');
  return `scrypt$${salt}$${hash}`;
}
function verifyPassword(pwd, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hash] = parts;
  let calc;
  try { calc = crypto.scryptSync(String(pwd), salt, 32); } catch { return false; }
  const buf = Buffer.from(hash, 'hex');
  return buf.length === calc.length && crypto.timingSafeEqual(buf, calc);
}

function b64url(input) {
  return Buffer.from(input).toString('base64').replace(/=+$/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function b64urlDecode(str) {
  str = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  return Buffer.from(str, 'base64').toString('utf8');
}

/** HS256 JWT 签发：payload 自动带 iat / exp */
function signJwt(payload, secret, ttlSeconds) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const body = b64url(JSON.stringify({ ...payload, iat: now, exp: now + ttlSeconds }));
  const sig = crypto.createHmac('sha256', secret).update(header + '.' + body).digest('base64')
    .replace(/=+$/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${header}.${body}.${sig}`;
}
/** 校验 JWT：签名、alg、过期；失败抛 Error（由调用方转 401） */
function verifyJwt(token, secret) {
  if (!token || typeof token !== 'string') throw new Error('missing token');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('malformed token');
  const [h, b, s] = parts;
  const expect = crypto.createHmac('sha256', secret).update(h + '.' + b).digest('base64')
    .replace(/=+$/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  const a = Buffer.from(s), c = Buffer.from(expect);
  if (a.length !== c.length || !crypto.timingSafeEqual(a, c)) throw new Error('bad signature');
  const header = JSON.parse(b64urlDecode(h));
  if (header.alg !== 'HS256') throw new Error('bad alg');
  const payload = JSON.parse(b64urlDecode(b));
  const now = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp < now) throw new Error('expired');
  return payload;
}

const uid = (prefix = 'x') => prefix + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
const randomCode = (len = 8) => crypto.randomBytes(len).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, len) || 'bm123456';

module.exports = { hashPassword, verifyPassword, signJwt, verifyJwt, uid, randomCode };
