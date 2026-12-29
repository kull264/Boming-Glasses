'use strict';
const express = require('express');
const { errorHandler } = require('./lib/http');
const { createAuth } = require('./middleware/auth');

const routeModules = [
  require('./routes/auth'),
  require('./routes/members'),
  require('./routes/catalog'),
  require('./routes/orders'),
  require('./routes/points'),
  require('./routes/importExport'),
  require('./routes/analytics'),
  require('./routes/system'),
];

/** 组装 Express 应用（不监听端口，便于测试直接注入 :memory: 数据库） */
function createApp({ db, cfg }) {
  const app = express();
  app.disable('x-powered-by');

  // CORS：允许 WebView / 本地预览跨域调用
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key, X-App-Lock-Token, X-Store-Code');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });

  app.use(express.json({ limit: '30mb' }));

  const auth = createAuth(db, cfg);
  const ctx = { db, cfg, auth };
  const api = express.Router();
  for (const mount of routeModules) api.use(mount(ctx));
  api.use((req, res) => res.status(404).json({ code: 40400, message: '接口不存在', data: null }));
  app.use('/api/v1', api);

  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
