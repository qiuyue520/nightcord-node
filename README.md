# nightcord-node

Nightcord 的单机后端。用**一台机器 + 一个进程**跑起整套聊天服务，替代原来的 Cloudflare
Durable Objects 方案。

- 运行时：Node.js ≥ 22（需要内置 `node:sqlite`）或 Node 24
- 依赖：`ws`、`web-push`
- 数据库：SQLite 单文件（`data/chat.db`）
- 前端：直接复用 `../nightcord` 目录，不复制、不构建

---

## 快速开始

```bash
npm install
node server.js
```

打开 `http://localhost:8787/?test` 即可。默认房间是 `nightcord-test`。

### 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `8787` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `DB_FILE` | `data/chat.db` | SQLite 文件位置 |
| `PUBLIC_DIR` | `../nightcord` | 前端静态目录 |
| `ROOM_MAX_CLIENTS` | `30` | 单房间人数上限 |
| `VAPID_PUBLIC_KEY` | 自动生成 | Web Push 公钥 |
| `VAPID_PRIVATE_KEY` | 自动生成 | Web Push 私钥 |
| `VAPID_SUBJECT` | `mailto:admin@localhost` | 推送联系地址 |

第一次启动会在 `data/vapid.json` 自动生成 VAPID 密钥。**换机器时要一起搬走**，
否则已订阅的设备会全部失效。

---

## 和原项目（Cloudflare 版）的对应关系

| 原方案 | 这里 |
|---|---|
| `env.ROOMS.idFromName(room)` | `rooms` 这个 `Map` 的 key |
| `ctx.storage.sql` | 同一个 SQLite 文件，`room` 字段区分 |
| `ctx.getWebSockets()` | `room.clients` 这个 `Set` |
| `ctx.storage.setAlarm` | 没有，推送直接用 `await` |
| `serializeAttachment` | 不需要，进程活着内存就在 |
| `DELETE ... id <= ? - 1000` | 原样保留，每房间 1000 条 |

**关键点**：`idFromName` 在 Cloudflare 上是"把请求收敛到唯一实例"，
这里不需要——**一个进程天然就是唯一的**。

---

## 时间戳为什么不会乱序

原项目依赖 DO 的"单写者"保证。这里用 SQLite 的写锁达到同样效果：

```js
db.exec('BEGIN IMMEDIATE');          // 拿写锁，别的写入排队
const prev = stmtLastTs.get(room);
const ts = Math.max(Date.now(), (prev?.ts ?? 0) + 1);
stmtInsert.run(...);
db.exec('COMMIT');
```

实测 3 万条连续写入，时间戳零乱序。

---

## 功能状态

| 功能 | 状态 |
|---|---|
| 游客模式（输名字就进，Cookie 记住） | ✅ |
| 消息收发 / 历史 / 在线名单 | ✅ |
| 每房间 1000 条裁剪 | ✅ |
| 贴纸（878 个，本地） | ✅ |
| 表情（2366 个，本地） | ✅ |
| Web Push 系统通知后端 | ✅ 代码就绪 |
| PWA 安装 / 离线外壳 | ✅ |
| 单房间人数上限 | ✅ 默认 30 |
| **Web Push 前端启用** | ⚠️ 需 SEKAI Pass（见下） |
| SEKAI Pass 登录 | ⬜ 待接 |
| 私信 | ⬜ 关闭 |
| 房间大厅 | ⬜ 焊死单房间 |
| 语音 | ⬜ 不做 |
| 文件/图片上传 | ⬜ 未实现（原版依赖闭源的 storage 服务） |

### 关于 Web Push 的前置条件

前端 `push-notifications.js` 里有两处硬性要求：

```js
read() { return state?.ownerId?.startsWith('sekai:') ... }
scope() { return { ownerId: this.user?.id } }
```

**只有 SEKAI Pass 登录用户才允许订阅推送**，游客身份拿不到 `sekai:` 前缀的 ID。
所以要真正用上系统通知，必须先接 SEKAI Pass。

后端已经把该留的接口留好了：`setPushTokenVerifier()`，接上 Pass 后注入校验函数即可。

---

## 前端改动记录

为了让前端连上自建后端，改了 7 处（都带注释）：

```
boot.js:5                          hostname: location.host
js/network/chat-session.js          url() / prepareGuestSession() 跟随页面协议
js/services/rooms.js                base 跟随页面协议
js/services/direct-messages.js      base 跟随页面协议
sw.js                               CACHE_NAME 升到 v2
ui-manager.js                       stickerDir = '/stickers'，贴纸索引走 /autocomplete.json
ui-sticker-service.js / sekai-renderer.js / emoji-data.js / emoji-service.js
                                    资源改成本地 /stickers、/emojis
```

**改协议那几处是必须的。** 原代码把 `wss://` 和 `https://` 写死了，
本地 http 环境下一个字节都连不上。

---

## 部署到服务器

### 1. 装 Node

```bash
# Ubuntu/Debian，Node 24
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
node -v   # 要 ≥ 22
```

### 2. 放文件

需要两个目录，**保持相对位置不变**（`server.js` 默认按 `../nightcord` 找前端）：

```
/opt/nightcord/
├── nightcord/          ← 前端（只改过 7 处）
└── nightcord-node/
    ├── server.js
    ├── push.js
    ├── data/
    └── public/         ← 贴纸和表情（约 115 MB）
```

### 3. 用 pm2 常驻

```bash
npm install -g pm2
cd /opt/nightcord/nightcord-node
pm2 start server.js --name nightcord
pm2 startup     # 开机自启
pm2 save
```

### 4. Nginx + HTTPS

```nginx
server {
    listen 443 ssl http2;
    server_name chat.example.com;

    ssl_certificate     /etc/letsencrypt/live/chat.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/chat.example.com/privkey.pem;

    client_max_body_size 20m;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;      # WebSocket 必须
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_read_timeout 3600s;                    # 长连接别被掐
        proxy_send_timeout 3600s;
    }
}
```

**`proxy_read_timeout` 一定要调大**，默认 60 秒会把闲置的 WebSocket 掐断，
表现为"聊着聊着突然掉线重连"。

### 5. 备份

```bash
# 每天凌晨 3 点备份（SQLite 用 .backup，热备安全）
0 3 * * * sqlite3 /opt/nightcord/nightcord-node/data/chat.db ".backup /backup/chat-$(date +\%F).db"
```

---

## 排查

**连不上 / 一直"未连接"**
1. 看 `curl http://你的地址:8787/health` 通不通
2. 浏览器 F12 → Network → WS，看握手请求的 URL 和状态码
3. 如果走 Nginx，确认 `Upgrade` 和 `Connection` 头透传了

**改了前端但页面没变**
Service Worker 缓存。升 `sw.js` 里的 `CACHE_NAME`，或在开发者工具里
Application → Service Workers → Unregister。

**贴纸 404**
文件名是中文，路径必须 `encodeURIComponent`。`server.js` 已经对
`URL.pathname` 做了 `decodeURIComponent`，如果自己改了路由要注意这点。

**推送收不到**
先确认是否已登录 SEKAI Pass（见上文"关于 Web Push 的前置条件"）。
