-- 博明一眼镜后端数据库结构（SQLite 3，字段与《后端开发文档》第 4 章一一对应）
-- 金额列统一为整数「分」，字段名以 _cents 结尾；布尔列用 0/1；JSON 列存 TEXT。

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 4.2.1 门店
CREATE TABLE IF NOT EXISTS stores (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  code       TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  addr       TEXT NOT NULL DEFAULT '',
  tel        TEXT NOT NULL DEFAULT '',
  since      TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 4.2.2 账号
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id      INTEGER NOT NULL REFERENCES stores(id),
  phone         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('admin', 'staff')),
  name          TEXT NOT NULL DEFAULT '',
  enabled       INTEGER NOT NULL DEFAULT 1,
  failed_count  INTEGER NOT NULL DEFAULT 0,
  locked_until  TEXT,
  created_at    TEXT NOT NULL,
  last_login_at TEXT
);

-- 4.2.3 员工展示表
CREATE TABLE IF NOT EXISTS staff (
  id         TEXT PRIMARY KEY,
  store_id   INTEGER NOT NULL REFERENCES stores(id),
  user_id    INTEGER REFERENCES users(id),
  name       TEXT NOT NULL,
  phone      TEXT NOT NULL DEFAULT '',
  role       TEXT NOT NULL DEFAULT '店员',
  orders     INTEGER NOT NULL DEFAULT 0,
  enabled    INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

-- 4.2.4 会员 / 散客档案
CREATE TABLE IF NOT EXISTS members (
  id          TEXT PRIMARY KEY,
  store_id    INTEGER NOT NULL REFERENCES stores(id),
  no          TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  gender      TEXT NOT NULL DEFAULT '',
  age         INTEGER NOT NULL DEFAULT 0,
  phone       TEXT NOT NULL DEFAULT '',
  bday        TEXT NOT NULL DEFAULT '',
  note        TEXT NOT NULL DEFAULT '',
  tag         TEXT NOT NULL DEFAULT '',
  color       TEXT NOT NULL DEFAULT '#0ea5e9',
  type        TEXT NOT NULL DEFAULT 'member' CHECK (type IN ('member', 'walkin')),
  points      INTEGER NOT NULL DEFAULT 0,
  spend_cents INTEGER NOT NULL DEFAULT 0,
  visits      INTEGER NOT NULL DEFAULT 0,
  last_visit  TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  rx          TEXT NOT NULL DEFAULT '{}',
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_members_store_phone  ON members(store_id, phone);
CREATE INDEX IF NOT EXISTS idx_members_store_name   ON members(store_id, name);
CREATE INDEX IF NOT EXISTS idx_members_store_status ON members(store_id, status);

-- 4.2.5 处方历史
CREATE TABLE IF NOT EXISTS member_rx (
  id         TEXT PRIMARY KEY,
  store_id   INTEGER NOT NULL REFERENCES stores(id),
  member_id  TEXT NOT NULL REFERENCES members(id),
  date       TEXT NOT NULL,
  usage      TEXT NOT NULL DEFAULT 'far',
  rx         TEXT NOT NULL DEFAULT '{}',
  order_id   TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_member_rx_member ON member_rx(member_id, date DESC);

-- 4.2.6 商品
CREATE TABLE IF NOT EXISTS products (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id    INTEGER NOT NULL REFERENCES stores(id),
  cat         TEXT NOT NULL DEFAULT 'other' CHECK (cat IN ('frame', 'lens', 'contact', 'accessory', 'other')),
  name        TEXT NOT NULL,
  spec        TEXT NOT NULL DEFAULT '',
  price_cents INTEGER NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  stock       INTEGER NOT NULL DEFAULT 0,
  on_sale     INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_products_store ON products(store_id, cat);

-- 4.2.7 积分兑换礼品清单
CREATE TABLE IF NOT EXISTS gifts (
  id       TEXT PRIMARY KEY,
  store_id INTEGER NOT NULL REFERENCES stores(id),
  name     TEXT NOT NULL,
  points   INTEGER NOT NULL CHECK (points BETWEEN 1 AND 999999),
  note     TEXT NOT NULL DEFAULT '',
  emoji    TEXT NOT NULL DEFAULT '🎁',
  bg       TEXT NOT NULL DEFAULT '#fffbeb'
);

-- 4.2.8 订单 / 草稿
CREATE TABLE IF NOT EXISTS orders (
  id                 TEXT PRIMARY KEY,
  store_id           INTEGER NOT NULL REFERENCES stores(id),
  no                 TEXT NOT NULL,
  walkin_no          TEXT,
  member_id          TEXT,
  cust_name          TEXT NOT NULL DEFAULT '',
  date               TEXT NOT NULL,
  usage              TEXT NOT NULL DEFAULT 'far' CHECK (usage IN ('far', 'near')),
  rx                 TEXT NOT NULL DEFAULT '{}',
  subtotal_cents     INTEGER NOT NULL DEFAULT 0,
  discount_rate      REAL NOT NULL DEFAULT 1,
  discount_cents     INTEGER NOT NULL DEFAULT 0,
  coupon_cents       INTEGER NOT NULL DEFAULT 0,
  payable_cents      INTEGER NOT NULL DEFAULT 0,
  points_earned      INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL DEFAULT 'settled' CHECK (status IN ('draft', 'settled', 'printed', 'void')),
  created_by         TEXT NOT NULL DEFAULT 'admin',
  created_by_user_id INTEGER,
  agreed             INTEGER NOT NULL DEFAULT 0,
  agreed_reason      TEXT NOT NULL DEFAULT '',
  created_at         TEXT NOT NULL,
  settled_at         TEXT,
  printed_at         TEXT,
  voided_at          TEXT,
  client_uuid        TEXT,
  idem_key           TEXT,
  dup_hash           TEXT,
  UNIQUE (store_id, no)
);
CREATE INDEX IF NOT EXISTS idx_orders_store_date   ON orders(store_id, date);
CREATE INDEX IF NOT EXISTS idx_orders_store_member ON orders(store_id, member_id);
CREATE INDEX IF NOT EXISTS idx_orders_store_status ON orders(store_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_walkin_no ON orders(store_id, walkin_no) WHERE walkin_no IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_idem_key  ON orders(store_id, idem_key)  WHERE idem_key IS NOT NULL;

-- 4.2.9 订单商品明细
CREATE TABLE IF NOT EXISTS order_items (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id         TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  cat              TEXT NOT NULL DEFAULT 'other',
  name             TEXT NOT NULL,
  spec             TEXT NOT NULL DEFAULT '',
  qty              INTEGER NOT NULL CHECK (qty >= 1),
  unit_price_cents INTEGER NOT NULL DEFAULT 0,
  amount_cents     INTEGER NOT NULL DEFAULT 0,
  product_id       INTEGER,
  gift             INTEGER NOT NULL DEFAULT 0,
  gift_id          TEXT,
  gift_points      INTEGER NOT NULL DEFAULT 0,
  sort             INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);

-- 4.2.10 积分流水
CREATE TABLE IF NOT EXISTS points_ledger (
  id            TEXT PRIMARY KEY,
  store_id      INTEGER NOT NULL REFERENCES stores(id),
  member_id     TEXT NOT NULL REFERENCES members(id),
  delta         INTEGER NOT NULL,
  reason        TEXT NOT NULL CHECK (reason IN ('settle', 'exchange', 'exchangeBack', 'void')),
  balance_after INTEGER NOT NULL,
  order_id      TEXT,
  gift_id       TEXT,
  note          TEXT NOT NULL DEFAULT '',
  ref_id        TEXT,
  reversed      INTEGER NOT NULL DEFAULT 0,
  at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_member ON points_ledger(member_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_order  ON points_ledger(order_id);

-- 4.2.11 门店设置（1:1 stores）
CREATE TABLE IF NOT EXISTS settings (
  store_id     INTEGER PRIMARY KEY REFERENCES stores(id),
  ticket       TEXT NOT NULL DEFAULT 'standard',
  printer_name TEXT NOT NULL DEFAULT '',
  bt           TEXT NOT NULL DEFAULT '{}',
  wifi         TEXT NOT NULL DEFAULT '{}',
  app_lock     TEXT NOT NULL DEFAULT '{}',
  export_log   TEXT NOT NULL DEFAULT '[]',
  import_log   TEXT NOT NULL DEFAULT '[]',
  version      INTEGER NOT NULL DEFAULT 1,
  updated_at   TEXT NOT NULL
);

-- 4.2.12 编号序列
CREATE TABLE IF NOT EXISTS store_counters (
  store_id   INTEGER PRIMARY KEY REFERENCES stores(id),
  order_no   INTEGER NOT NULL DEFAULT 0,
  member_seq INTEGER NOT NULL DEFAULT 0
);

-- 4.2.13 辅助表
CREATE TABLE IF NOT EXISTS sessions (
  id          TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id),
  refresh_jti TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  revoked     INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS audit_logs (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id  INTEGER NOT NULL,
  user_id   INTEGER,
  user_name TEXT NOT NULL DEFAULT '',
  action    TEXT NOT NULL,
  target    TEXT NOT NULL DEFAULT '',
  detail    TEXT NOT NULL DEFAULT '',
  ip        TEXT NOT NULL DEFAULT '',
  at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_store ON audit_logs(store_id, at DESC);

CREATE TABLE IF NOT EXISTS sync_ops (
  client_op_id TEXT PRIMARY KEY,
  store_id     INTEGER NOT NULL,
  user_id      INTEGER,
  type         TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'done',
  result       TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS import_jobs (
  upload_id  TEXT PRIMARY KEY,
  store_id   INTEGER NOT NULL,
  file_name  TEXT NOT NULL DEFAULT '',
  total      INTEGER NOT NULL DEFAULT 0,
  ok         INTEGER NOT NULL DEFAULT 0,
  skip       INTEGER NOT NULL DEFAULT 0,
  merged     INTEGER NOT NULL DEFAULT 0,
  fresh      INTEGER NOT NULL DEFAULT 0,
  reasons    TEXT NOT NULL DEFAULT '{}',
  rows       TEXT NOT NULL DEFAULT '[]',
  status     TEXT NOT NULL DEFAULT 'parsed',
  created_at TEXT NOT NULL
);
