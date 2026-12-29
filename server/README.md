# 博明一眼镜后端服务（server）

按《[后端开发文档](../docs/BACKEND_DEVELOPMENT.md)》实现的可运行后端：覆盖认证与权限、会员与处方、商品、礼品与积分、订单结算/作废/打印、导入导出、经营看板、应用锁、整库快照与 localStorage 迁移。

技术栈刻意保持轻量，**无需安装数据库或 Redis，`npm install` 后即可启动**：

| 层 | 选型 | 说明 |
|---|---|---|
| 运行时 | Node.js ≥ 22.5（实测 22.23） | 使用内置 `node:sqlite`、`node:crypto`、`fetch`、`node:test` |
| Web 框架 | Express 5 | 路由 + `multer` 处理导入文件上传 |
| 数据库 | SQLite 3（`data/app.db`） | 表结构与文档第 4 章一一对应；SQL 尽量标准，便于后续切 PostgreSQL |
| 密码 / Token | `scrypt` + 自实现 HS256 JWT | 无第三方加密依赖；refresh token 轮换、登出即吊销会话 |
| 测试 | `node:test` | 66 个用例 / 9 个测试文件，全部基于真实 HTTP 请求 |

---

## 1. 快速开始

```bash
cd server
npm install
npm run db:reset     # 可选：重建 data/app.db 并写入与前端 seedDB 同构的演示数据
npm start            # http://127.0.0.1:3000/api/v1
```

`.env`（参考 `.env.example`，通过系统环境变量注入）：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `3000` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址；局域网/真机访问改为 `0.0.0.0` |
| `DB_FILE` | `./data/app.db` | SQLite 文件路径；`:memory:` 为内存库 |
| `JWT_SECRET` | 开发默认值 | **生产环境必须替换为随机长字符串** |
| `ACCESS_TTL` | `7200` | access token 有效期（秒） |
| `REFRESH_TTL` | `604800` | refresh token 有效期（秒） |
| `SEED` | `1` | 空库首次启动是否写入演示数据（`0` 关闭） |

演示账号（与前端一致，密码均为 `bm123456`）：

| 角色 | 手机号 | 姓名 |
|---|---|---|
| 管理员 | `13884719265` | 店主 |
| 店员 | `13900001111` | 李小雨 |

一分钟冒烟：

```bash
curl -s -X POST http://127.0.0.1:3000/api/v1/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"phone":"13884719265","password":"bm123456","role":"admin"}'
# 取 data.accessToken 后：
curl -s http://127.0.0.1:3000/api/v1/analytics/overview -H 'Authorization: Bearer <accessToken>'
```

---

## 2. 目录结构

```
server/
├─ package.json / .env.example / README.md
├─ data/app.db                     运行时数据库（已 gitignore）
├─ src/
│  ├─ server.js                    入口：openDb + listen
│  ├─ app.js                       createApp({db,cfg})：CORS、JSON、路由、统一错误处理
│  ├─ config.js                    环境变量
│  ├─ db/
│  │  ├─ schema.sql                17 张表 + 索引（stores/users/staff/members/member_rx/products/gifts/
│  │  │                            orders/order_items/points_ledger/settings/store_counters/sessions/
│  │  │                            audit_logs/sync_ops/import_jobs/meta）
│  │  ├─ index.js                  openDb / tx(事务) / seedDatabase
│  │  ├─ seed.js                   前端 seedDB 同构种子（含完整积分流水，可直接对账）
│  │  └─ reset.js                  npm run db:reset
│  ├─ lib/
│  │  ├─ biz.js                    calcOrder / validateRx / sanitizeRx / normPhone / normBday / normName 等纯规则
│  │  ├─ crypto.js                 scrypt 密码哈希 + HS256 JWT + uid
│  │  ├─ time.js                   本地时区时间工具（YYYY-MM-DD HH:mm:ss）
│  │  ├─ errors.js                 ApiError + 错误构造器
│  │  └─ http.js                   ok/created 响应包 + errorHandler
│  ├─ middleware/auth.js           authRequired / guard(action) / adminOnly / requireAppLock
│  ├─ routes/                      按域拆分：auth / members / catalog / orders / points /
│  │                               importExport / analytics / system（每个文件仅做参数转发）
│  └─ services/                    业务逻辑与 SQL：auth / members / catalog / orders / points /
│                                  imports / exports / analytics / snapshot / common
└─ test/                           helpers + 8 个 *.test.js（node:test）
```

调用链：`routes/*` → `services/*`（事务在 service 内）→ `db`。`services/common.js` 负责行→JSON 映射（snake_case → camelCase）、设置读取与审计写入。

---

## 3. 通用约定

- Base URL：`/api/v1`
- 响应包：`{ "code": 0, "message": "ok", "data": ... }`；错误 `{ "code": 40901, "message": "...", "data": {...} }`
- 金额一律**整数分**（`*Cents`）；数量/折扣/积分见各自校验
- 时间 `YYYY-MM-DD HH:mm:ss`（服务器本地时区，当前环境为 Asia/Shanghai）；日期 `YYYY-MM-DD`
- 分页：`?page=1&size=20`（`size` 上限 100），响应 `{ items, total, page, size }`
- 鉴权：`Authorization: Bearer <accessToken>`；应用锁二次校验：`X-App-Lock-Token: <lockToken>`
- 幂等：`Idempotency-Key` 请求头，或 body 中 `clientOpId`（离线补传）
- CORS 已放开（便于 WebView / 本地预览），生产建议在网关限制 Origin

### 错误码

| HTTP | code | 含义 |
|---|---|---|
| 400 | 40001 | 请先确认顾客 |
| 400 | 40002 | 处方校验失败，`data.rxErrs=[{cell,msg}]` |
| 400 | 40003 | 参数错误（含上传超限、文件格式不支持、JSON 非法等） |
| 400 | 40010 | 作废确认文字不正确，请输入店名末两字 |
| 401 | 40101 | 未登录或登录已过期 / 会话已注销 |
| 401 | 40102 | 账号或密码不对（账号不存在、密码错误、角色不符统一提示） |
| 401 | 40103 / 423 | 账号锁定（连续 5 次失败锁定 10 分钟） |
| 401 | 40104 | 应用锁密码不对 / 修改时缺少当前密码 |
| 401 | 40106 / 423 | 应用锁连续失败锁定 |
| 403 | 40105 | 账号已停用 |
| 403 | 40301 | 员工无此权限 · 请联系管理员 |
| 403 | 40302 | 导出完整手机号需先验证应用锁 |
| 404 | 40401~40407 | 会员 / 订单 / 礼品 / 商品 / 流水 / 导入任务 / 员工 不存在 |
| 409 | 40901 | 可用积分不足（`data.short` 为差额） |
| 409 | 40902 | 积分礼品需绑定会员 · 请确认顾客 |
| 409 | 40903 | 30 秒内重复提交已拦截 · 只生成一张单（`data.orderId/no`） |
| 409 | 40904 | 该兑换来自订单结算 · 请作废订单退回积分 |
| 409 | 40905 | 只能撤回最近一次兑换 |
| 409 | 40906 | 流水/订单状态不允许该操作（已撤回、已作废、草稿等） |
| 409 | 40907 / 40908 | 手机号已注册账号 / 不能停用当前登录管理员 |
| 409 | 40909 | 散客单号已存在 |
| 409 | 40910 | 订单状态不允许（草稿不能作废、不能打印、非草稿不能重复结算） |
| 409 | 40911 | 乐观锁冲突（设置 / 快照版本号过期，`data.currentVersion`） |

---

## 4. API 一览

> 除特别标注「公开」外，均需 `Authorization: Bearer`。`guard` 列为 `admin` 的接口，staff 调用返回 403 `40301`。

### 4.1 认证与账号

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| POST | `/auth/login` | 公开 | `{phone,password,role?}` → `accessToken/refreshToken/user/store/appLock` |
| POST | `/auth/refresh` | 公开 | `{refreshToken}` → 轮换后的新 token 对（旧 refresh 立即失效） |
| POST | `/auth/logout` | 登录 | 注销当前会话（access/refresh 同时失效） |
| GET | `/auth/me` | 登录 | 当前用户、门店、应用锁状态 |
| POST | `/auth/app-lock/verify` | 登录 | `{code}` → 10 分钟 `lockToken` |
| POST | `/auth/app-lock/change` | admin | `{on, code?, currentCode?, auto?, bio?}`；已开启时改密需当前密码或 lockToken |
| POST | `/settings/app-lock` | admin | 同 `app-lock/change`（文档 6.7 别名） |

### 4.2 会员与处方

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET | `/members` | 登录 | `q`（姓名/手机号/会员ID）、`filter`（全部/会员/散客/VIP/本月生日/90 天未到店，支持英文别名）、`status`（默认 active，`all` 全部）、分页 |
| GET | `/members/birthdays` | 登录 | `?days=3`（最大 366） |
| POST | `/members/lookup` | 登录 | `{phone}` 或 `{name,bday}` → `{source, member, candidates}`；`source ∈ phone/nameBday/name/ambiguous/new` |
| POST | `/members` | 登录 | 建档；有手机号 `手机号+yyyyMMdd`，无手机号 `M+生日+姓名码（冲突追加序号）` |
| GET | `/members/{id}` | 登录 | 档案 + `prescriptions[]` + 最近 20 条 `ledger[]` |
| PATCH | `/members/{id}` | 登录 | 白名单：`name/gender/age/phone/bday/note/tag/color`，其余字段忽略 |
| POST | `/members/{id}/disable` | admin | 停用（不物理删除；停用后不参与识别） |
| GET | `/members/{id}/prescriptions` | 登录 | 处方历史（按日期倒序） |
| POST | `/members/{id}/prescriptions` | 登录 | `{usage,rx,date?}`，轴位/瞳距/瞳高按 `validateRx` 校验，写入后同步 `members.rx` |
| GET | `/members/{id}/ledger` | 登录 | `reason`、`reversed`、分页；附 `points` 当前余额 |
| POST | `/members/{id}/exchange` | 登录 | 即时兑换 `{giftId}`，扣分并写 `exchange` 流水（`orderId=null`） |

手机号脱敏：列表 / 详情中 admin 返回完整 `phone`，staff 的 `phone` 为 `138****9265`（始终提供 `phoneMasked`、`hasPhone`）。

### 4.3 商品 / 门店 / 员工 / 设置

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET | `/products` | 登录 | `cat`、`on`、`q` |
| POST | `/products` | admin | `{cat,name,spec,priceCents,stock,on}` |
| PATCH | `/products/{id}` | admin | 部分更新 |
| GET | `/store` | 登录 | 门店信息 |
| PATCH | `/store` | admin | `name/addr/tel/since`；`code` 只读 |
| GET | `/staff` | admin | 员工列表（含 `accountRole/loginPhone/lastLoginAt`） |
| POST | `/staff/invite` | admin | `{name,phone,role?,password?,displayRole?}` → 返回一次性 `initialPassword` |
| PATCH | `/staff/{id}/toggle` | admin | 启停员工并同步账号 `enabled`、吊销其会话 |
| GET | `/settings` | 登录 | 小票/打印/应用锁（不含哈希）/日志/version |
| PATCH | `/settings` | admin | `ticket/printerName/bt/wifi/version?`（带 `version` 时乐观锁） |
| GET | `/logs/import` `/logs/export` | admin | 导入 / 导出日志 |

### 4.4 订单

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| POST | `/orders/calc` | 登录 | 试算 `{items,discountRate,couponCents,agreedCents}` → `subtotalCents/discountCents/payableCents/points` |
| POST | `/orders/drafts` | 登录 | 存草稿；带 `id` 覆盖已有草稿 |
| GET | `/orders` | 登录 | `scope=member/walkin/all`、`dateMode=today/yesterday/week/month/all/YYYY-MM-DD`、`q`、`status=active/draft/settled/printed/void/all`、分页 |
| GET | `/orders/{id}` | 登录 | 订单 + `items` + 关联 `ledger` + 会员摘要 |
| POST | `/orders` 或 `/orders/settle` 或 `/orders/{id}/settle` | 登录 | 结算（`{id}/settle` 等价于 `draftId=id`）。支持 `Idempotency-Key` / `clientOpId` |
| POST | `/orders/{id}/void` | admin | `{confirmText}` = 店名末两字 |
| POST | `/orders/{id}/printed` | 登录 | `{device?,copies?}`；`settled → printed`，重复调用幂等 |
| POST | `/orders/{id}...` 见上 | — | 草稿不能作废/打印；已作废不能打印/重复作废 |

**结算请求示例**

```json
{
  "memberId": "m1",
  "usage": "far",
  "rx": {
    "od": { "sph": "-1.50", "cyl": "-0.50", "axis": "90", "pd": "30.0", "ph": "", "add": "" },
    "os": { "sph": "-1.75", "cyl": "-0.75", "axis": "150", "pd": "30.0", "ph": "", "add": "" }
  },
  "items": [
    { "cat": "frame", "name": "金属半框 · 枪色", "spec": "52□18-145", "qty": 1, "unitPriceCents": 19800, "productId": 1 },
    { "cat": "lens", "name": "1.67 非球面 · 防蓝光", "spec": "单光 / 绿膜", "qty": 1, "unitPriceCents": 19800, "productId": 4 },
    { "cat": "other", "name": "镜片清洁液", "spec": "积分兑换 · 扣 200 分", "qty": 1, "unitPriceCents": 0,
      "gift": true, "giftId": "g1", "giftPoints": 200 }
  ],
  "discountRate": 1,
  "couponCents": 0,
  "agreedCents": null
}
```

散客单可传 `walkinNo`（`WKyyyyMMdd-HHmmss`），或不传而用 `"walkin": true` 由服务端生成；也兼容 `memberId: "walkin:WK..."`。不传 `memberId` 且无散客标识时返回 400 `40001`。

结算响应：`{ order, member:{id,points}, giftPointsDeducted, exchangeTotal, pointsEarned, duplicate }`。

**结算事务步骤**（单事务 `BEGIN IMMEDIATE`）

1. 幂等键重放检查（`orders.idem_key` 唯一）→ 已存在直接返回原单（`duplicate:true`）
2. 顾客解析与会员校验（不存在 → 404 `40401`）
3. 商品/金额参数校验；处方 `validateRx`（失败 → 400 `40002` + `rxErrs`）；协议价需 admin
4. 积分礼品校验：必须 `type=member && status=active`，余额足够（否则 409 `40902` / `40901`）
5. 30 秒同内容防重（`dup_hash` + `createdAt` 窗口）→ 409 `40903`（`data.orderId/no`）
6. `store_counters.order_no` 自增生成 6 位单号；草稿可转正（沿用 id/单号），否则新建
7. 写 `orders` + `order_items`；会员 `visits+1 / spend_cents+payable / points+pointsEarned / last_visit`；写 `member_rx` 处方快照
8. 写 `settle` 流水；逐件扣礼品积分并写 `exchange` 流水（`balance_after` 逐条记录）
9. 写 `audit_logs` / `sync_ops`，提交

### 4.5 礼品与积分

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET | `/gifts` | 登录 | 礼品清单 |
| POST | `/gifts` | admin | `{name,points,note,emoji,bg}`；`points` 1~999999 整数 |
| PATCH | `/gifts/{id}` | admin | 部分更新 |
| DELETE | `/gifts/{id}` | admin | 删除礼品（不改历史流水） |
| POST | `/ledger/{id}/undo-exchange` | 登录 | 撤回即时兑换：仅最近一笔未撤回的 `exchange` 且 `orderId=null`；标记 `reversed=1` 并写 `exchangeBack`（`refId` 指向原流水） |

### 4.6 导入导出

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| POST | `/imports/parse` | admin | `multipart/form-data`，字段名 `file`；支持 `.csv/.txt`（逗号/制表/分号/竖线）、`.xlsx`、SpreadsheetML `.xls`、HTML 表格 `.xls`；编码 UTF-8/UTF-16/GB18030；上限 12MB、2 万行 |
| POST | `/imports/commit` | admin | `{uploadId}`；事务内合并/新增会员，写 `import_log`；任务只能提交一次 |
| GET | `/exports` | admin | `scope=member/rx/all`、`format=csv/xls`、`mask=true/false`（默认 true）。返回文件流，响应头 `Content-Disposition`、`X-Export-Rows` |

- 导入解析返回：`{ uploadId, fileName, total, ok, skip, merged, fresh, reasons:{原因:{total,lines}}, preview }`（`preview` 前 50 条）。
- 合并规则与前端 `commitImport` 一致：手机号优先，其次姓名+生日唯一 / 姓名唯一；同名多条不合并；合并时导入的非空字段覆盖旧值，空值不覆盖；新增会员默认 `type=member`、`points=0`。
- 导出列与前端一致：会员清单（含会员ID/积分/累计消费等）、处方订单（含 R/L 球镜/柱镜/轴位、原价/折扣/优惠/实收、状态）。CSV 为 UTF-8 BOM + CRLF；`.xls` 为 SpreadsheetML 2003（`all` 含两个工作表）。
- **脱敏**：`mask=true` 时手机号打码，且会员 ID 中内嵌的手机号前缀同步打码；`mask=false` 需管理员，且应用锁开启时须携带 `X-App-Lock-Token`（由 `/auth/app-lock/verify` 换取）。

### 4.7 数据看板

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET | `/analytics/overview` | 登录 | admin：`memberTotal/newThisMonth/todayCents/todayCount/todayWalkinCount/todayWalkinCents/exchanges/repeatRate/birthdaysCount`；staff：`limited:true`，仅本人当日 `todayCount/todayCents`，其余为 `null` |
| GET | `/analytics/trend` | admin | `?days=7`（1~31）→ `week[]`（date/cents/count/walkinCount/walkinCents/label）与合计 |
| GET | `/analytics/birthdays` | 登录 | `?days=3` → 活跃会员生日列表（含 `diff`、`bd`） |

口径与文档 5.13 一致：营业额只统计 `status ∈ {settled,printed}`；复购率 = 近 90 天非散客订单按会员分组后下单 ≥2 次占比；积分兑换笔数 = `reason='exchange' && reversed=0`。

### 4.8 整库快照与迁移

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET | `/sync/snapshot` | admin | 返回与 `localStorage["boming_glasses_db_v1"]` 同构的整库 JSON（含 `version`、`generatedAt`；`users[].pwd` 恒为空串） |
| PUT | `/sync/snapshot` | admin | `{version, snapshot}`（或扁平 body 带 `version`）；`version` 必须等于当前 `settings.version`，否则 409 `40911` + `currentVersion`；成功后版本 +1 |
| POST | `/migrate/snapshot` | admin | `{snapshot}` 一次性导入前端 localStorage 整库，不校验版本，返回对账报告 |

- 快照先整体校验（重复 id/单号、商品行、礼品积分、流水引用、status/type 枚举），全部通过才在单事务内替换业务数据；校验失败不改任何数据、不递增版本。
- 迁移**不覆盖登录账号**（`users` 仅保留；快照里的 `pwd` 明文被忽略）；门店 `code` 只读；应用锁：快照 `appLock.on=true` 且提供 4~6 位 `code` 时重新哈希落库。
- 对账报告：`{storeCode,members,prescriptions,products,gifts,orders,orderItems,ledger,membersPointsSum,ledgerNetSum,pointsConsistent,orderPayableSum,version}`；旧库没有流水时 `pointsConsistent=false` 仍可导入并如实提示。

---

## 5. 权限矩阵（服务端强制）

`ADMIN_ONLY` 动作集合与前端一致：`changePrice`、`voidOrder`、`disableMember`、`deleteMember`、`productWrite`、`giftManage`、`staffManage`、`exportData`、`storeWrite`、`viewFullAnalytics`、`applockReset`、`importData`。

| 能力 | admin | staff |
|---|---|---|
| 登录、开单、草稿、结算、打印标记、查会员/订单、识别会员、录处方、即时兑换与撤回 | ✓ | ✓ |
| 商品增改、礼品增删改、员工管理、门店/设置修改、看板趋势、导出、导入、整库快照/迁移 | ✓ | 403 `40301` |
| 作废订单、协议价（`agreedCents`） | ✓ | 403 `40301` |
| 看板概览 | 全量 | 仅本人当日单数/金额，其余 null |
| 手机号 | 完整 | 脱敏 |
| 导出完整手机号（`mask=false`） | 开启应用锁后需 `X-App-Lock-Token` | 403 |

`/auth/app-lock/change` 与 `/settings/app-lock` 要求管理员；已开启应用锁时改密需 `currentCode` 或有效 `lockToken`。

---

## 6. 数据模型要点

- 共 17 张表（`schema.sql`），核心 12 张与文档第 4 章字段对应；`orders.idem_key`、`orders(store_id, no)`、`orders(store_id, walkin_no)`（部分唯一索引）由数据库兜底。
- `members.points` 与 `points_ledger.delta` 累计一致：结算、兑换、撤回、作废全部在事务内同步更新并记录 `balance_after`；种子数据同样带完整流水，`GET /sync/snapshot` 可直接验证对账。
- 金额列全部 `INTEGER` 分；`discount_rate` 为 REAL（0~1）。
- 订单的 `rx` 与商品名称/规格/单价为**结算时快照**，之后改档案或改商品不回溯。
- 会话表 `sessions`：access/refresh token 均携带 `sid`；登出、停用员工、刷新轮换会使对应会话失效。
- 审计 `audit_logs` 记录结算、作废、兑换、撤回、导入导出、设置/门店/员工变更、快照替换等写操作。

### 与文档的少量实现约定

| 项 | 说明 |
|---|---|
| 数据库 | 当前用 SQLite 落地（环境无 PostgreSQL 服务）；结构/SQL 保持标准，切 PG 时替换 `db/index.js` 与 `schema.sql` 方言即可 |
| 无手机号会员 ID | 采用前端 `genIdentityNo` 规则 `M+yyyyMMdd+姓名码4位(+序号)`，而不是旧文档写的 `WK...` |
| 散客确认 | 除 `walkinNo` / `memberId:"walkin:..."` 外，支持 `"walkin": true` 由服务端生成单号 |
| 30 秒重复提交 | 返回 409 `40903` 并附 `data.orderId/no`；相同 `Idempotency-Key` 重放返回 200 `duplicate:true` |
| 导出脱敏 | 除手机号列外，会员 ID 内嵌的手机号前缀也同步打码 |
| 迁移账号 | 快照 `users` 只读不回写，避免把明文/旧密码写进 `users` |

---

## 7. 测试

```bash
cd server
npm test          # 66 pass / 0 fail（约 22s）
```

| 文件 | 用例数 | 覆盖 |
|---|---|---|
| `test/auth.test.js` | 9 | 登录/失败统一提示/5 次锁定、me/refresh 轮换/logout、401、staff 越权 403、协议价拦截、应用锁开关改密 |
| `test/members.test.js` | 10 | 列表筛选搜索、脱敏差异、lookup 优先级与候选、建档校验与编号、白名单 PATCH、停用、处方校验、生日 |
| `test/orders.test.js` | 12 | calcOrder 取整、草稿覆盖/转正、结算+礼品延迟扣分、积分不足、散客/非会员拦截、处方 40002、30s 防重、Idempotency-Key、散客单号与冲突、打印状态机、作废冲正、查询分页 |
| `test/points.test.js` | 7 | 礼品 CRUD 与校验、即时兑换、积分不足、撤回与重复撤回、仅最近一次、结算流水禁撤回、流水过滤分页、删礼品不动流水 |
| `test/import-export.test.js` | 9 | CSV（BOM/说明行/合并/跳过原因/重复提交）、GBK、TSV、SpreadsheetML、HTML 表格、XLSX（ZIP+共享字符串）、异常上传、CSV 导出脱敏、完整手机号+应用锁、XLS/全量/日志 |
| `test/analytics.test.js` | 6 | 看板概览 admin/staff 裁剪、7 日趋势、兑换笔数变化、结算与作废对今日营业额、生日提醒 |
| `test/catalog.test.js` | 4 | 商品、门店、员工邀请/停用同步账号、设置乐观锁与校验 |
| `test/snapshot.test.js` | 6 | 快照结构与对账、版本冲突、数据覆盖、结构校验、前端整库迁移（账号不覆盖/应用锁/单号续号）、无流水对账 |
| `test/concurrency.test.js` | 3 | 6 并发结算不重号不超扣、同幂等键并发只成一张单、并发兑换不扣成负数 |

测试使用独立内存库与随机端口（`test/helpers.js`），不会污染 `data/app.db`。

---

## 8. 与现有前端联调建议

1. **过渡方案（改动最小）**：前端 `DB` 层替换为 `fetch`：
   - 启动：`GET /sync/snapshot` → 填充本地 `DB`（或 `PUT /sync/snapshot` 回写整库，注意携带 `version`）。
   - 保存：整库 `PUT /sync/snapshot`（适合单机低频写；多设备并发写建议改细粒度接口）。
2. **正式方案**：把 `DB` 层各写操作对应到本文 API：
   - 登录 `POST /auth/login`，请求头带 `Authorization`；`guard(action)` 由服务端 `guard` 兜底。
   - 结算 `POST /orders`（离线补传带 `clientOpId`）；作废 `POST /orders/{id}/void`；撤回 `POST /ledger/{id}/undo-exchange`。
   - 礼品 `POST/PATCH/DELETE /gifts`；会员 `POST /members/lookup`、`POST /members`、`PATCH /members/{id}`。
   - 导入可继续用前端解析 + `POST /members`，或改为 `POST /imports/parse` + `POST /imports/commit`。
3. Android WebView：把 `HOST` 设为 `0.0.0.0` 或以 HTTPS 反向代理暴露；WebView 需 `usesCleartextTraffic` 或仅在调试期用 HTTP。若前端从加密资产加载（`file://` / 本地服务器），CORS 已放开可直接 `fetch`。

### 后续可补（当前未包含）

- PostgreSQL / Redis 版本与 Docker Compose 部署清单
- OpenAPI 3 描述文件 / Swagger UI
- 离线 outbox 同步端点（`GET /sync/changes?since=`）与定时对账任务
- 登录 / 应用锁接口的网关限流（当前仅账号锁定与应用锁锁定）
- 小票打印任务表 `print_jobs` 与 ESC/POS 服务端渲染
