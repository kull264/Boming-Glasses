# 部署方案与流程：后端 + 登录 + 局域网 / 云端

本文是 `server/` 的落地部署手册。目标形态：**一台主机跑后端（店内电脑或云服务器） + 手机/平板/电脑通过浏览器或 APK 访问 + 账号登录与角色权限 + 定时备份**。

> 先看第 0 节的「现状与缺口」——服务端今天就能部署并用 curl 验证，但 APP 界面目前仍读写本机 localStorage，要让它真正连服务器，需要完成第 6 节的前端接入改造（一轮开发）。

---

## 0. 现状与缺口（部署前必读）

### 0.1 目标拓扑

```
┌──────────────────────────────┐
│  手机 / 平板 APK（前台开单）  │──Wi-Fi──┐
│  店内电脑浏览器（收银 / 看板）│─────────┤
│  老板家里浏览器（看数据）     │──4G─────┤
└──────────────────────────────┘         │
                                         ▼
                        ┌────────────────────────────────┐
                        │  Caddy / Nginx（HTTPS，云上必选）│
                        │       ↓ 反向代理 127.0.0.1:3000 │
                        │  Node 22 + Express 5（server/） │
                        │       ↓                        │
                        │  SQLite  data/app.db（单文件）  │
                        └────────────────────────────────┘
     打印：APK 仍走本机 蓝牙 / WiFi 9100 热敏机，不经过服务器
```

### 0.2 已完成 vs 待补齐

| 项目 | 状态 | 说明 |
|---|---|---|
| 后端服务 `server` | ✅ 已实现 | 17 张表、全部业务 API、66 个自动化测试通过 |
| 登录与权限 | ✅ 已实现 | 手机号 + 密码 + 角色（admin / staff），accessToken 2 小时、refreshToken 7 天，连续 5 次失败锁 10 分钟，店员仅本人当日看板 |
| 应用锁 | ✅ 已实现 | 4~6 位数字，验证后 10 分钟有效，5 次失败锁 10 分钟 |
| 数据迁移接口 | ✅ 已实现 | `POST /api/v1/migrate/snapshot` 整库替换，返回对账报告 |
| 密码重置 / 在线备份 | ✅ 已补脚本 | `npm run passwd -- 手机号 新密码`、`npm run db:backup` |
| 监听地址 | ⚠️ 默认仅本机 | 默认 `HOST=127.0.0.1`，局域网访问需改 `0.0.0.0`（云上经 Nginx 反代则保持 `127.0.0.1`） |
| `.env` 自动加载 | ⚠️ 需显式开启 | 代码只读 `process.env`，未装 dotenv：启动时加 `--env-file=.env`，或用 systemd `EnvironmentFile` / 系统环境变量 |
| 前端页面 | ❌ 尚未接入 API | `index.html` 全部数据走 localStorage，只有大模型一处 `fetch`。**部署完服务端后，APP 现有按钮仍不会读写服务器** |
| 前端整库快照导出 | ❌ 暂缺 | 没有「导出 JSON 快照 / 上传到服务器」入口，手机 APK 里的数据搬家需随前端接入一起加 |
| APK 明文流量 | ⚠️ 默认禁止 | `AndroidManifest.xml` 的 `usesCleartextTraffic="false"`，局域网 `http://` 会被系统拦截；云上 HTTPS 不受影响 |
| 静态页面托管 | ❌ 未包含 | 后端不托管 `index.html`，需要 Nginx/Caddy 托管或由 APK 内置 |
| CORS | ⚠️ 当前全放开 | 回显任意 Origin；公网部署建议在反向代理层收敛（见 3.6） |

**一句话**：分两件事推进——① 服务端部署（按本文第 1/2/3/4 节，今天能做完，可用 curl/Postman 全量验证）；② 前端接入改造（第 6 节），做完后 APP 才真正多设备共享数据。

### 0.3 三种部署形态怎么选

| 形态 | 适用 | 成本 | 优点 | 注意 |
|---|---|---|---|---|
| **A. 局域网**（店内主机） | 单店，前台平板 + 电脑看板 | 0 元（用现有收银电脑/迷你主机） | 数据不出店、断外网仍可用、零延迟 | 主机需常开；只能店内访问；主机坏了靠备份恢复 |
| **B. 云服务器** | 老板在家看数据、多店、店员手机流量访问 | 约 ¥60~110/月 + 域名 | 随处可用、HTTPS、主机免维护 | 需备案（国内节点）；有公网攻击面；数据出境需评估 |
| **C. 私有组网**（Tailscale / ZeroTier + 店内主机） | 想远程看但不想备案买云 | 0 元（免费额度够用） | 不暴露公网、免备案、全设备加密互通 | 每台访问设备要装客户端；依赖组网服务可用性 |

**推荐节奏**：先用 **A** 跑通（同一套代码、零成本），业务确认后再切 **B** 或 **C**——切换只改监听地址 + 反向代理 + APK 里的服务器地址，后端代码不用动。

---

## 1. 通用准备（A/B 都要做）

### 1.1 主机要求

- 任意一台常开设备：Windows 10/11 收银电脑、迷你主机、NAS（支持 Docker/Node 即可）、树莓派，或云服务器（2 核 2G 起，Ubuntu 22.04/24.04）。
- **时区设为北京时间**：后端日期字符串按本机时区生成（`Asia/Shanghai`），云服务器务必 `sudo timedatectl set-timezone Asia/Shanghai`；Windows 确认系统时区为 UTC+8。
- 磁盘留 ≥ 2 GB（SQLite 文件很小，主要是备份累积）。

### 1.2 安装 Node.js ≥ 22.5

```bash
node -v    # 需 v22.5.0 及以上（内置 node:sqlite）
npm -v
```

Windows 从 nodejs.org 装 LTS（当前 22.x）；Ubuntu 用 NodeSource 或 nvm 装 22。

### 1.3 上传代码

只上传 `server/` 目录，**不要**带 `node_modules/`、`data/`、`.env`：

```bash
# 示例：从开发机同步到 Linux 主机
rsync -avz --exclude node_modules --exclude data --exclude .env --exclude '.git' server/ boming@192.168.1.10:/opt/boming/server/
```

然后在主机上安装依赖（只装运行依赖）：

```bash
cd /opt/boming/server
npm ci --omit=dev    # 或 npm install --omit=dev
```

### 1.4 生成密钥并写 `.env`

```bash
# 生成 48 字节随机 JWT 密钥
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

`.env` 内容（参考 `.env.example`）：

```ini
PORT=3000
HOST=0.0.0.0                 # 局域网用 0.0.0.0；云上走反代改成 127.0.0.1
DB_FILE=/opt/boming/server/data/app.db
JWT_SECRET=把上面生成的随机串粘贴到这里
ACCESS_TTL=7200              # accessToken 2 小时
REFRESH_TTL=604800           # refreshToken 7 天
SEED=1                       # 空库首次启动写入演示账号与演示数据
```

- 代码只读 `process.env`，所以要么启动时加 `--env-file=.env`（Node 22 内置），要么用 systemd `EnvironmentFile`，见 2.3 / 2.4 / 3.4。
- `.env` 权限设 `chmod 600 .env`，不要提交到仓库。

### 1.5 首次启动标准顺序（重要）

1. **保持 `SEED=1`** 首次启动：空库自动建表并写入演示账号、1 家门店、7 会员 / 7 商品 / 3 礼品 / 20 订单。
   > 注意：`SEED=0` 且空库时**不会创建任何账号**（`openDb` 只在空库且 seed 时写入种子），所以首次部署不要先关它。库已存在后再改 `SEED=0` 没有影响。
2. **立刻改管理员密码**（演示密码 `bm123456` 是公开的）：
   ```bash
   cd /opt/boming/server
   npm run passwd -- 13884719265 '你的新密码'
   ```
   脚本会写入新的 scrypt 哈希、清零失败计数并吊销该账号全部登录会话。
3. **把真实数据迁进来**（第 5 节），演示会员/订单会被整库替换。
4. 在管理里维护门店信息、商品、礼品、员工、应用锁。
5. 配置每日备份（2.8 / 3.7），并做一次恢复演练。

### 1.6 演示账号（仅用于初始化）

| 角色 | 手机号 | 密码 | 姓名 |
|---|---|---|---|
| 管理员（店主） | `13884719265` | `bm123456` | 店主 |
| 店员 | `13900001111` | `bm123456` | 李小雨 |

---

## 2. 方案 A：局域网部署（店内，推荐先跑通）

### 2.1 给主机固定内网 IP

在路由器后台 → DHCP 静态分配，把主机 MAC 绑定到固定地址（示例 `192.168.1.10`）。不要用主机自动获取的 IP，否则重启后地址变化，所有设备都要改配置。

### 2.2 放行防火墙端口 3000

**Windows（管理员 PowerShell 或 CMD）**：

```powershell
netsh advfirewall firewall add rule name="Boming Glass API 3000" dir=in action=allow protocol=TCP localport=3000
```

**Linux（ufw）**，只放行本网段：

```bash
sudo ufw allow from 192.168.1.0/24 to any port 3000 proto tcp
sudo ufw enable
```

### 2.3 启动服务

**Windows（推荐用 `.env` 方式）**：

```powershell
cd server
copy .env.example .env      # 按 1.4 改 HOST=0.0.0.0、JWT_SECRET、SEED=1
node --disable-warning=ExperimentalWarning --env-file=.env src/server.js
```

看到 `[boming-server] listening on http://0.0.0.0:3000/api/v1` 即成功。

**Linux**：

```bash
cd /opt/boming/server
node --disable-warning=ExperimentalWarning --env-file=.env src/server.js
```

### 2.4 设为开机自启（长期运行）

**Windows**：用 NSSM 注册为服务（或任务计划程序 → 开机启动，程序 `node.exe`，参数 `--disable-warning=ExperimentalWarning --env-file=.env src/server.js`，起始于 `server`）。

```powershell
# 例：NSSM
nssm install BomingAPI "C:\Program Files\nodejs\node.exe" "--disable-warning=ExperimentalWarning --env-file=.env src/server.js"
nssm set BomingAPI AppDirectory "server"
nssm set BomingAPI Start SERVICE_AUTO_START
nssm start BomingAPI
```

**Linux（systemd）**：`sudo nano /etc/systemd/system/boming-api.service`

```ini
[Unit]
Description=Boming Glasses API
After=network-online.target
Wants=network-online.target

[Service]
User=boming
WorkingDirectory=/opt/boming/server
EnvironmentFile=/opt/boming/server/.env
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning src/server.js
Restart=always
RestartSec=3
# 基本加固：只允许写 data 目录
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/opt/boming/server/data

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now boming-api
sudo systemctl status boming-api
journalctl -u boming-api -f      # 看日志
```

### 2.5 局域网验证（在另一台设备的浏览器/终端执行）

```bash
# 1) 健康检查
curl -s http://192.168.1.10:3000/api/v1/health
# {"code":0,"message":"ok","data":{"ok":true,"time":"..."}}

# 2) 登录（用改过后的密码）
curl -s -X POST http://192.168.1.10:3000/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"phone":"13884719265","password":"你的新密码","role":"admin"}'
# 返回 data.accessToken / data.refreshToken / data.user / data.store / data.appLock

# 3) 带 token 访问业务接口
curl -s http://192.168.1.10:3000/api/v1/analytics/overview \
  -H "Authorization: Bearer <accessToken>"
```

Windows 上也可直接用 PowerShell 的 `Invoke-RestMethod` 或在手机浏览器打开 `http://192.168.1.10:3000/api/v1/health` 看到 JSON。

### 2.6 浏览器也能直接用页面（可选）

如果想让店内电脑用浏览器打开界面（而不是 APK），把 `index.html` 放到主机上，用 Caddy/Nginx 做静态托管即可（云端同款配置，见 3.5；只是不配 HTTPS 时需要 `http://192.168.1.10:8080`）。同样注意：**页面里的数据交互要等第 6 节接入完成后才会走后端**。

### 2.7 账户与权限配置

- **改密码**：`npm run passwd -- <手机号> <新密码>`（店内主机上执行）。
- **邀请店员**：管理员在 APP/接口 `POST /api/v1/staff/invite` 新增员工，返回一次性 `initialPassword`，店员首次登录后建议让管理员重置为其自设密码。
- **员工离职**：停用该员工（`PATCH /api/v1/staff/:id/toggle`），会同步停用登录账号并吊销其所有会话，立刻踢下线。
- **应用锁**：在设置里开启（4~6 位数字），验证一次 10 分钟有效；管理员敏感操作（作废、改价、导出、改设置等）需要 `X-App-Lock-Token`。

### 2.8 局域网备份

在主机上执行（可写入任务计划 / cron）：

```bash
cd /opt/boming/server
npm run --silent db:backup                    # 默认写 data/backups/app-YYYYMMDD-HHmmss.db
npm run --silent db:backup -- --dir D:\boming-backups
```

脚本用 SQLite 的 `VACUUM INTO` 在线生成一致性快照，**不需要停服**，WAL 模式下也安全；每次生成带时间戳的新文件，不覆盖旧备份。

- Windows 任务计划：每天 23:15 执行 `node --disable-warning=ExperimentalWarning src/db/backup.js --dir D:\boming-backups`（起始目录 `server`）。
- 建议同时把备份目录拷一份到 U 盘或网盘，保留最近 30 份。

### 2.9 局域网常见问题

| 现象 | 排查 |
|---|---|
| 另一台设备访问超时 | 主机防火墙未放行 3000（2.2）；`HOST` 仍是 `127.0.0.1`；路由器开了 AP 隔离 |
| 能访问但 APK 提示网络错误 | APK 的 `usesCleartextTraffic="false"` 拦了 `http://`，见第 6 节的 APK 网络配置；或地址写错（结尾应为 `/api/v1`） |
| 登录报 423 | 连续 5 次输错已锁定 10 分钟；用 `npm run passwd` 重置后立即解锁 |
| 重启电脑后连不上 | 内网 IP 变了，回 2.1 做 DHCP 静态绑定 |
| 时间差 8 小时 / 日期不对 | 主机时区不是 UTC+8，改系统时区后重启服务 |

---

## 3. 方案 B：云服务器部署（公网访问）

### 3.1 选型与前置

- 云服务器：阿里云 / 腾讯云轻量应用服务器，2 核 2G、Ubuntu 24.04、系统盘 ≥ 40G，约 ¥60~110/月。
- 域名：如 `api.boming.example.com`，解析 A 记录到服务器公网 IP。
- **ICP 备案**：国内节点绑定域名需要备案（免费，约 1~3 周）；未备案期间可先用 IP 自测，或用中国香港/海外节点（免备案，但会员手机号、处方属个人信息，存境外服务器需自行评估数据出境要求，单店建议国内备案）。
- 预算：服务器 ~¥80/月 + 域名 ~¥50/年 + 证书 ¥0（Let's Encrypt 自动签发）。

### 3.2 系统初始化

```bash
# 本机生成密钥并上传公钥
ssh-copy-id deploy@<服务器IP>

# 登录后：新建运行用户、关密码登录、开防火墙、装时区/自动安全更新
sudo adduser --system --group --home /opt/boming --shell /usr/sbin/nologin boming
sudo mkdir -p /opt/boming && sudo chown -R boming:boming /opt/boming
sudo timedatectl set-timezone Asia/Shanghai
sudo ufw default deny incoming && sudo ufw default allow outgoing
sudo ufw allow 22/tcp && sudo ufw allow 80/tcp && sudo ufw allow 443/tcp
sudo ufw enable
sudo apt update && sudo apt install -y curl ca-certificates rsync
# SSH 加固：/etc/ssh/sshd_config 中 PasswordAuthentication no、PermitRootLogin no
```

云厂商控制台的「安全组」同样只放行 22 / 80 / 443，**不要**放行 3000。

### 3.3 安装 Node 与部署代码

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node -v    # ≥ v22.5
```

把 `server/` 同步到 `/opt/boming/server/`（同 1.3），`npm ci --omit=dev`，然后**把属主交给运行用户**（否则 SQLite 写 `data/` 会报只读）：

```bash
sudo chown -R boming:boming /opt/boming/server
sudo chmod 600 /opt/boming/server/.env
```

`.env` 中 `HOST=127.0.0.1`（只让本机反代访问）、`DB_FILE=/opt/boming/server/data/app.db`、`SEED=1`、随机 `JWT_SECRET`。

### 3.4 systemd 服务

同 2.4 的 unit 文件，路径改为 `/opt/boming/server`，`environment 文件` 放在 `/opt/boming/server/.env`，然后 `enable --now`。

### 3.5 反向代理 + HTTPS

**推荐 Caddy（自动申请/续期证书，配置最短）**：

```bash
sudo apt install -y caddy
```

`/etc/caddy/Caddyfile`：

```
api.boming.example.com {
    encode gzip
    header {
        Strict-Transport-Security "max-age=31536000"
        X-Content-Type-Options "nosniff"
        X-Frame-Options "DENY"
        -Server
    }
    # 接口 -> Node（仅本机）
    handle /api/* {
        reverse_proxy 127.0.0.1:3000
    }
    # 同一域名下托管前端页面（可选，浏览器直接打开 app 用）
    handle {
        root * /opt/boming/www
        try_files {path} /index.html
        file_server
    }
}
```

```bash
sudo mkdir -p /opt/boming/www && sudo cp index.html /opt/boming/www/
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
curl -s https://api.boming.example.com/api/v1/health
```

> 用同一个域名同时托管页面和 `/api`，浏览器场景下就是同源请求，CORS 问题自然消失。

**备选 Nginx + certbot**：

```nginx
server {
    listen 443 ssl http2;
    server_name api.boming.example.com;
    ssl_certificate     /etc/letsencrypt/live/api.boming.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/api.boming.example.com/privkey.pem;

    client_max_body_size 32m;          # 导入文件上限 12MB、JSON 上限 30MB

    location /api/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
    }
    location / {
        root /opt/boming/www;
        try_files $uri /index.html;
    }
}
```

```bash
sudo apt install -y nginx certbot python3-certbot-nginx
sudo certbot --nginx -d api.boming.example.com
```

### 3.6 安全组 / 防火墙 / CORS 收敛

- 云安全组 + ufw 只开 22/80/443；Node 只监听 `127.0.0.1:3000`，公网扫描不到。
- 后端 CORS 目前回显任意 `Origin`。APK 内页面 origin 是 `https://appassets.androidplatform.net`；若只在 APK + 自有域名下使用，可以收敛来源，两种做法：
  - **Nginx 层**（按来源白名单，保留无 Origin 的 curl/探活；Caddy 的 Go 正则不支持负向断言，用 Nginx 更省事）：
    ```nginx
    map $http_origin $cors_ok {
        default 0;
        "" 1;
        "~^https://appassets\.androidplatform\.net$" 1;
        "~^https://api\.boming\.example\.com$" 1;
    }
    # 在 server { } 内的 location /api/ 中加一行：
    if ($cors_ok = 0) { return 403; }
    ```
  - **后端层（推荐）**：给 `app.js` 的 CORS 中间件加 `CORS_ORIGINS` 环境变量白名单（逗号分隔，空表示保持现状），约 5 行改动，改完跑一遍 `npm test`。
- 关闭未使用的演示功能：迁移真实数据后演示会员/订单自动消失；演示店员账号在员工管理里停用。

### 3.7 备份与异地容灾

cron（`sudo crontab -e -u boming`）：

```cron
# 每天 23:15 在线备份
15 23 * * * cd /opt/boming/server && /usr/bin/npm run --silent db:backup -- --dir /opt/boming/backups >> /opt/boming/backup.log 2>&1
# 只保留最近 30 天的本地备份
25 23 * * * find /opt/boming/backups -maxdepth 1 -type f -name 'app-*.db' -mtime +30 -delete
```

异地一份（任选其一）：

```bash
# 对象存储（rclone 配置好 remote 后）
5 0 * * * rclone copy /opt/boming/backups remote:boming-backups --include 'app-*.db'
# 或每天 rsync 回店内主机
```

**恢复演练**（每季度做一次）：

```bash
sudo systemctl stop boming-api
cp /opt/boming/backups/app-20261222-231501.db /opt/boming/server/data/app.db
rm -f /opt/boming/server/data/app.db-wal /opt/boming/server/data/app.db-shm
sudo chown boming:boming /opt/boming/server/data/app.db*
sudo systemctl start boming-api
curl -s http://127.0.0.1:3000/api/v1/health
```

> 恢复时务必同时清掉 `-wal` / `-shm` 旧文件，否则 SQLite 会把旧日志回放到新库上。

### 3.8 监控与日志

- 探活：外部定时（UptimeRobot / 云监控）请求 `https://api.boming.example.com/api/v1/health`，返回 `code:0` 即可。
- 日志：`journalctl -u boming-api -n 200 --no-pager`；Caddy 日志 `journalctl -u caddy`。
- 磁盘：备份 30 份大约几十 MB，仍建议 `df -h` 月检；证书 Caddy 自动续期，无需人工。

### 3.9 升级与回滚流程

```bash
# 1) 备份
cd /opt/boming/server && npm run --silent db:backup -- --dir /opt/boming/backups

# 2) 保留上一版代码
sudo cp -a /opt/boming/server /opt/boming/server.prev

# 3) 上传新代码（不同步 data/、.env、node_modules/）
rsync -avz --delete --exclude node_modules --exclude data --exclude .env <开发机>/server/ /opt/boming/server/

# 4) 装依赖并重启
cd /opt/boming/server && npm ci --omit=dev
sudo systemctl restart boming-api

# 5) 冒烟
curl -s https://api.boming.example.com/api/v1/health
# 再登录一次、看一次 overview
```

冒烟失败时回滚：`sudo systemctl stop boming-api` → 用 `server.prev` 覆盖代码（或 `git`/发布包回退）→ 如需连同数据回退，再用 3.7 的备份库恢复 → `start` → 验证。数据库变更脚本需向下兼容，破坏性改表先备份。

---

## 4. 方案 C：不买云服务器，用私有组网远程访问（折中）

1. 店内主机按方案 A 部署（`HOST=0.0.0.0`，局域网 IP `192.168.1.10`）。
2. 在主机和需要远程访问的设备（老板手机/家里电脑）装 Tailscale 或 ZeroTier，登录同一账号组网。
3. 主机获得一个虚拟 IP（如 `100.x.x.x`），远程设备访问 `http://100.x.x.x:3000/api/v1`。
4. 优点：不暴露公网、免备案、链路端到端加密；注意：`http` 明文到 APK 仍需 6.5 的明文放行（或给 Tailscale 配 HTTPS 证书），每台访问设备都要装组网客户端，主机断了组网就不可达。

---

## 5. 把 APP 现有数据迁到后端

迁移接口：`POST /api/v1/migrate/snapshot`（管理员 token；会**清空后端业务表**并用快照重写，保留 `users` 与门店账号，演示会员/订单/商品/礼品/流水会被替换）。

### 5.1 两种取快照的方式

- **方式一（随前端接入一起做，推荐）**：在第 6 节改造中加一个「上传本机数据到服务器」按钮：读取本机 `localStorage['boming_glasses_db_v1']` → 调 `/migrate/snapshot` → 展示对账报告。手机 APK 里的数据只能用这种方式取出（APK 页面 origin 是 `https://appassets.androidplatform.net`，和电脑上的 `file://` 不互通）。
- **方式二（临时手工，适用于数据在电脑浏览器里）**：
  1. 在装有数据的浏览器打开 `index.html` → F12 控制台执行：
     ```js
     copy(localStorage.getItem('boming_glasses_db_v1'))
     ```
     粘贴保存为 `snapshot.json`。
  2. 用管理员账号登录后端拿 token，然后：
     ```bash
     TOKEN='<accessToken>'
     curl -s -X POST http://127.0.0.1:3000/api/v1/migrate/snapshot \
       -H "Authorization: Bearer $TOKEN" \
       -H 'Content-Type: application/json' \
       --data-binary @snapshot.json
     ```

### 5.2 迁移前后检查清单

1. 迁移前先在前端「设置 → 数据管理 → 导出」导一份完整 Excel 存档；后端先 `npm run db:backup`。
2. 迁移返回报告核对：`pointsConsistent` 应为 `true`，`membersPointsSum` 应等于 `ledgerNetSum`，`orderPayableSum` 应与原系统订单合计一致。
3. 抽 2~3 个会员在 `GET /api/v1/members/:id` 核对积分、处方、累计消费。
4. 迁移后记得让各设备**清空旧本地缓存**或切换到新数据源，避免旧 localStorage 继续被写入（第 6 节接入后自动以服务器为准）。
5. 快照里 `version` 会自增 1；后续用 `PUT /api/v1/sync/snapshot` 做整库同步时需要带对 `version`，冲突会返回 `409 / 40911`。

---

## 6. 前端 / APK 接入改造清单（上线前最后一步，尚未完成）

> 不做这一步，部署好的后端只有接口层可用（curl / Postman），APP 仍是单机版。这是本轮部署里唯一的开发工作，建议拆两小步：

**第一步：最小可用闭环（登录 + 读写走服务器）**

1. **登录页 / 服务器设置**：新增「服务器地址」（如 `http://192.168.1.10:3000/api/v1` 或 `https://api.boming.example.com/api/v1`）与登录表单（手机号 + 密码 + 角色）；`POST /auth/login` 保存 `accessToken / refreshToken / user`；401 时用 `/auth/refresh` 自动续期，失败回登录页；退出调 `/auth/logout`。
2. **数据来源切换**：启动时若已配置服务器，从后端拉取门店数据（会员、商品、礼品、订单、设置；或整库 `/sync/snapshot`）写入本机缓存；之后的关键写操作调对应 API：结算 `POST /orders`、会员新增/修改、处方、积分兑换/撤回、商品/礼品/员工/设置。
3. **离线兜底**：断网时继续写本机队列（每条带 `clientOpId`），联网后按顺序补传；后端已支持 `Idempotency-Key` 幂等与 30 秒同内容防重，重放会返回 `duplicate:true`，不会重复扣分/重复结算。
4. **角色差异**：店员登录后按后端返回裁剪菜单；看板店员自动只看到本人当日数据（后端已裁剪）。
5. **迁移入口**：「上传本机数据到服务器」按钮（第 5 节方式一）。

**第二步：多设备体验完善**

- 设置/草稿并发冲突：`PATCH /settings` 带 `version`，遇 `40911` 提示刷新；草稿用 `PUT` 覆盖最新。
- 本机打印保持不动：`NativePrint` 蓝牙/WiFi 9100 照旧，打印成功后调 `POST /orders/:id/printed` 把状态同步回服务器。
- 断线重连与错误提示统一走一个 `api()` 封装（类似现在的 `goodsHttpPost`）。

**APK 网络配置（6.5）：**

- **云上 HTTPS**：APK 无需改网络配置，直接填 `https://` 地址即可（现有 `usesCleartextTraffic="false"` 不影响 HTTPS；大模型仍走已有的 `NativeHttp` 桥）。
- **局域网 HTTP**：Android 9+ 默认拦明文，需要放行。两种改法（要重新打包 APK）：
  - 简单：`AndroidManifest.xml` 中 `android:usesCleartextTraffic="true"`（仅局域网专用 APK 建议这样，公网一律用 HTTPS）。
  - 收敛：新增 `res/xml/network_security_config.xml`，只对店内服务器域名（如 `boming.lan`）放行明文，并在 manifest 引用：
    ```xml
    <network-security-config>
      <domain-config cleartextTrafficPermitted="true">
        <domain includeSubdomains="true">boming.lan</domain>
      </domain-config>
    </network-security-config>
    ```
- 注意 Android 9+ 的明文策略对 `NativeHttp` 里的 `HttpURLConnection` 同样生效，所以局域网 http 场景必须在 manifest 层放行一次。

---

## 7. 运维速查

| 任务 | 命令 / 位置 |
|---|---|
| 启动（前台排障） | `node --disable-warning=ExperimentalWarning --env-file=.env src/server.js` |
| 服务状态 | `sudo systemctl status boming-api` / `nssm status BomingAPI` |
| 看日志 | `journalctl -u boming-api -f` |
| 改密码 | `npm run passwd -- <手机号> <新密码>` |
| 在线备份 | `npm run db:backup`（可加 `-- --dir 路径`） |
| 重建演示库 | `npm run db:reset`（**清空现有库**，仅用于测试环境） |
| 跑测试（开发机） | `npm test`（66 个用例） |
| 健康检查 | `GET /api/v1/health` |
| 常见错误码 | `40101` 登录过期、`40102` 账号或密码不对、`40103` 已锁定、`40105` 账号停用、`40911` 版本冲突、`40903` 30 秒重复提交、`413` 上传超限 |

---

## 8. 推荐落地节奏

| 阶段 | 内容 | 产出 |
|---|---|---|
| 第 1 步（现在） | 方案 A 部署到店内主机：装 Node → `.env` → 启动 → 改密码 → 备份任务 → curl 冒烟 | 一个可用的后端 + 账号体系 |
| 第 2 步（一轮开发） | 前端接入第一步：服务器地址 + 登录 + 数据读写走 API + 迁移入口 | APP 真正连上服务器，多设备共享同一份数据 |
| 第 3 步 | 重新打包 APK（局域网明文放行 / 云端直接 HTTPS），全店试用一周 | 前台平板、老板电脑同时在线 |
| 第 4 步（可选） | 按需切方案 B 或 C：HTTPS 域名、异地备份、外部探活 | 随时随地安全访问 |

需要我直接开始第 2 步（前端接入 + 迁移入口 + 重新打包 APK），或把 Caddy/Nginx 配置和 systemd 单元做成 `deploy/` 里的成品文件，告诉我即可。

---

## 9. 免费给 500 人用：最省钱的部署与预算（2026-12 价格参考）

> 适用前提：做成类似「微信」那样人人可免费用的公开服务，由你承担服务器成本，用户不付费。以下按 **单机 + SQLite** 方案测算，价格来自 2026-12 云厂商活动页，实际以购买页为准。

### 9.1 先定义「500 人」——两种情形，负载差一个量级

| 情形 | 含义 | 门店数 | 日订单量 | 数据库年增量 | 单台 2核4G 结论 |
|---|---|---|---|---|---|
| **人**（店员/终端） | 500 个使用者，约 2~3 人/店 | 约 150~200 家 | 3,000~4,000 单/天 | 约 1.5~2 GB | 很轻松，2核2G 也够 |
| **店**（每店 2~3 台设备） | 500 家店，约 1,200~1,500 台设备 | 500 家 | 约 10,000 单/天（按 20 单/店/天） | 约 5~7 GB | 够用，建议 2核4G |

算一笔账（500 家店的上限情形）：

- 结算峰值：日均 1 万单、营业 10 小时 → 平均 0.28 单/秒，按峰值 6~8 倍约 **2~3 单/秒**；每单事务 5~10 条写，SQLite WAL 单机每秒可做数百次写，CPU 占用不到 10%。
- API 请求：约 10 万次/天 → 平均 1.2 次/秒、峰值 15~20 次/秒；Node 单进程 + SQLite 余量很大。
- 内存：Node 约 120 MB + Caddy 约 50 MB + Litestream/备份 约 100 MB + 系统 400 MB → **2 GB 能跑，4 GB 更稳**。
- 流量：接口 JSON 很小，页面/APK 都在用户本地；500 店每月外网流量约 20~50 GB，轻量 500 GB/月或 200M 峰值不限流量套餐都富余。
- 磁盘：500 店 3 年约 15~20 GB；**40 GB 系统盘可撑 2~3 年**，之后做订单归档或升盘/迁库（见 9.4）。

**结论：500 人（无论按人还是按店）都只需要 1 台云服务器，不需要数据库集群、负载均衡、Redis、K8s。**

### 9.2 推荐配置与费用（尽量选「续费同价 / 长期价」）

| 项目 | 推荐选择 | 首年 | 次年/续费 | 说明 |
|---|---|---|---|---|
| 云服务器 | 腾讯云轻量 **2核4G 5M 500GB/月 60G SSD** | 约 **¥188/年**（活动价，部分档可升配） | 按原价约 ¥700+/年；有续费同价档优先选 | 500 家店的主力配置 |
| 省钱备选（长期） | 阿里云 **ECS 经济型 e 2核2G 3M** | **¥99/年，续费同价**（活动延至 2029） | ¥99/年 | 约 150~200 家店或 500 个店员足够；500 家店建议上 2核4G（约 ¥199/年 u1 同价档） |
| 极简验证 | 腾讯轻量 2核2G 3M / 阿里轻量 2核2G（活动价） | ¥38~68/年 | 恢复原价（约 ¥360~460/年） | 只适合先上线验证，首年便宜、次年记得换同价档 |
| 域名 | `.com` 或 `.cn` | ¥30~60 | ¥70~90/年 | 备案免费（约 1~3 周） |
| HTTPS | Caddy + Let's Encrypt | ¥0 | ¥0 | 自动续期 |
| 备份 | 对象存储 COS/OSS 低频 + Litestream 或每周全量 | ¥10~30/年 | 同 | 库 < 10 GB 时每月几元 |
| 短信（可选） | 仅注册验证码，约 500 条 | ¥20 一次性 | — | 改用邀请码则 ¥0 |
| 监控 | UptimeRobot 免费版 + 企业微信群机器人 | ¥0 | ¥0 | 探活 + 磁盘/备份告警 |
| **合计** | | **约 ¥130~330/年** | **约 ¥180~900/年** | 均摊 **¥15~75/月** |

单位成本：500 人时 **每人每月约 ¥0.03~0.13**；即使 500 家店也只占营收极小的零头，个人/小店完全养得起。

**不同规模的升级阶梯：**

| 规模 | 配置 | 年成本（活动价参考） |
|---|---|---|
| ≤ 500 家店 | 1 台 2核4G（本文方案） | ¥99~199 首年 |
| 500~2,000 家店 | 升 4核8G 或「2 核4G 应用 + 2 核4G 数据库」两台；或同机切 PostgreSQL | ¥450~1,200/年 |
| 2,000~5,000 家店 | 2~3 台 4核8G + PostgreSQL（可先同机，后拆 RDS） | ¥1,500~4,000/年 |
| > 5,000 家店 | 再评估分库、读写分离、按城市就近部署 | 按实际 |

### 9.3 免费不等于不设防：上线前必须补的 6 件事

现在后端是「单店自用」形态，要接 500 个陌生用户，按优先级补：

**P0（上线前）**

1. **自助注册 / 开店**：当前只有种子里的 1 家店，没有注册接口。新增 `POST /api/v1/auth/register`（邀请码 + 手机号 + 密码 + 店名）→ 建 `stores` 一行 + 管理员 `users` + 默认商品/礼品模板；注册按 IP/邀请码限频，防止脚本刷店。
2. **租户隔离回归测试**：所有查询都必须带 `store_id`（现在路由已从 token 取 `req.user.storeId`，需补一组自动化用例：A 店 token 访问 B 店的会员、处方、订单、礼品、设置、日志、导出、快照，全部应 404/403）。这一项出问题就是数据泄露，优先级最高。
3. **限流与配额**：Nginx `limit_req`（或应用层令牌桶）限制每账号/每 IP 的请求速率与注册速率；每店订单/会员上限（如免费版 2,000 会员、2 万单/年，超出提示导出归档）；导入已有 12 MB/2 万行上限；导出/看板接口加频率限制；单账号登录设备数上限（如 5 台，超出踢最早会话）。
4. **密码找回通道**：免费版可先用「客服 + `npm run passwd`」或管理后台重置，不必上付费短信；登录失败锁定已有。
5. **备份策略升级**：库只有几十 MB 时每天 `VACUUM INTO` 没问题；涨到 5~10 GB 后每天全量复制到 COS 既慢又费钱。改为 **Litestream 持续把 WAL 流式复制到 COS + 每周一次全量**，RPO 约 1 分钟、成本每月几元；备份上传前用 `age`/`gpg` 加密，避免对象存储泄露整库个人信息。
6. **合规三件套**：用户协议 + 隐私政策（写明门店数据归门店、平台仅托管、可导出可删除）+ 备案。作为平台方你会接触多店会员手机号/处方，属于个人信息的受托处理，页面和协议要写清。

**P1（前 2 周内）**

7. 数据库体积治理：订单与积分流水按年归档（超过 24 个月导出后移出主表或按年分库），控制主库体积。
8. 监控告警：`/api/v1/health` 探活、磁盘 > 80%、备份失败、5xx 比例，推企业微信群机器人；systemd `Restart=always` 兜底。
9. 平台侧简易管理：店列表、月订单量、最近登录、停用/启用店铺（先脚本 + SQL，后续再做后台页）。
10. 每日安全检查清单：系统补丁、SSH 密钥、`.env` 权限、关掉 3000 公网、CORS 白名单、管理员密码非默认。

### 9.4 省钱红线（这些钱现在都别花）

- **不买**：RDS 云数据库、Redis、负载均衡 SLB、K8s、多可用区、CDN、WAF 付费版——500 人阶段用不上，一年多花几千到几万。
- **不代理大模型**：现在大模型走用户自己的 API Key（页面直连/APK 原生桥），平台 0 成本；别改成服务端统一转发，否则 Token 账单不可控。
- **不发短信验证码登录**：注册用邀请码/图形验证，登录用密码 + 已有锁定策略。
- **不做文件/图片存储**：头像仍是颜色/emoji、商品无图，导入导出走内存流，没有对象存储成本。
- **域名/证书**：Let's Encrypt 免费；域名选 `.cn` 或普通 `.com`，别买溢价域名。
- **服务器选续费同价档**：轻量秒杀 38/68 元是首年价，次年按原价；长期用优先 99/199 元续费同价计划，或到期前迁移（数据在单个 `app.db`，迁移 10 分钟）。
- **APK 直接内置页面**：别让每台设备每次从服务器拉整页，APK 更新时才下载；服务端只跑 API。

### 9.5 什么时候该升级（触发线，达到任一条再花钱）

| 指标 | 阈值 | 动作 |
|---|---|---|
| 峰值 CPU | 持续 > 50% | 升 4核8G，或业务/数据库拆两台 |
| 接口 P95 延迟 | > 300 ms | 先查慢 SQL/缺索引，再升配或拆库 |
| 主库体积 | > 10 GB | 归档旧订单，或升云盘、迁 PostgreSQL |
| 日订单量 | > 3 万单/天 | 迁 PostgreSQL（同机先跑，再拆数据库） |
| 日活设备 | > 2,000 台 | 2核4G → 4核8G，或前面加一台只做接入 |
| 备份耗时 | > 10 分钟 | 切 Litestream 增量 + 每周全量 |

### 9.6 免费模式能不能长期跑

- 500 人阶段平台年成本约 **¥200~900**，相当于一天 1~3 元；就算全部免费也几乎无压力。
- 到 5,000 家店，单机方案年成本约 **¥1,500~4,000**，折合每店每月 **¥0.03~0.07**；免费基础版继续送，靠「多门店、云备份扩容、经营分析报表、专属品牌页」等增值项回收成本即可。
- 真正要防的不是服务器钱，而是**滥用**：无限注册、脚本刷导入导出、把接口当免费云盘用。做好 9.3 的邀请码/限流/配额，成本曲线就可控。
