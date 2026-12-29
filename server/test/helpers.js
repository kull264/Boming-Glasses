'use strict';
const { openDb } = require('../src/db/index');
const { createApp } = require('../src/app');
const baseCfg = require('../src/config');

/** 启动一个内存数据库的测试服务（随机端口） */
async function startServer(overrides = {}) {
  const cfg = { ...baseCfg, dbFile: ':memory:', seed: true, jwtSecret: 'test-secret-boming', ...overrides };
  const db = openDb(':memory:', { seed: cfg.seed });
  const app = createApp({ db, cfg });
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
    s.on('error', reject);
  });
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;

  async function api(method, path, { token, body, headers = {} } = {}) {
    const h = { ...headers };
    if (token) h.Authorization = 'Bearer ' + token;
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(base + path, { method, headers: h, body: payload });
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      return { status: res.status, body: await res.json(), headers: res.headers };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, buffer: buf, text: buf.toString('utf8'), headers: res.headers };
  }

  async function login(phone = '13884719265', password = 'bm123456', role) {
    const r = await api('POST', '/auth/login', { body: { phone, password, ...(role ? { role } : {}) } });
    if (r.status !== 200) throw new Error('login failed: ' + JSON.stringify(r.body));
    return r.body.data;
  }
  async function loginAdmin() { return login('13884719265', 'bm123456', 'admin'); }
  async function loginStaff() { return login('13900001111', 'bm123456', 'staff'); }

  async function close() {
    await new Promise(resolve => server.close(resolve));
    try { db.close(); } catch { /* ignore */ }
  }

  return { db, cfg, base, api, login, loginAdmin, loginStaff, close };
}

module.exports = { startServer };
