# 博明一眼镜 · 智能门店管家（Boming Glasses）

面向中小眼镜店的「验光 → 配镜 → 结算 → 出票」一单闭环工具。项目由三部分组成：

- **Web 单文件应用**：`index.html`，纯 HTML / CSS / 原生 JavaScript，无前端构建依赖，数据存于浏览器 `localStorage`，支持离线 PWA。
- **Android 客户端**：Java WebView 壳，内置页面载荷与蓝牙 / WiFi ESC/POS 热敏小票打印，无需 AndroidX 等外部依赖。
- **Node.js 后端**：Express 5 + `node:sqlite`，提供认证、会员、商品、订单、积分、统计、导入导出等 REST API 与自动化测试。

> 许可证：**GNU Affero General Public License v3.0（AGPL-3.0）**，详见 [LICENSE](./LICENSE)。

---

## 界面预览

> 截图取自本仓库 Web 版真实界面（375 × 812 移动视口，演示数据）。

<table>
  <tr>
    <td align="center" width="33%"><img src="docs/screenshots/01-login.png" width="230" alt="登录 / 角色"><br><sub><b>登录 / 角色</b> · 管理员与员工分账号</sub></td>
    <td align="center" width="33%"><img src="docs/screenshots/02-start.png" width="230" alt="开单入口"><br><sub><b>开单入口</b> · 新客 / 老客 / 散客三条路</sub></td>
    <td align="center" width="33%"><img src="docs/screenshots/03-customer.png" width="230" alt="顾客信息"><br><sub><b>顾客信息</b> · 姓名命中老会员与「新建同名会员」</sub></td>
  </tr>
  <tr>
    <td align="center" width="33%"><img src="docs/screenshots/04-rx-entry.png" width="230" alt="处方录入"><br><sub><b>处方录入</b> · 新老度数对照与瞳距合计卡片</sub></td>
    <td align="center" width="33%"><img src="docs/screenshots/05-rx-keypad.png" width="230" alt="数字键盘"><br><sub><b>数字键盘</b> · 当前录入格与瞳距卡片始终可见</sub></td>
    <td align="center" width="33%"><img src="docs/screenshots/06-order.png" width="230" alt="处方单"><br><sub><b>处方单</b> · 商品明细与价格结算</sub></td>
  </tr>
  <tr>
    <td align="center" width="33%"><img src="docs/screenshots/07-print.png" width="230" alt="打印预览"><br><sub><b>打印预览</b> · ESC/POS 小票与蓝牙 / WiFi 通道</sub></td>
    <td align="center" width="33%"><img src="docs/screenshots/08-analytics.png" width="230" alt="数据分析"><br><sub><b>数据分析</b> · 四指标与近 7 日营业额趋势</sub></td>
    <td align="center" width="33%"><img src="docs/screenshots/09-members.png" width="230" alt="会员列表"><br><sub><b>会员列表</b> · 多条件筛选与会员档案</sub></td>
  </tr>
</table>

---

## 功能特性

- **会员管理**：手机号 / 姓名 + 生日多路识别；同名消歧与候选择一；支持「新建同名会员」按当前表单直接建档并生成唯一会员 ID；会员档案、标签、停用 / 恢复、消费与积分记录。
- **处方录入**：新 / 老度数对照、逐格校验、数字键盘；新度数下方「瞳距合计」卡片，R + L 自动合计，输入总瞳距自动平分并统一保留 1 位小数；远用 / 近用 / 近用远用切换。
- **商品与积分**：镜架 / 镜片及扩展商品卡片、礼品兑换与积分管理、镜片补货数据导出（内置大模型排版技能提示词，见 `docs/LENS_RESTOCK_SKILL.md`）。
- **结算与订单**：折扣、优惠券、协议价、积分抵扣、草稿、作废、补打；散客消费不建档、按时间生成散客单号；订单查询可按日期 / 关键词检索。
- **小票打印**：58mm / 80mm 多种样式，经典蓝牙 SPP（RFCOMM）与 WiFi / 网口 TCP 9100 两种通道；支持多联、补打、走纸与切纸、断线重连和连接保活、连接诊断；不支持的私有协议口袋机明确报错而不误报成功。
- **数据与导出**：会员 / 订单 / 商品 / 散客消费查询导出（CSV / XLSX），分享至微信、QQ、邮件或文件；导入预览与合并。
- **权限与安全**：管理员 / 员工角色、应用锁、本地加密存储；后端 `scrypt` 密码哈希、自实现 HS256 JWT、refresh token 轮换、登录失败锁定。
- **离线可用**：Service Worker 缓存静态外壳；Android 内置加密页面载荷（AES-256-CBC），无明文 `index.html` 落盘。

---

## 目录结构

```text
.
├── index.html                 # Web 单文件应用（开发源码，可直接在浏览器打开）
├── icon.svg                   # 应用图标（PWA / Web）
├── manifest.webmanifest       # PWA 清单
├── sw.js                      # Service Worker 离线缓存
├── LICENSE                    # AGPL-3.0 协议全文
├── docs/
│   ├── BACKEND_DEVELOPMENT.md # 后端设计与数据模型说明
│   ├── DEPLOYMENT.md          # 部署 / 局域网 / 云服务器 / 升级迁移指南
│   ├── LENS_RESTOCK_SKILL.md  # 镜片补货数据导出的大模型技能说明
│   └── screenshots/           # README 界面截图（9 张）
├── android/
│   ├── build.gradle / settings.gradle / gradle.properties
│   ├── gradlew / gradlew.bat / gradle/wrapper/
│   ├── app/
│   │   ├── build.gradle
│   │   ├── proguard-rules.pro
│   │   └── src/main/
│   │       ├── AndroidManifest.xml
│   │       ├── java/com/boming/glasses/   # WebView 壳与原生桥（打印 / 文件 / HTTP / 分享 / 资源解密）
│   │       ├── assets/                    # app.bin（混淆加密后的页面）、图标、清单、sw.js
│   │       └── res/                       # 图标与主题资源
│   └── tools/
│       ├── build-assets.js    # 页面混淆 + AES 加密 + 生成 AssetCrypto.java 的构建脚本
│       ├── DecryptCheck.java  # 跨语言（Node ↔ Java）加解密校验工具
│       └── package.json
└── server/
    ├── src/                   # Express 路由 / 服务 / SQLite 数据层 / 中间件
    ├── test/                  # node:test 自动化测试
    ├── .env.example           # 环境变量示例
    ├── package.json
    └── README.md              # 后端接口与运维说明
```

---

## 快速开始

### 1. Web 预览

直接双击打开 `index.html` 即可体验（数据保存在当前浏览器 `localStorage`，含演示数据）。

如需完整体验 PWA / Service Worker（`manifest.webmanifest`、`sw.js` 仅在 HTTP(S) 下生效），在项目根目录启动任意静态服务器：

```bash
# 任选其一
python -m http.server 8080
npx serve .
```

浏览器访问 `http://localhost:8080/`。

**演示账号**（仅用于本地演示，正式使用前请修改）：

| 角色 | 手机号 | 密码 |
|---|---|---|
| 管理员 | `13884719265` | `bm123456` |
| 员工 | `13900001111` | `bm123456` |

### 2. 后端服务（可选，独立运行）

要求 **Node.js ≥ 22.5**（使用内置 `node:sqlite`、`node:crypto`、`node:test`）。

```bash
cd server
npm install
npm run db:reset     # 可选：重建 data/app.db 并写入演示数据
npm start            # 默认监听 http://127.0.0.1:3000/api/v1
npm test             # 运行自动化测试
```

常用环境变量（完整说明见 [`server/README.md`](./server/README.md) 与 [`server/.env.example`](./server/.env.example)）：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `3000` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址；局域网 / 真机访问改为 `0.0.0.0` |
| `DB_FILE` | `./data/app.db` | SQLite 文件路径；`:memory:` 为内存库 |
| `JWT_SECRET` | 开发默认值 | **生产环境必须改为随机长字符串** |
| `ACCESS_TTL` / `REFRESH_TTL` | `7200` / `604800` | access / refresh token 有效期（秒） |
| `SEED` | `1` | 空库首次启动是否写入演示数据 |

其他脚本：`npm run db:backup` 备份数据库、`npm run passwd -- <手机号> <新密码>` 重置密码。

### 3. Android 客户端构建

环境要求：**JDK 17**、**Android SDK Platform 34**、Gradle Wrapper 8.7（已随仓库提供）、**Node.js 20+**（用于重新生成页面载荷）。

Android 端不直接读取 `index.html`，而是加载 `android/app/src/main/assets/app.bin`（混淆 + AES-256-CBC 加密后的页面）。仓库中已附带与当前 `index.html` 对应的 `app.bin` 与 `AssetCrypto.java`；**修改 `index.html` 后必须重新生成，否则 APK 内仍是旧页面**：

```bash
cd android/tools
npm install
node build-assets.js
# 产出：
#   ../app/src/main/assets/app.bin      加密页面载荷
#   ../app/src/main/java/com/boming/glasses/AssetCrypto.java  配套解密类
#   根目录 __obf_preview.html           混淆未加密预览（不提交）
```

然后构建 APK：

```bash
cd android
# 如未配置 ANDROID_HOME，可创建 android/local.properties（不要提交）：
#   sdk.dir=/path/to/Android/sdk
./gradlew assembleDebug      # 调试包
./gradlew assembleRelease    # 发布包（需要签名，见下）
```

产物位于 `android/app/build/outputs/apk/`。

**发布签名**：仓库不包含任何签名密钥。未提供 `android/keystore.properties` 时，`assembleRelease` 会回退为 debug 签名并输出警告，仅供本地测试。正式发布请自行生成 keystore 并妥善离线备份：

```bash
keytool -genkeypair -v -keystore android/keystore/boming-release.jks \
  -alias boming-release -keyalg RSA -keysize 2048 -validity 10000
```

创建 `android/keystore.properties`（相对 `android/`，已被 `.gitignore` 忽略）：

```properties
storeFile=../keystore/boming-release.jks
storePassword=你的密码
keyAlias=boming-release
keyPassword=你的密码
```

> 丢失签名密钥将无法为已安装用户提供覆盖升级包，请离线备份。

---

## 小票打印说明

- **连接方式**：
  - 经典蓝牙 SPP / RFCOMM（UUID `00001101-0000-1000-8000-00805F9B34FB`），仅适用于标准 ESC/POS 58mm 热敏小票机；
  - WiFi / 网口打印机：裸 TCP 连接到 `IP:9100`（JetDirect / ESC-POS raw）。
- **样式**：标准小票 58mm、大字号 58mm、宽幅 80mm、宽幅大字 80mm、仅处方 58mm、标签贴。
- **切纸与走纸**：切纸前按样式走纸（58mm 6 行，80mm 8 行，标签 5 行），多联逐联走纸切纸。
- **稳定性**：分块写入并按链路排水等待，避免截断；打印后连接保活复用，断线自动退避重连（详见 `android/app/src/main/java/com/boming/glasses/NativePrint.java`）。
- **私有协议机型**：喵喵机 / 咕咕机等非 ESC/POS 口袋机会返回明确的不支持错误，不会把订单误标为已打印。
- 打印机 IP、蓝牙 MAC 与打印参数可在 App「设置 / 打印设置」中配置并保存于本地。

---

## 开源版说明与安全注意事项

1. **本仓库不含任何生产密钥或真实用户数据**：`keystore`、`keystore.properties`、`local.properties`、服务端 `.env` 与 `server/data/*.db` 均已从版本控制与分发包中排除。
2. **演示数据**：`index.html` 与服务端 `seed` 中的会员、订单、商品与登录账号均为演示用途，请在正式部署前替换 / 清空，并修改默认密码与 `JWT_SECRET`。
3. **处方与健康信息**：本系统会处理视力处方等敏感个人信息，请遵守所在地区关于个人信息保护、数据安全与医疗健康数据管理的法律法规，做好访问控制、备份加密与设备管理。
4. **页面载荷加密**：Android 端的 `AssetCrypto` / `app.bin` 主要用于避免明文页面与静态逆向提取，密钥随构建脚本公开，**不构成密码学意义上的访问控制**，请勿将其作为唯一安全边界。
5. **开源协议**：依据 AGPL-3.0，分发修改版本或二进制时须同时提供对应源码并保留协议声明；**通过修改后的程序向网络用户提供交互式服务时，也必须向这些用户提供对应源码的获取方式**（第 13 条）。本软件按「现状」提供，不附带任何明示或暗示担保。

---

## 文档索引

- [后端开发文档](./docs/BACKEND_DEVELOPMENT.md)：数据模型、接口清单、业务规则与设计取舍
- [部署文档](./docs/DEPLOYMENT.md)：局域网 / 云服务器部署、Nginx / Caddy 反代、备份、迁移与排障
- [镜片补货技能说明](./docs/LENS_RESTOCK_SKILL.md)：镜片补货数据导出的大模型提示词与输出规范
- [服务端 README](./server/README.md)：接口一览、环境变量、测试与运维脚本

---

## 贡献

欢迎通过 Issue 反馈问题、提交 Pull Request 改进功能：

1. Fork 本仓库并基于 `main` 创建分支；
2. 修改 `index.html` 后请同步运行 `android/tools/build-assets.js` 更新 Android 资源（若涉及 Android 端）；
3. 后端改动请运行 `cd server && npm test` 确认测试通过；
4. 提交 PR 时说明变更内容、影响范围与验证方式。

向本仓库提交贡献即表示您同意以 **AGPL-3.0** 协议授权该贡献。

---

## 许可证

本项目基于 [GNU Affero General Public License v3.0](./LICENSE) 开源。

```text
Copyright (C) 2026 Boming Glasses contributors

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.
```
