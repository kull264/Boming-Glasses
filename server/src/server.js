'use strict';
const cfg = require('./config');
const { openDb } = require('./db/index');
const { createApp } = require('./app');

const db = openDb(cfg.dbFile, { seed: cfg.seed });
const app = createApp({ db, cfg });

const server = app.listen(cfg.port, cfg.host, () => {
  console.log(`[boming-server] listening on http://${cfg.host}:${cfg.port}/api/v1`);
  console.log(`[boming-server] db: ${cfg.dbFile}`);
});

function shutdown() {
  server.close(() => {
    try { db.close(); } catch { /* ignore */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
