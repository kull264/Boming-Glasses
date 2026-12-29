# 博明一眼镜 APP 后端开发文档

> 版本：v1.0　编写日期：2026-12-18
> 对应前端：`index.html`（单文件 SPA，Android WebView 壳）
> 前端本地库 Key：`localStorage["boming_glasses_db_v1"]`，DB 版本 `DB_VER = 2`

---

## 1. 文档目的与范围

当前应用是「单机离线可开单」的完整前端：会员档案、处方录入、开单结算、积分与礼品兑换、订单作废冲正、商品管理、数据看板、CSV/Excel 导入导出、应用锁、小票打印全部在浏览器端完成，数据落在 `localStorage`。代码中 `DB` 层被明确设计为「服务端中间件」的等价边界（见 `index.html` 第 471–476 行注释）。

本文档定义如何把这层 `DB` 替换为真正的后端服务，覆盖：

- 数据模型与表结构（由现有 JSON 库映射而来）
- 全部业务规则（金额、积分、兑换、作废、撤回、单号、会员识别）
- REST API 契约（请求 / 响应 / 错误码）
- 鉴权、权限矩阵、应用锁
- 事务、并发、幂等
- 离线同步、数据迁移、打印设备对接
- 安全、非功能需求、测试与分期实施

不在本文档范围：前端页面样式、小票排版细节、Android 壳打包（`app.bin` 加密混淆流程）。

---

## 2. 现状分析

### 2.1 分层结构

```
┌──────────────────────────────────────────────────────────┐
│  UI 层：render() + SC[pXX] 页面函数 + HANDLERS 事件表      │
├──────────────────────────────────────────────────────────┤
│  core 纯业务规则：calcOrder / validateRx / normalizeCell  │
│  analyticsData / exportRows / importMatch / buildOrder    │
├──────────────────────────────────────────────────────────┤
│  DB 层（等价服务端中间件边界）：loadDB / saveDB / guard     │
│  DB = { store, users, staff, members, products, gifts,     │
│         orders, ledger, settings, seq }                    │
├──────────────────────────────────────────────────────────┤
│  persistDB → localStorage（整库 JSON 覆盖写）               │
└──────────────────────────────────────────────────────────┘
```

### 2.2 现状约束

| 项目 | 现状 |
|---|---|
| 存储 | 单 key 全量 JSON，`saveDB()` 每次整库写入 |
| 并发 | 单设备单浏览器，无并发写冲突处理 |
| 鉴权 | 前端 `S.role`（admin / staff）+ `ADMIN_ONLY` 动作集合 + `guard()` |
| 账号 | 明文密码存 `DB.users`（演示用），需后端改为哈希 |
| 身份 | 无 token；登录态只在内存 `S.logged` |
| 打印 | Android `window.NativePrint` 原生桥（Socket 9100 / 蓝牙 SPP），前端生成 ESC/POS 字节流 |
| 单据 | 金额全部整数「分」；订单快照保存处方与商品明细 |
| 文件 | 导入解析在浏览器完成，导出为 CSV / SpreadsheetML `.xls` |
| 设备 | 单门店单机使用，不依赖网络 |

### 2.3 后端化目标

1. 多设备 / 多门店共享同一份数据，门店编码 `store.code` 作为数据归属维度。
2. 写操作全部经服务端校验，`guard()` 对应服务端权限中间件。
3. 保留离线开单能力：本地缓存 + 待同步操作队列，联网后补传。
4. 数据可迁移：现有 `localStorage` 库可一次性导入。
5. 向后兼容当前前端：先做「整库快照接口」过渡，再拆细粒度 REST。

---

## 3. 总体架构

### 3.1 推荐部署拓扑

```
Android WebView（沿用现有 index.html）
        │ HTTPS / JSON（Bearer Token）
        ▼
┌────────────────────────────────────────────┐
│ API 网关层：鉴权、限流、租户/门店路由、审计日志 │
├────────────────────────────────────────────┤
│ 应用服务层                                  │
│  AuthService   账号、登录、角色、应用锁校验    │
│  MemberService 会员、识别、导入导出            │
│  OrderService  草稿、结算、作废、打印状态       │
│  PointsService 积分流水、兑换、撤回、礼品清单   │
│  CatalogService 商品、门店、员工、设置          │
│  AnalyticsService 营业数据、看板               │
├────────────────────────────────────────────┤
│ 数据层：PostgreSQL / MySQL（事务 + 唯一约束）   │
│ 对象存储：导入原始文件、导出文件、备份           │
└────────────────────────────────────────────┘
```

### 3.2 技术选型建议

- 语言/框架：Spring Boot 3 / NestJS / FastAPI 均可；若团队沿用 Android，可选 Kotlin + Ktor。
- 数据库：PostgreSQL 14+（推荐，`CHECK`、部分唯一索引、`FOR UPDATE` 行锁完善）；金额列用 `BIGINT` 存分。
- 缓存：登录态可用 JWT 无状态；应用锁失败计数、幂等键用 Redis（无 Redis 可落库）。
- 接口风格：REST + JSON，UTF-8；时间统一 `YYYY-MM-DD HH:mm:ss`（门店本地时区 Asia/Shanghai），日期 `YYYY-MM-DD`。
- 金额：所有金额字段以 **整数分** 存储与传输，字段名统一 `*Cents`。

---

## 4. 数据模型

### 4.1 实体关系

```
stores 1─n users / staff
stores 1─n members 1─n prescriptions(member_rx)
stores 1─n products
stores 1─n gifts
stores 1─n orders 1─n order_items
members 1─n points_ledger n─1 orders（可空）
orders 1─n points_ledger（结算是 settle，作废是 void）
settings 1─1 stores
```

### 4.2 表结构

#### 4.2.1 `stores` 门店

| 字段 | 类型 | 约束 | 说明 |
|---|---|---|---|
| id | BIGSERIAL | PK | |
| code | VARCHAR(32) | UNIQUE NOT NULL | 店铺编码，如 `GD-SZ-0042`，开店生成不可改 |
| name | VARCHAR(64) | NOT NULL | 店名，小票抬头、作废确认取末两字 |
| addr | VARCHAR(128) | | 地址 |
| tel | VARCHAR(32) | | 电话 |
| since | VARCHAR(16) | | 开店时间（如 `2023-04`） |
| created_at / updated_at | TIMESTAMP | | |

#### 4.2.2 `users` 账号

| 字段 | 类型 | 约束 | 说明 |
|---|---|---|---|
| id | BIGSERIAL | PK | |
| store_id | BIGINT | FK | |
| phone | VARCHAR(11) | UNIQUE NOT NULL | 登录账号 |
| password_hash | VARCHAR(255) | NOT NULL | bcrypt / argon2id；**禁止明文** |
| role | VARCHAR(16) | NOT NULL | `admin` / `staff` |
| name | VARCHAR(32) | | |
| enabled | BOOLEAN | DEFAULT true | 停用后登录拒绝，历史单据保留 |
| failed_count | INT | DEFAULT 0 | 登录失败计数 |
| locked_until | TIMESTAMP | | 连续失败锁定 |
| created_at / last_login_at | TIMESTAMP | | |

#### 4.2.3 `staff` 员工展示表（可由 users 派生，保留兼容）

| 字段 | 类型 | 说明 |
|---|---|---|
| id | VARCHAR(32) | 兼容前端 `s1` / `uid()`，可用 UUID |
| store_id | BIGINT | |
| user_id | BIGINT | 关联 users，可空（待激活） |
| name | VARCHAR(32) | |
| phone | VARCHAR(20) | 展示用，带空格 |
| role | VARCHAR(16) | 店员 / 店长 |
| orders | INT | 开单数（统计可实时算，也可冗余） |
| enabled | BOOLEAN | |

邀请员工：`POST /api/staff/invite` 创建 `staff` + `users`（初始密码需服务端生成或强制首次改密）。

#### 4.2.4 `members` 会员 / 散客档案

| 字段 | 类型 | 约束 | 说明 |
|---|---|---|---|
| id | VARCHAR(32) | PK | 前端 `uid()`，后端可用 UUID |
| store_id | BIGINT | FK | |
| no | VARCHAR(32) | UNIQUE | 会员 ID。有手机号：`手机号 + yyyyMMdd`（建档日）；无手机号：`WK` + 11 位标识 |
| name | VARCHAR(64) | NOT NULL | |
| gender | VARCHAR(8) | | 男 / 女 / 不填 / 空 |
| age | INT | DEFAULT 0 | |
| phone | VARCHAR(11) | INDEX | 11 位纯数字或空；同一门店参与识别 |
| bday | VARCHAR(10) | | `YYYY-MM-DD` 或空 |
| note | VARCHAR(255) | | 过敏史 / 职业 / 偏好 |
| tag | VARCHAR(16) | | VIP / 老花 / 学生 / 散客 等 |
| color | VARCHAR(16) | | 头像底色，前端样式 |
| type | VARCHAR(16) | | `member` / `walkin` |
| points | BIGINT | DEFAULT 0 | 当前积分（冗余汇总，以 ledger 对账） |
| spend_cents | BIGINT | DEFAULT 0 | 累计消费（分） |
| visits | INT | DEFAULT 0 | 到店次数 |
| last_visit | DATE | | 最近到店 |
| status | VARCHAR(16) | | `active` / `disabled`（停用不物理删除） |
| rx | JSONB | | 当前/最近处方（见 4.2.5） |
| created_at | DATE | | 建档日期 |

> 会员删除策略：前端无物理删除，仅「停用」。后端同样只置 `status='disabled'`。

#### 4.2.5 `member_rx` 处方历史（对应 `member.prescriptions[]`）

| 字段 | 类型 | 说明 |
|---|---|---|
| id | VARCHAR(32) | PK |
| member_id | VARCHAR(32) | FK |
| date | DATE | 处方日期 |
| usage | VARCHAR(8) | `far` 远用 / `near` 近用 |
| rx | JSONB | 见下 |
| order_id | VARCHAR(32) | 可空，来源订单 |

`rx` JSON 结构（双眼七列）：

```json
{
  "od": { "sph": "-1.50", "cyl": "-0.50", "axis": "90", "pd": "30.0", "ph": "", "add": "" },
  "os": { "sph": "-1.75", "cyl": "-0.75", "axis": "150", "pd": "30.0", "ph": "", "add": "" }
}
```

字段含义：`sph` 球镜、`cyl` 柱镜、`axis` 轴位、`pd` 瞳距、`ph` 瞳高、`add` 下加。

处方校验规则（与前端 `validateRx` 一致）：

| 列 | 规则 |
|---|---|
| sph 球镜 | `free` 自由文本（可带 +/-，任意值不拦） |
| cyl 柱镜 | `free` 自由文本 |
| add 下加 | `free` 自由文本 |
| axis 轴位 | 0–180 整数，留空不拦 |
| pd 瞳距 | 20–45，步长 0.5 |
| ph 瞳高 | 0–50，步长 0.5，选填 |

#### 4.2.6 `products` 商品

| 字段 | 类型 | 说明 |
|---|---|---|
| id | BIGSERIAL | |
| store_id | BIGINT | |
| cat | VARCHAR(16) | `frame` 镜架 / `lens` 镜片 / `contact` 隐形 / `accessory` 配件 / `other` 其他 |
| name | VARCHAR(128) | |
| spec | VARCHAR(128) | 如 `52□18-145` |
| price_cents | BIGINT | 售价（分） |
| stock | INT | 库存 |
| on | BOOLEAN | 是否在售（停用后处方选款不显示） |

#### 4.2.7 `gifts` 积分兑换礼品清单

| 字段 | 类型 | 说明 |
|---|---|---|
| id | VARCHAR(32) | PK（种子 `g1`~`g3`，新增可用 uid） |
| store_id | BIGINT | |
| name | VARCHAR(128) | 礼品名称 |
| points | INT | 所需积分，1 ~ 999999 整数 |
| note | VARCHAR(128) | 备注，可空 |
| emoji | VARCHAR(16) | 图标字符 |
| bg | VARCHAR(32) | 图标底色 |

#### 4.2.8 `orders` 订单 / 草稿

| 字段 | 类型 | 说明 |
|---|---|---|
| id | VARCHAR(32) | PK |
| store_id | BIGINT | |
| no | VARCHAR(16) | 订单号，6 位递增（`DB.seq.orderNo`） |
| walkin_no | VARCHAR(24) | 散客单号 `WKYYYYMMDD-HHmmss`，同秒 `-01`；会员单为空 |
| member_id | VARCHAR(32) | 会员 ID；散客为 `walkin:...` 或空 |
| cust_name | VARCHAR(64) | 散客显示名，默认「一般消费」 |
| date | DATE | 开单日期 |
| usage | VARCHAR(8) | `far` / `near` |
| rx | JSONB | 结算时的处方快照 |
| subtotal_cents | BIGINT | 原价合计 |
| discount_rate | DECIMAL(4,2) | 折扣率，默认 1 |
| discount_cents | BIGINT | 折扣金额 |
| coupon_cents | BIGINT | 优惠券金额（分） |
| payable_cents | BIGINT | 实收 |
| points_earned | INT | 本单获得积分 |
| status | VARCHAR(16) | `draft` / `settled` / `printed` / `void` |
| created_by | VARCHAR(16) | 创建角色 |
| agreed | BOOLEAN | 是否协议价 |
| agreed_reason | VARCHAR(128) | 协议价原因 |
| created_at / settled_at / printed_at / voided_at | TIMESTAMP | |
| client_uuid | VARCHAR(64) | 可选，离线同步幂等键 |

#### 4.2.9 `order_items` 订单商品明细

| 字段 | 类型 | 说明 |
|---|---|---|
| id | BIGSERIAL | |
| order_id | VARCHAR(32) | FK |
| cat | VARCHAR(16) | 分类 |
| name | VARCHAR(128) | 商品名称 |
| spec | VARCHAR(128) | 规格 |
| qty | INT | 数量，≥1 |
| unit_price_cents | BIGINT | 单价（分） |
| amount_cents | BIGINT | `unit_price_cents * qty` |
| product_id | BIGINT | 来自商品库时关联；自定义商品为空 |
| gift | BOOLEAN | 是否积分礼品行 |
| gift_id | VARCHAR(32) | 礼品 ID |
| gift_points | INT | 该礼品待扣 / 已扣积分 |

#### 4.2.10 `points_ledger` 积分流水

| 字段 | 类型 | 说明 |
|---|---|---|
| id | VARCHAR(32) | PK |
| store_id | BIGINT | |
| member_id | VARCHAR(32) | FK |
| delta | INT | 正数增加，负数扣减 |
| reason | VARCHAR(16) | 见下表 |
| balance_after | INT | 变动后余额 |
| order_id | VARCHAR(32) | 关联订单，可空 |
| gift_id | VARCHAR(32) | 关联礼品，可空 |
| note | VARCHAR(128) | 礼品名 / 撤回说明 |
| ref_id | VARCHAR(32) | 关联合并流水（撤回指向原兑换流水 id） |
| reversed | BOOLEAN | 该笔兑换是否已撤回 / 被作废冲正 |
| at | TIMESTAMP | 发生时间 |

`reason` 枚举：

| 值 | 含义 | delta |
|---|---|---|
| `settle` | 结算获得消费积分（实收每满 1 元 1 分，向下取整） | + |
| `exchange` | 积分兑换礼品扣分（结算时扣，或旧版即时兑换） | - |
| `exchangeBack` | 撤回兑换 / 作废订单退回礼品积分 | + |
| `void` | 订单作废冲正消费积分 | - |

#### 4.2.11 `settings` 门店设置（1:1 stores）

| 字段 | 说明 |
|---|---|
| ticket | 小票样式：`standard` / `large` / `slim` / `label` |
| printer_name | 打印机型号名 |
| bt | `{on, dev, mac}` 蓝牙打印配置 |
| wifi | `{on, dev}` WiFi 打印配置（`dev` 为 `ip:9100`） |
| app_lock | `{on, code_hash, auto, bio, fail, locked_until}` |
| export_log | 导出日志数组 `{at, scope, fmt, mask, app, rows}` |
| import_log | 导入日志数组 `{at, file, imported, merged, skipped, total}` |

#### 4.2.12 `seq` 编号序列

- `order_no`：订单号自增（当前种子 232，按 6 位补零）
- `member_seq`：无手机号会员 ID 生成序列

后端建议用数据库 sequence 或 `SELECT ... FOR UPDATE` 更新 `store_counters` 表保证不重号。

#### 4.2.13 其他辅助表（建议新增）

- `refresh_tokens` / `sessions`：登录会话
- `audit_logs`：写操作审计（谁、何时、做了什么、前后差异）
- `sync_ops`：离线操作队列的幂等记录（`client_op_id` 唯一）
- `print_jobs`（可选）：小票打印任务记录

---

## 5. 核心业务规则

### 5.1 金额与订单计算（`calcOrder`）

```
subtotal = Σ(items.unitPriceCents * qty)
discount = min(subtotal, round(subtotal * (1 - discountRate) / 100) * 100)   // 四舍五入到元
payable  = agreedCents != null && agreedCents >= 0
         ? max(0, round(agreedCents))
         : max(0, subtotal - discount - couponCents)
points   = floor(payable / 100)        // 1 元 = 1 分
```

- 所有金额为整数分；折扣金额按元四舍五入。
- 协议价 `agreedCents` 优先于折扣与优惠券。
- 实收不足 0 时置 0。

### 5.2 积分规则

1. 消费积分：结算成功时 `member.points += pointsEarned`，写 `settle` 流水。
2. 积分兑换礼品采用「**结算时才扣分**」：
   - 在处方单选择礼品：仅把礼品行加入 `S.items`（`gift:true, giftPoints:N, unitPriceCents:0`），此时不扣积分、不写流水。
   - 删除礼品行 / 清空商品：积分不变。
   - 点击结算「完成」：校验会员为 active 会员且 `member.points >= ΣgiftPoints`，不足则拦截并提示差额；通过后先发放本单消费积分（`settle`），再逐件扣礼品积分：每件写一条 `exchange` 流水（`delta=-N, note=礼品名, orderId, giftId`）。
   - 同一单多件礼品时按加入顺序逐条扣减，`balanceAfter` 逐条记录。
3. 旧版即时兑换（数据页「可兑换」直接兑换）：
   - 校验积分足够后扣分，写 `exchange` 流水；
   - 提供「撤回」：仅对最近一次即时兑换（`S.lastExchange`）有效，撤回时将原流水标记 `reversed=true`，并写一条 `exchangeBack`（`delta=+N, refId=原流水id`）。
4. 礼品清单管理为管理员权限（`giftManage`），员工只读；删除礼品不修改已产生流水。
5. 经营看板「积分兑换笔数」= `ledger` 中 `reason='exchange' && reversed=false` 的条数。

### 5.3 结算事务（`settleOrder`）

单事务内完成：

```
1. 校验顾客已确认（customerId 非空）
2. 若有礼品行：
   a. 会员必须存在、type=member、status=active
   b. member.points >= 礼品积分合计，否则返回 409 + 差额
3. 幂等校验：同一会员 + 同一处方 + 同一商品 + 折扣/优惠 在 30 秒内重复提交 → 返回已有订单
4. 生成订单号 order_no（事务内加锁）
5. 插入 order (status=settled) 与 order_items
6. 更新会员：visits+1, spend_cents+=payable, points+=pointsEarned, last_visit=date
7. 插入 prescription 快照
8. 写 settle 流水
9. 对每个礼品行：member.points -= giftPoints，写 exchange 流水
10. 提交；返回 order + 积分结果
```

### 5.4 作废冲正（`voidOrder`）

- 仅管理员，需输入店名末两字作为确认文字（`DB.store.name.slice(-2)`）。
- 已作废订单拒绝重复作废。
- 冲正内容：
  - `order.status = 'void'`, `voided_at = now`
  - 会员 `points = max(0, points - pointsEarned)`，`spend_cents = max(0, spend_cents - payable)`，`visits = max(0, visits - 1)`
  - 写 `void` 流水（`delta = -pointsEarned`）
  - 退回该单已扣的礼品积分：`points += ΣgiftPoints`，把该订单所有 `exchange` 流水标记 `reversed=true`，写一条 `exchangeBack`（`note=作废订单退回积分礼品：礼品A、礼品B`）
- 作废单不计入营业额与数据查询（`activeOrders = status ∈ {settled, printed}`）。

### 5.5 草稿（`saveDraft`）

- 需先确认顾客；草稿 `status='draft'`，不占单号递增以外的统计、不计营业额、不产生积分。
- 同一 `draftId` 重复保存覆盖更新。
- `resumeDraft` 将订单明细、处方、折扣还原到开单上下文。

### 5.6 订单状态机

```
draft ──settle──▶ settled ──print ok──▶ printed
                    │                      │
                    └────── void ──────────┴──▶ void
```

- `settled → printed`：仅发送打印字节流成功后置位；失败保持 `settled`，不误标。
- `printed → void`：允许作废。
- `draft` 不能直接打印 / 作废。
- 幂等：重复打印不再产生新订单，仅保持 / 更新 `printed_at`。

### 5.7 单号与编号

| 编号 | 规则 |
|---|---|
| 订单号 `no` | `store_counters.order_no` 自增，6 位补零，如 `000233` |
| 散客单号 `walkin_no` | `WK` + `yyyyMMdd-HHmmss`；同秒冲突追加 `-01`、`-02`…… 库内唯一 |
| 会员 ID `no` | 有手机号：`手机号 + 建档日期 yyyyMMdd`；无手机号：`WK` + 11 位数字标识 |
| 礼品 ID | 前端 `g1/g2/g3` 或 `uid()`，后端可统一 UUID / snowflake |

### 5.8 会员识别与建档

识别优先级：**手机号 > 用户点选确认 > 姓名 + 生日**。

1. 手机号标准化：去掉非数字，11 位才参与匹配；匹配 `status='active'` 的会员。
2. 姓名标准化：去空白、小写；生日标准化为 `YYYY-MM-DD`（`normBday` 支持多种写法归一）。
3. 同名 + 同生日有多条 → 返回候选列表，必须由用户点选，**禁止自动合并**。
4. 姓名唯一命中时，生日只作为消歧线索，不覆盖老档案生日。
5. 用户可强制「都不是 · 新建」。
6. 命中老会员时回写可由「顾客信息页」修改的档案字段；新会员建档生成 `no`、初始 `points=0, visits=0, spend_cents=0`。
7. 散客消费不建档：`walkinNo` 记录，订单进订单表参与营业额。

### 5.9 导入规则

- 支持格式：`.csv/.txt`（逗号/制表符/分号/竖线自动识别，RFC 4180，带引号转义）、`.xlsx`、SpreadsheetML `.xls`、HTML 表格型 `.xls`。
- 编码探测：UTF-8（含 BOM）/ UTF-16 LE / UTF-16 BE / GB18030。
- 列名模糊匹配（别名表 `IMPORT_COLS`）：姓名、手机号、性别、年龄、生日、备注。
- 上限 20,000 行；超限直接拒绝并提示。
- 行级校验：缺姓名跳过、手机号非法跳过并统计原因；同文件内去重。
- 合并规则 `importMatch`：手机号相同（11 位）或姓名+生日相同视为同一会员；合并时只补空字段，不覆盖已有非空值；新增会员默认 `type=member`。
- 导入先「预解析预览」（新增/合并/跳过数量与原因），确认后 `commitImport` 落库，并写入 `settings.import_log`。
- 后端建议：文件上传 → 异步解析任务 → 返回任务结果与预览 → 确认提交（或同步处理，<=2 万行可同步）。

### 5.10 导出规则

| 范围 | 内容 |
|---|---|
| `member` | 会员清单：姓名、性别、年龄、手机号（可脱敏）、生日、备注、会员 ID、类型、积分、累计消费、到店次数、最近到店、状态 |
| `rx` | 订单/处方：单号、日期、会员、R:L 球镜/柱镜/轴位、原价、折扣、优惠、实收、积分、状态 |
| `all` | 会员 + 订单全量汇总 |

- 格式：CSV（UTF-8 BOM，CRLF，`csvCell` 转义）或 SpreadsheetML `.xls`。
- 脱敏：默认手机号中间四位打码 `138****9265`；导出完整手机号需管理员且通过应用锁校验。
- 导出动作要求 `exportData` 权限，并记录 `export_log`。

### 5.11 应用锁

- 4–6 位数字密码，本地仅存 `hashCode`（前端为非加密哈希）；后端应存 bcrypt/argon2。
- 连续 5 次错误锁定 10 分钟（`lockedUntil`），成功重置计数。
- 受保护动作：导出完整手机号、查看完整手机号等。后端可在敏感接口上要求 `X-App-Lock-Token` 或二次验证。

### 5.12 打印与设备

- 小票字节流由前端 `buildReceipt` 生成 ESC/POS 指令，经 `NativePrint.send(base64/hex)` 交给 Android 原生层：
  - WiFi：`ip:9100` Socket
  - 蓝牙：SPP `BluetoothSocket`
- 后端可选职责：
  - 下发门店打印配置（`settings.bt/wifi/printerName/ticket`）
  - 记录打印任务与结果（`print_jobs`）
  - 接收 App 上报的 `printed_at` 并推进订单状态（接口 `POST /api/orders/{id}/printed`）
- 口袋打印机（喵喵机/咕咕机/PeriPage 等私有协议机型）前端已拦截，后端无需处理。

### 5.13 经营分析指标（`analyticsData`）

| 指标 | 口径 |
|---|---|
| 会员总数 | `members.status='active'` 数量 |
| 本月新增 | `createdAt` 年月 = 当月 |
| 今日营业额 | 当日 `activeOrders` 的 `payableCents` 合计 |
| 今日单数 | 当日 `activeOrders` 数量，含散客单数与金额 |
| 近 7 日趋势 | 按日汇总营业额、单数、散客单数、散客金额 |
| 复购率 | 近 90 天非散客订单按会员分组，下单 ≥2 次的会员占比 |
| 积分兑换笔数 | `ledger` 中 `reason='exchange' && !reversed` |
| 生日提醒 | 未来 3 天内过生日（按 `bday` 月日）的活跃会员 |
| 90 天未到店 | `lastVisit` 距今 > 90 天的会员 |

员工（`staff`）角色在数据看板只能看本人当日开单，其余指标锁定（后端对敏感分析接口按角色裁剪字段或返回 403）。

---

## 6. API 设计

### 6.1 通用约定

- Base URL：`https://api.example.com/api/v1`
- 编码：`Content-Type: application/json; charset=utf-8`
- 鉴权：`Authorization: Bearer <access_token>`（JWT，建议 2h 过期 + refresh token 7 天）
- 门店维度：token 内携带 `storeId`，或请求头 `X-Store-Code: GD-SZ-0042`
- 金额单位：整数分；布尔用 `true/false`；空值用 `null`
- 分页：`?page=1&size=20`，响应 `{ items, total, page, size }`
- 幂等：写操作支持请求头 `Idempotency-Key`（或 body `clientOpId`），30 秒内重复结算返回已有单
- 时间：`YYYY-MM-DD HH:mm:ss`（Asia/Shanghai）

统一响应包：

```json
{ "code": 0, "message": "ok", "data": { } }
```

错误响应：

```json
{ "code": 40901, "message": "积分不足，还差 120 分", "data": null }
```

### 6.2 认证与账号

| 方法 | 路径 | 说明 | 权限 |
|---|---|---|---|
| POST | `/auth/login` | 手机号 + 密码 + 角色登录，返回 token 与用户信息 | 公开 |
| POST | `/auth/logout` | 注销当前 token | 登录 |
| POST | `/auth/refresh` | 刷新 access token | refresh token |
| GET | `/auth/me` | 当前登录人、角色、门店、应用锁状态 | 登录 |
| POST | `/auth/app-lock/verify` | 校验应用锁密码，返回短期 `lockToken` | 登录 |
| POST | `/auth/app-lock/change` | 修改应用锁密码（管理员） | admin |

登录请求示例：

```json
POST /api/v1/auth/login
{ "phone": "13884719265", "password": "bm123456", "role": "admin" }
```

响应：

```json
{
  "code": 0, "message": "ok",
  "data": {
    "accessToken": "eyJ...",
    "refreshToken": "eyJ...",
    "user": { "id": 1, "name": "店主", "role": "admin", "storeId": 1, "storeCode": "GD-SZ-0042" },
    "appLock": { "on": false }
  }
}
```

登录失败统一提示「账号或密码不对」（不区分账号不存在与密码错误）；连续 5 次失败锁定 10 分钟。

### 6.3 会员

| 方法 | 路径 | 说明 | 权限 |
|---|---|---|---|
| GET | `/members` | 列表；参数 `q`（姓名/手机号/会员 ID）、`filter`（全部/会员/散客/VIP/本月生日/90天未到店）、`status`、分页 | 登录 |
| GET | `/members/{id}` | 档案详情（含处方历史、积分流水摘要） | 登录 |
| POST | `/members/lookup` | 会员识别：`{phone}` 或 `{name, bday}`，返回 `{source, member, candidates}` | 登录 |
| POST | `/members` | 新建会员（建档） | 登录 |
| PATCH | `/members/{id}` | 修改档案（仅白名单字段 name/gender/age/phone/bday/note/tag） | 登录 |
| POST | `/members/{id}/disable` | 停用档案（不物理删除） | admin |
| GET | `/members/{id}/prescriptions` | 处方历史 | 登录 |
| POST | `/members/{id}/prescriptions` | 新增处方（通常由结算自动写入） | 登录 |
| GET | `/members/birthdays` | 未来 N 天生日提醒，默认 3 | 登录 |

`POST /members/lookup` 响应示例：

```json
{ "source": "phone", "member": { "id": "m1", "no": "1388471926520230401", "name": "陈雨桐", "points": 1200 }, "candidates": [] }
```

`source` 取值：`phone` / `nameBday` / `name` / `ambiguous` / `pick` / `new`。

### 6.4 商品

| 方法 | 路径 | 说明 | 权限 |
|---|---|---|---|
| GET | `/products` | 商品列表，`cat`、`on`、`q` 过滤 | 登录 |
| POST | `/products` | 新增商品 | admin |
| PATCH | `/products/{id}` | 修改商品（名称/规格/分类/价格/库存/上下架） | admin |

### 6.5 订单与开单

| 方法 | 路径 | 说明 | 权限 |
|---|---|---|---|
| POST | `/orders/calc` | 试算：传 items、discountRate、couponCents、agreedCents，返回 subtotal/discount/payable/points | 登录 |
| POST | `/orders/drafts` | 保存草稿（可带 id 覆盖） | 登录 |
| GET | `/orders` | 订单查询：`scope=member/walkin`、`dateMode=today/yesterday/week/month/all/YYYY-MM-DD`、`q`（单号/顾客/商品/日期）、`status`、分页 | 登录 |
| GET | `/orders/{id}` | 订单详情（含 items、rx 快照、流水） | 登录 |
| POST | `/orders/{id}/settle` 或 `POST /orders/settle` | 结算：一次完成建单、积分、礼品扣分 | 登录 |
| POST | `/orders/{id}/void` | 作废冲正：`{confirmText}` 必须等于店名末两字 | admin |
| POST | `/orders/{id}/printed` | 标记已打印（原生打印成功后调用），可附 `device`, `copies` | 登录 |

结算请求示例：

```json
POST /api/v1/orders
{
  "memberId": "m1",
  "walkinNo": null,
  "custName": "陈雨桐",
  "usage": "far",
  "rx": { "od": {"sph":"-1.50","cyl":"-0.50","axis":"90","pd":"30.0","ph":"","add":""},
          "os": {"sph":"-1.75","cyl":"-0.75","axis":"150","pd":"30.0","ph":"","add":""} },
  "items": [
    { "cat":"frame", "name":"金属半框 · 枪色", "spec":"52□18-145", "qty":1, "unitPriceCents":19800, "productId":1 },
    { "cat":"lens", "name":"1.67 非球面 · 防蓝光", "spec":"单光 / 绿膜", "qty":1, "unitPriceCents":19800, "productId":4 },
    { "cat":"other", "name":"镜片清洁液", "spec":"积分兑换 · 扣 200 分", "qty":1, "unitPriceCents":0,
      "gift": true, "giftId": "g1", "giftPoints": 200, "productId": null }
  ],
  "discountRate": 1,
  "couponCents": 0,
  "agreedCents": null,
  "agreed": false,
  "agreedReason": ""
}
```

结算响应：

```json
{
  "code": 0, "message": "ok",
  "data": {
    "order": {
      "id": "oabc123", "no": "000233", "status": "settled",
      "subtotalCents": 39600, "discountCents": 0, "couponCents": 0,
      "payableCents": 39600, "pointsEarned": 396,
      "createdAt": "2026-12-18 10:20:00"
    },
    "member": { "id": "m1", "points": 1396 },
    "giftPointsDeducted": 200,
    "exchangeTotal": 200
  }
}
```

结算业务错误：

| HTTP | code | message 示例 |
|---|---|---|
| 400 | 40001 | 请先确认顾客 |
| 400 | 40002 | 处方校验失败（附 `rxErrs`） |
| 409 | 40901 | 可用积分不足，还差 120 分 · 请删除部分积分礼品 |
| 409 | 40902 | 积分礼品需绑定会员 · 请确认顾客 |
| 409 | 40903 | 30 秒内重复提交已拦截 · 只生成一张单 |
| 404 | 40401 | 会员不存在 |

作废请求：

```json
POST /api/v1/orders/oabc123/void
{ "confirmText": "眼镜" }
```

### 6.6 积分与礼品

| 方法 | 路径 | 说明 | 权限 |
|---|---|---|---|
| GET | `/gifts` | 礼品清单 | 登录 |
| POST | `/gifts` | 新增礼品 `{name, points, note, emoji, bg}` | admin |
| PATCH | `/gifts/{id}` | 修改礼品 | admin |
| DELETE | `/gifts/{id}` | 删除礼品（不改已产生流水） | admin |
| GET | `/members/{id}/ledger` | 积分流水（可按 reason 过滤、分页） | 登录 |
| POST | `/members/{id}/exchange` | 旧版即时兑换 `{giftId}`（扣分并写流水） | 登录 |
| POST | `/ledger/{id}/undo-exchange` | 撤回一次即时兑换（对应 `exchangeUndo`），写 `exchangeBack` | 登录 |

礼品校验：`points` 必须为 1 ~ 999999 整数；`name` 必填。

### 6.7 门店、员工、设置

| 方法 | 路径 | 说明 | 权限 |
|---|---|---|---|
| GET | `/store` | 门店信息 | 登录 |
| PATCH | `/store` | 修改门店信息（店名/地址/电话），店铺编码只读 | admin |
| GET | `/staff` | 员工列表 | admin |
| POST | `/staff/invite` | 邀请员工（创建账号 + 初始密码） | admin |
| PATCH | `/staff/{id}/toggle` | 启用 / 停用员工（同步账号 enabled） | admin |
| GET | `/settings` | 设置（打印、应用锁、小票样式等） | 登录 |
| PATCH | `/settings` | 修改设置（打印配置、小票样式等） | admin |
| POST | `/settings/app-lock` | 开启 / 关闭 / 修改应用锁 | admin |

### 6.8 导入导出

| 方法 | 路径 | 说明 | 权限 |
|---|---|---|---|
| POST | `/imports/parse` | `multipart/form-data` 上传文件，返回预览 `{total, ok, skip, merged, fresh, rows, reasons}` | admin |
| POST | `/imports/commit` | 传 `uploadId`（或 token），执行落库，返回新增/合并/跳过 | admin |
| GET | `/exports` | `?scope=member|rx|all&format=csv|xls&mask=true`，返回文件流 | admin |
| GET | `/logs/import` / `/logs/export` | 导入导出日志 | admin |

> 导入解析也可继续放在前端（现状已实现），后端只提供 `POST /imports/members` 批量写入接口；两种方式二选一，推荐后端解析以便多端一致。

### 6.9 数据看板

| 方法 | 路径 | 说明 | 权限 |
|---|---|---|---|
| GET | `/analytics/overview` | 会员总数、本月新增、今日营业额/单数/散客、积分兑换笔数、复购率 | admin 全量；staff 仅返回本人当日开单 |
| GET | `/analytics/trend?days=7` | 近 7 日营业额趋势、散客占比 | admin |
| GET | `/analytics/birthdays?days=3` | 生日提醒列表 | 登录 |

### 6.10 兼容过渡接口（整库快照）

若希望前端**不改代码**直接接后端，可先提供整库同步接口（把 `localStorage` JSON 整体上传/下载）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/sync/snapshot` | 返回与 `localStorage["boming_glasses_db_v1"]` 同构的整库 JSON |
| PUT | `/sync/snapshot` | 传整库 JSON 覆盖写（带 `version` 乐观锁，冲突返回 409） |

后端在此接口内部仍应校验结构并拆分入库；仅作为过渡，后续再切换到细粒度 API。

---

## 7. 鉴权与权限矩阵

### 7.1 角色

| 角色 | 说明 |
|---|---|
| `admin` | 店主 / 管理员，全部权限 |
| `staff` | 店员，可开单、查会员、录处方；管理与敏感写操作禁止 |

### 7.2 `ADMIN_ONLY` 动作集合（与前端一致，服务端必须强校验）

`changePrice`（改价/协议价）、`voidOrder`（作废）、`disableMember`（停用会员）、`deleteMember`、`productWrite`（商品增改）、`giftManage`（礼品清单管理）、`staffManage`（员工管理）、`exportData`（导出）、`storeWrite`（门店信息修改）、`viewFullAnalytics`（完整经营看板）、`applockReset`（应用锁重置）。

### 7.3 服务端中间件建议

```
anyRoute → authMiddleware（校验 token，注入 req.user{id, role, storeId}）
         → guardMiddleware(action)（按 7.2 校验角色，失败返回 403 code=40301 "员工无此权限 · 请联系管理员"）
         → handler
```

- 员工越权写操作在前端已拦，但服务端必须再校验一次。
- 员工查询看板：仅返回本人当日订单统计，其余字段置 `null` 或返回 403。
- 手机号查看 / 导出完整手机号：管理员 + 应用锁二次校验。

---

## 8. 事务、并发与一致性

1. 结算、作废、撤回兑换、导入提交必须在数据库事务内完成。
2. 订单号生成：`SELECT ... FOR UPDATE` 更新 `store_counters.order_no`，或使用 PostgreSQL sequence。
3. 积分更新：对 `members` 行加锁（`SELECT ... FOR UPDATE`），保证 `balance_after` 与汇总一致；`members.points` 应等于 ledger 累计变更（可用定时对账任务校验）。
4. 幂等：
   - 结算：`Idempotency-Key` 或 30 秒同内容窗口 + 订单状态检查；
   - 离线补传：每条操作携带 `clientOpId`（UUID），服务端 `sync_ops` 表唯一约束去重。
5. 乐观锁：整库快照 / 设置更新带 `version` 字段，冲突返回 409。
6. 删除策略：会员、商品、员工、礼品均为停用 / 软删除（`status` / `on` / `enabled`），历史订单快照不受影响。
7. 订单内 `rx`、商品名称规格价格为**结算时快照**，后续修改会员档案或商品不回溯改单。

---

## 9. 离线与同步方案

### 9.1 本地缓存

- 推荐把 `localStorage` 迁移到 IndexedDB（大数据量）或保留 localStorage 作缓存。
- 缓存内容：会员、商品、礼品、设置、最近 N 天订单、未同步操作队列 `outbox`。
- 启动流程：先读缓存渲染 → 请求 `GET /sync/changes?since=...` 拉增量 → 逐条提交 `outbox`。

### 9.2 离线操作队列

```json
{
  "clientOpId": "uuid",
  "type": "order.settle | order.void | member.create | member.update | gift.save | exchange.undo",
  "payload": { },
  "createdAt": "2026-12-18 10:20:00",
  "retry": 0,
  "status": "pending | synced | failed"
}
```

- 按创建顺序串行提交，失败重试采用指数退避（30s → 2m → 10m）。
- 依赖型操作（如先建会员再结算）需保证顺序；服务端按 `clientOpId` 幂等。
- 冲突策略：会员档案字段级 last-write-wins；积分与订单以服务端为准（离线结算在服务端可能失败：如积分不足，需提示用户并允许作废本地单）。

### 9.3 多设备实时性

- 简单方案：App 前台定时轮询（如 30 秒）或回到前台时拉取增量。
- 进阶：WebSocket / SSE 推送订单与会员变更。

---

## 10. 数据迁移（现有 localStorage → 后端）

### 10.1 现状库字段映射

| localStorage 字段 | 后端表 | 说明 |
|---|---|---|
| `v` | — | DB 版本 2，仅迁移校验 |
| `store` | `stores` | 单店记录，code 唯一 |
| `users` | `users` | 密码改为 bcrypt 哈希重新设置 |
| `staff` | `staff` | 关联 users（按手机号匹配） |
| `members` | `members` + `member_rx` | `prescriptions[]` 拆表，`rx` 存 JSONB |
| `products` | `products` | |
| `gifts` | `gifts` | |
| `orders` | `orders` + `order_items` | 拆明细；`items` 中礼品字段入 `order_items` |
| `ledger` | `points_ledger` | 字段一一对应 |
| `settings` | `settings` | JSONB 或拆分列 |
| `seq` | `store_counters` | `order_no`、`member_seq` |

### 10.2 迁移步骤

1. 前端导出 `localStorage` JSON（或后端提供 `POST /migrate/snapshot` 导入整库）。
2. 校验：`v`、必需数组、会员 `id/no` 唯一、订单号不重复、`items` 合法。
3. 事务内按依赖顺序写入：stores → users/staff → members → member_rx → products → gifts → orders → order_items → ledger → settings → seq。
4. 对账：会员数、订单数、订单实收合计、积分余额合计（ledger 汇总 vs members.points）。
5. 迁移后生成迁移报告（成功 / 跳过 / 修正项），保留原始 JSON 备份文件。

---

## 11. 安全与隐私

1. 传输：全站 HTTPS（TLS 1.2+），禁用明文 HTTP。
2. 密码：bcrypt（cost≥10）或 argon2id；初始密码 `bm123456` 仅在员工邀请演示场景使用，上线强制首次改密。
3. Token：JWT 短过期 + refresh token 轮换；登出拉黑。
4. 敏感信息：手机号默认脱敏返回（列表 / 导出 / 员工视图）；完整手机号仅管理员且经应用锁二次验证。
5. 应用锁：失败计数与锁定在服务端记录，防止清本地数据绕过；应用锁密码哈希存储。
6. 权限：所有写接口服务端强制 `guard` 校验；越权返回 403 并记录审计日志。
7. 审计：结算、作废、撤回、积分调整、导出、成员变更写 `audit_logs`（操作人、时间、IP、前后值摘要）。
8. 输入校验：姓名/规格长度限制、金额非负、数量 1–99、积分整数范围、处方逐列校验；输出转义防 XSS（前端已有 `esc()`，后端返回纯数据）。
9. 备份：每日全量 + binlog/WAL 增量；备份加密并异地保存；保留 ≥ 30 天。
10. 文件上传：限制大小（如 5MB）、仅允许 csv/txt/xls/xlsx、解析超时与行数上限（2 万行）。

---

## 12. 非功能需求

| 项目 | 建议指标 |
|---|---|
| 响应时间 | 常规查询 P95 < 300ms；结算 < 500ms |
| 并发 | 单店支持 5–10 台设备同时开单不重号不超扣积分 |
| 可用性 | 99.9%；离线时前端可继续开单并排队同步 |
| 数据量 | 单店会员 10 万、订单 100 万级，索引：members(store_id, phone)、members(store_id, name)、orders(store_id, date)、orders(store_id, member_id)、ledger(member_id, at) |
| 日志 | 访问日志、错误日志、审计日志分离；敏感字段脱敏 |
| 监控 | 接口错误率、慢查询、登录失败次数、同步队列积压告警 |
| 部署 | 容器化 + 反向代理；数据库主从 / 定时备份 |

---

## 13. 测试与验收

### 13.1 业务规则测试（对照现有前端测试）

应覆盖：金额计算与取整、处方校验、会员识别优先级、草稿、结算幂等、礼品延迟扣分、积分不足拦截、作废冲正（含礼品退回）、撤回兑换、礼品增删改权限、导入解析（CSV/xlsx/编码/合并）、导出脱敏、看板指标口径、单号生成与散客单号冲突。

### 13.2 接口测试

- 每个写接口：正常、参数缺失、越权（staff）、重复提交、并发（同一会员同时两单兑换）。
- 幂等：相同 `Idempotency-Key` 重复结算只生成一张单。
- 回滚：结算过程中某步失败，订单、会员积分、流水全部回滚。

### 13.3 验收清单

- [ ] 现有前端功能全部可经后端完成
- [ ] localStorage 整库可完整迁移，对账一致
- [ ] 员工越权调用管理接口返回 403
- [ ] 并发结算不产生重号、不超扣积分
- [ ] 作废 / 撤回后积分与流水余额一致
- [ ] 离线补传重复提交不产生重复订单
- [ ] 导出文件格式与字段与前端一致（CSV UTF-8 BOM / .xls）
- [ ] 敏感手机号脱敏与完整查看受控

---

## 14. 分期实施建议

| 阶段 | 内容 | 产出 |
|---|---|---|
| P0 需求确认 | 确认部署形态（单店本地 vs 云端多店）、数据库选型、离线要求 | 技术方案评审 |
| P1 基础服务 | 建表、鉴权、会员、商品、礼品、设置、门店、员工接口 | 可用 API + Swagger |
| P2 核心交易 | 订单试算、草稿、结算事务、作废、积分流水、撤回 | 核心链路联调通过 |
| P3 导入导出与看板 | 文件导入解析、导出、分析接口、日志 | 功能完整 |
| P4 迁移与兼容 | 整库快照接口 / localStorage 迁移工具、前端切流 | 老数据无损迁移 |
| P5 离线同步 | outbox 队列、增量拉取、冲突处理、重试 | 断网可用、联网补传 |
| P6 加固上线 | 安全审计、压测、备份、监控告警 | 上线验收 |

---

## 15. 附录

### 15.1 关键枚举速查

- 商品分类 `cat`：`frame` / `lens` / `contact` / `accessory` / `other`
- 订单状态 `status`：`draft` / `settled` / `printed` / `void`
- 用途 `usage`：`far`（远用）/ `near`（近用）
- 会员类型 `type`：`member` / `walkin`
- 会员状态 `status`：`active` / `disabled`
- 角色 `role`：`admin` / `staff`
- 积分流水 `reason`：`settle` / `exchange` / `exchangeBack` / `void`
- 小票样式 `ticket`：`standard` / `large` / `slim` / `label`
- 散客日期筛选 `dateMode`：`today` / `yesterday` / `week` / `month` / `all` / `YYYY-MM-DD`

### 15.2 现有前端测试脚本（可作为后端用例参考）

位于 `C:/temp/import-test/`：`run-tests.js`（导入 16 项）、`gift-redeem-test.js`（结算与礼品 13 项）、`exchange-undo-test.js`（撤回 8 项）、`exchange-pick-test.js`（兑换对象 8 项）、`p04-clear-items-test.js`（老商品清空 6 项）、`rx-auto-test.js`（处方自动补点 24 项）、`rx-clear-test.js`、`add-item-test.js`、`p06check.js`、`ui-check.js`、`load-check.js` 等。

### 15.3 示例：整库 JSON 结构（localStorage 原样）

```json
{
  "v": 2,
  "store": { "name": "明视眼镜店", "code": "GD-SZ-0042", "addr": "深圳市南山区科苑路 8 号", "tel": "0755-8888 0042", "since": "2023-04" },
  "users": [ { "phone": "13884719265", "pwd": "bm123456", "role": "admin", "name": "店主", "on": true } ],
  "staff": [ { "id": "s1", "name": "李小雨", "phone": "139 0000 1111", "role": "店员", "orders": 23, "on": true } ],
  "members": [
    {
      "id": "m1", "no": "1388471926520230401", "name": "陈雨桐", "gender": "女", "age": 28,
      "phone": "13884719265", "bday": "1998-06-23", "note": "对金属过敏 · 学生", "tag": "VIP",
      "type": "member", "points": 1200, "spendCents": 158400, "visits": 6, "lastVisit": "2026-12-15",
      "status": "active",
      "rx": { "od": { "sph": "-1.00", "cyl": "-0.50", "axis": "65", "pd": "32.0", "ph": "", "add": "" },
              "os": { "sph": "-1.25", "cyl": "-0.75", "axis": "70", "pd": "32.5", "ph": "", "add": "" } },
      "prescriptions": [ { "id": "rxo1", "date": "2026-12-15", "usage": "far", "rx": {}, "orderId": "o1" } ],
      "createdAt": "2023-04-01"
    }
  ],
  "products": [ { "id": 1, "cat": "frame", "name": "金属半框 · 枪色", "spec": "52□18-145", "priceCents": 19800, "stock": 12, "on": true } ],
  "gifts": [ { "id": "g1", "name": "镜片清洁液", "points": 200, "emoji": "🧼", "bg": "#fffbeb", "note": "" } ],
  "orders": [
    {
      "id": "o1", "no": "000233", "memberId": "m1", "walkinNo": null, "custName": "陈雨桐",
      "date": "2026-12-18", "usage": "far", "rx": {},
      "items": [ { "cat": "frame", "name": "金属半框 · 枪色", "spec": "52□18-145", "qty": 1, "unitPriceCents": 19800, "amountCents": 19800, "productId": 1 } ],
      "subtotalCents": 19800, "discountRate": 1, "discountCents": 0, "couponCents": 0,
      "payableCents": 19800, "pointsEarned": 198, "status": "settled",
      "createdBy": "admin", "createdAt": "2026-12-18 10:20:00", "settledAt": "2026-12-18 10:20:00",
      "printedAt": null, "voidedAt": null, "agreed": false, "agreedReason": ""
    }
  ],
  "ledger": [
    { "id": "l1", "memberId": "m1", "delta": 198, "reason": "settle", "balanceAfter": 1398, "orderId": "o1", "at": "2026-12-18 10:20:00" },
    { "id": "l2", "memberId": "m1", "delta": -200, "reason": "exchange", "balanceAfter": 1198, "orderId": "o1", "giftId": "g1", "note": "镜片清洁液", "at": "2026-12-18 10:20:00" }
  ],
  "settings": {
    "ticket": "standard", "printerName": "CP-58 热敏 · 58mm",
    "bt": { "on": false, "dev": "", "mac": "" }, "wifi": { "on": false, "dev": "" },
    "appLock": { "on": false, "code": "", "auto": "1 分钟", "bio": true, "fail": 0, "lockedUntil": 0 },
    "exportLog": [], "importLog": []
  },
  "seq": { "orderNo": 232, "memberSeq": 8 }
}
```
