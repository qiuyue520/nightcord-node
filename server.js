/*
 * Nightcord 单机后端（Node + ws + SQLite）
 *
 * 目标：用一台机器 + 一个进程，替代 Cloudflare Durable Objects。
 * 对应关系：
 *   DO 的 idFromName(room)  -> 这里就是 rooms Map 里的一个 key
 *   DO 的 ctx.storage.sql   -> 这里就是同一个 SQLite 文件
 *   DO 的 getWebSockets()   -> 这里就是 room.clients 这个 Set
 *   DO 的 setAlarm          -> 这里用 setInterval（进程活着就一直跑）
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');
const { DatabaseSync } = require('node:sqlite');
const { PushService } = require('./push');
const { SekaiTokenVerifier } = require('./sekai-auth');

// ---------------- 读取 .env ----------------
// 和 sekai-pass 一样：自动读项目根目录的 .env，命令行显式传的优先。
(function loadEnvFile() {
  const candidates = [
    process.env.ENV_FILE,
    path.join(__dirname, '.env'),
    path.join(process.cwd(), '.env'),
  ].filter(Boolean);
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    let loaded = 0;
    for (const rawLine of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      // 空值也跳过：模板里的 `KEY=` 占位不该挡住后面真正的赋值。
      if (key && value && process.env[key] === undefined) { process.env[key] = value; loaded++; }
    }
    console.log(`[env] 已加载 ${file}（${loaded} 项）`);
    return;
  }
})();

// ---------------- 配置 ----------------
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data', 'chat.db');
const PUBLIC_DIR = process.env.PUBLIC_DIR || path.join(__dirname, '..', 'nightcord');
// 本地静态资源（贴纸、表情、贴纸索引），随本服务一起提供，不再依赖官方 CDN。
const LOCAL_ASSETS_DIR = path.join(__dirname, 'public');

// 与原项目一致的常量
const HISTORY_LIMIT = 100;         // 一次返回多少条历史
const STORED_MESSAGE_LIMIT = 1000; // 每个房间保留多少条
const ROOM_MAX_CLIENTS = Number(process.env.ROOM_MAX_CLIENTS || 30); // 单房间人数上限
const MESSAGE_MAX_CHARS = 256;     // 单条消息长度上限
const FRAME_MAX_BYTES = 8192;      // 单帧大小上限
const NAME_MAX_CHARS = 32;         // 昵称上限

// 访客身份有效期：必须和原项目 backend/src/guest.ts 一致（180 天）。
// 前端 chat-session.js 的 scheduleGuestRenewal 会在“到期前 30 天”重连续期；
// 如果这里发成 30 天，剩余时间≈0，会导致前端每 1 秒重连一次（表现为成员列表狂闪 + 消息发不出去）。
const GUEST_LIFETIME_MS = 180 * 24 * 3600 * 1000;
const GUEST_RENEW_BEFORE_MS = 30 * 24 * 3600 * 1000;
// 登录用户的认证租期。客户端会在“到期前 60 秒”用 {type:'auth'} 刷新 token，
// 服务端必须处理该帧（见 handleFrame），否则会被 12 秒超时后断开重连。
const AUTH_LEASE_MS = 55 * 60 * 1000;
// 心跳：每 25 秒 ping 一次，防止 Nginx/Cloudflare 把闲置 WebSocket 掐断。
const HEARTBEAT_MS = 25000;

// ---------------- 数据库 ----------------
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA synchronous = NORMAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    room    TEXT    NOT NULL,
    name    TEXT    NOT NULL,
    body    TEXT    NOT NULL,
    ts      INTEGER NOT NULL,
    profile TEXT    NOT NULL
  )
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_messages_room_id ON messages(room, id)');

// Web Push（系统通知）—— 首次启动自动生成 VAPID 密钥到 data/vapid.json
const pushService = new PushService({ db, dataDir: path.dirname(DB_FILE) });

// SEKAI Pass 验签器。SEKAI_ISSUER 未配置时保持 null，游客模式仍可用；
// 配了才会接受登录用户的 accessToken（见 handleFrame）。
const SEKAI_ISSUER = process.env.SEKAI_ISSUER || '';
let tokenVerifier = null;
if (SEKAI_ISSUER) {
  tokenVerifier = new SekaiTokenVerifier({
    issuer: SEKAI_ISSUER,
    endpoint: process.env.SEKAI_INTERNAL_ORIGIN || undefined,
    audience: process.env.SEKAI_AUDIENCE || undefined,
  });
  console.log(`[auth] 已启用 SEKAI Pass 验签，issuer = ${SEKAI_ISSUER}`);
} else {
  console.log('[auth] 未设置 SEKAI_ISSUER，登录模式不可用（游客模式正常）');
}

// 预编译语句（重复使用，快很多）
const stmtLastTs = db.prepare('SELECT ts FROM messages WHERE room = ? ORDER BY id DESC LIMIT 1');
const stmtInsert = db.prepare('INSERT INTO messages(room, name, body, ts, profile) VALUES(?,?,?,?,?)');
const stmtTrim = db.prepare('DELETE FROM messages WHERE room = ? AND id <= ?');
const stmtHistory = db.prepare('SELECT name, body, ts, profile FROM messages WHERE room = ? ORDER BY id DESC LIMIT ?');
const stmtCount = db.prepare('SELECT COUNT(*) AS c FROM messages WHERE room = ?');

/**
 * 写入一条消息。
 * 完全照搬原项目的保证：时间戳必须严格单调递增。
 *
 * DO 靠“同一个对象只有一个线程”保证这一点；
 * 这里靠 BEGIN IMMEDIATE —— 它拿写锁，保证“读上次时间戳”和“写入”之间没有别人插队。
 */
const insertMessage = (() => {
  const run = (room, name, body, profile) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const prev = stmtLastTs.get(room);
      const ts = Math.max(Date.now(), (prev?.ts ?? 0) + 1);
      const info = stmtInsert.run(room, name, body, ts, profile);
      // 裁剪：只保留最近 STORED_MESSAGE_LIMIT 条
      stmtTrim.run(room, Number(info.lastInsertRowid) - STORED_MESSAGE_LIMIT);
      db.exec('COMMIT');
      return { id: Number(info.lastInsertRowid), name, message: body, timestamp: ts, profile: JSON.parse(profile) };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  return run;
})();

function readHistory(room, limit = HISTORY_LIMIT) {
  const rows = stmtHistory.all(room, limit);
  rows.reverse(); // 查出来是倒序，翻转成时间正序
  return rows.map((r) => ({
    name: r.name,
    message: r.body,
    timestamp: r.ts,
    user: JSON.parse(r.profile),
  }));
}

// ---------------- 房间（对应 DO 的一个实例）----------------
/** roomId -> { clients: Set<Client> } */
const rooms = new Map();

function getRoom(roomId) {
  let room = rooms.get(roomId);
  if (!room) {
    room = { clients: new Set() };
    rooms.set(roomId, room);
  }
  return room;
}

/** 给房间内所有已就绪的连接广播（对应 DO 的 getWebSockets().send()） */
function broadcast(room, data) {
  const text = JSON.stringify(data);
  for (const client of room.clients) {
    if (!client.ready) continue;
    try {
      client.ws.send(text);
    } catch {
      room.clients.delete(client);
    }
  }
}

// ---------------- 访客身份 ----------------
// 原项目用一个签名 Cookie 保证“同一个人刷来刷去还是同一个人”。
// 这里用同样的思路：签名 cookie，密钥存在内存（重启后旧 cookie 失效，重新发一个即可）。
const GUEST_SECRET = crypto.randomBytes(32);

function signGuest(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', GUEST_SECRET).update(body).digest('base64url');
  return `${body}.${mac}`;
}

function verifyGuest(token) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const [body, mac] = token.split('.');
  const expected = crypto.createHmac('sha256', GUEST_SECRET).update(body).digest('base64url');
  if (mac.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function guestProfile(name, id) {
  return {
    id,
    issuer: null,
    sub: null,
    authenticated: false,
    isMobile: false,
    displayName: name,
    username: name,
    avatarUrl: null,
    bio: '',
  };
}

// ---------------- HTTP ----------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.opus': 'audio/ogg',
  '.webmanifest': 'application/manifest+json',
};

function sendJson(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(text);
}

function corsHeaders(req) {
  return {
    'Access-Control-Allow-Origin': req.headers.origin || '*',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  };
}

/** 读取请求体（带大小上限），失败返回 null */
function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { resolve(null); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}

/**
 * 从请求里拿推送归属的账号。
 *
 * 现在：只接受 SEKAI Pass 的 Bearer token，暂时不验签，直接当作未登录。
 * 接上 sekai-pass 后，把这里换成校验 JWT（jwks 拿公钥）并返回 `sekai:<sub>`。
 */
function pushOwnerFromRequest(req) {
  const auth = req.headers.authorization || '';
  if (!/^Bearer\s+\S+$/i.test(auth)) return null;
  return pushTokenVerifier ? pushTokenVerifier(auth.replace(/^Bearer\s+/i, '')) : null;
}

/** 由接入 SEKAI Pass 时注入；返回 'sekai:<sub>' 或 null */
let pushTokenVerifier = null;
function setPushTokenVerifier(fn) { pushTokenVerifier = typeof fn === 'function' ? fn : null; }

function serveStatic(req, res, pathname) {
  // /stickers、/emojis 是本地资源目录（在 nightcord-node/public 下），
  // 其余静态文件仍然来自 nightcord 前端目录。
  let rootDir = PUBLIC_DIR;
  if (pathname.startsWith('/stickers/') || pathname.startsWith('/emojis/') || pathname === '/autocomplete.json') {
    rootDir = LOCAL_ASSETS_DIR;
  }

  // URL.pathname 是百分号编码的（贴纸文件名是中文），必须先解码再拼路径。
  let decoded;
  try { decoded = decodeURIComponent(pathname); }
  catch { return res.writeHead(400).end('Bad request'); }

  // 防止 ../ 越界
  const safePath = path.normalize(decoded).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(rootDir, safePath);
  if (!filePath.startsWith(rootDir)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  if (pathname === '/' || pathname === '') filePath = path.join(PUBLIC_DIR, 'index.html');

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      // 资源目录未命中就 404，不要回退到 index.html（否则图片会被当成 HTML 返回）
      if (rootDir !== PUBLIC_DIR) return res.writeHead(404).end('Not found');
      // 单页应用回退
      filePath = path.join(PUBLIC_DIR, 'index.html');
      fs.stat(filePath, (e2, s2) => {
        if (e2 || !s2.isFile()) return res.writeHead(404).end('Not found');
        return streamFile(res, filePath, '.html');
      });
      return;
    }
    streamFile(res, filePath, path.extname(filePath));
  });
}

function streamFile(res, filePath, ext) {
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    // 与原项目 _headers 一致：页面和代码每次重新验证，避免改了前端却加载到旧版本。
    // 只有音效这类带版本号的资源才长缓存。
    'Cache-Control': /\.(mp3|opus)$/.test(filePath) ? 'public, max-age=31536000, immutable' : 'no-cache',
  };
  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const { pathname } = url;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(req));
    return res.end();
  }

  // 健康检查
  if (pathname === '/health') {
    return sendJson(res, 200, { service: 'nightcord-node', status: 'ok' });
  }

  // ---- 访客会话（前端在没登录时调用）----
  if (pathname === '/api/guest/session' && req.method === 'POST') {
    const cookies = parseCookies(req.headers.cookie);
    const existing = verifyGuest(cookies.nc_guest);

    // 剩余不足 30 天就重新签发 180 天的 Cookie；否则沿用旧身份。
    // 注意：返回的 expiresAt 必须和 Cookie 真实过期时间一致，
    // 这样前端计时器才不会再触发 1 秒级重连。
    let identity = existing;
    if (!identity || identity.exp - Date.now() < GUEST_RENEW_BEFORE_MS) {
      const id = existing?.id || ('guest:' + crypto.randomUUID());
      identity = { id, exp: Date.now() + GUEST_LIFETIME_MS };
    }

    const token = signGuest(identity);
    // 前端校验：data.id 必须是 guest:uuid，data.expiresAt 必须是整数（见 chat-session.js:143）
    return sendJson(res, 200, {
      id: identity.id,
      expiresAt: identity.exp,
    }, {
      'Set-Cookie': `nc_guest=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(GUEST_LIFETIME_MS / 1000)}`,
      ...corsHeaders(req),
    });
  }

  // ---- Web Push（系统通知）----
  // 前端把它拼成 {directMessages.base 去掉 /dm}/push，也就是 /api/push
  if (pathname.startsWith('/api/push/')) {
    const action = pathname.slice('/api/push'.length);
    const cors = corsHeaders(req);

    if (action === '/config' && req.method === 'GET') {
      return sendJson(res, 200, pushService.config(), cors);
    }

    // 下面几个都要登录。自建后端暂未接 SEKAI Pass，先按「访客不可用」处理，
    // 接上 Pass 后把 ownerFromRequest 换成真正的校验即可。
    const owner = pushOwnerFromRequest(req);
    if (!owner) {
      return sendJson(res, 401, { code: 'login_required' }, cors);
    }

    if (action === '/subscribe' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = pushService.saveDevice(owner, body?.subscription, body?.pausedUntil);
      return sendJson(res, result.ok ? 200 : 400, result.ok ? { ok: true } : { code: result.code }, cors);
    }

    if (action === '/unsubscribe' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, pushService.removeDevice(owner, body?.endpoint), cors);
    }

    if (action === '/room' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = pushService.setRoomPreferences(owner, body?.room, body?.endpoint, body?.preferences);
      return sendJson(res, result.ok ? 200 : 400, result.ok ? { ok: true } : { code: result.code }, cors);
    }

    return sendJson(res, 404, { code: 'not_found' }, cors);
  }

  // ---- 房间列表 / 创建（先给最小实现）----
  if (pathname === '/api/room' && req.method === 'POST') {
    const id = crypto.randomBytes(16).toString('hex');
    return sendJson(res, 200, { id }, corsHeaders(req));
  }

  if (pathname === '/api/rooms' && req.method === 'GET') {
    return sendJson(res, 200, { rooms: [] }, corsHeaders(req));
  }

  // ---- WebSocket 由 upgrade 事件处理，这里给个明确提示 ----
  if (pathname.startsWith('/api/room/')) {
    return sendJson(res, 426, { error: 'Expected WebSocket upgrade' });
  }

  // ---- 静态文件 ----
  return serveStatic(req, res, pathname);
});

// ---------------- WebSocket ----------------
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const match = /^\/api\/room\/([a-zA-Z0-9_-]{1,32})\/websocket$/.exec(url.pathname);

  if (!match) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    return socket.destroy();
  }

  const roomId = match[1];
  const room = getRoom(roomId);

  if (room.clients.size >= ROOM_MAX_CLIENTS) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
    return socket.destroy();
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req, roomId);
  });
});

wss.on('connection', (ws, req, roomId) => {
  const room = getRoom(roomId);

  const client = {
    ws,
    roomId,
    req,
    ready: false,
    user: null,
    isMobile: false,
  };
  room.clients.add(client);

  // 心跳：pong 说明还活着
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    // 单帧大小上限（对应原项目的 8192）
    if (raw.length > FRAME_MAX_BYTES) {
      return closeWith(ws, 1009, 'Frame too large');
    }

    let frame;
    try {
      frame = JSON.parse(String(raw));
    } catch {
      return reject(ws, 'Invalid message frame.');
    }
    if (!frame || typeof frame !== 'object') return reject(ws, 'Invalid message frame.');

    handleFrame(client, room, frame).catch((error) => {
      console.error('[ws] 处理消息帧失败:', error.message);
      reject(ws, 'Unable to process action; please reconnect and try again.');
    });
  });

  ws.on('close', () => {
    room.clients.delete(client);
    if (client.user) {
      // 同一用户还有其他存活连接时，不要广播“离开”，否则重连瞬间会闪一下“离线”。
      const stillConnected = [...room.clients].some(
        (c) => c.ready && c.user && c.user.id === client.user.id,
      );
      if (!stillConnected) {
        broadcast(room, { quit: client.user.displayName, userId: client.user.id });
      }
      broadcast(room, { type: 'room:members', users: onlineUsers(room) });
    }
    // 房间空了就回收（对应 DO 被回收）
    if (room.clients.size === 0) rooms.delete(roomId);
  });

  ws.on('error', () => {
    room.clients.delete(client);
  });
});

// 心跳：每 25 秒 ping 一次，没回 pong 的连接判定为死连接并清理。
// 主要防 Nginx/Cloudflare 在闲置时把 WebSocket 掐断（默认 60 秒空闲超时）。
const heartbeat = setInterval(() => {
  for (const room of rooms.values()) {
    for (const client of room.clients) {
      if (!client.ws.isAlive) {
        client.ws.terminate();
        room.clients.delete(client);
        continue;
      }
      client.ws.isAlive = false;
      try { client.ws.ping(); } catch { client.ws.terminate(); room.clients.delete(client); }
    }
  }
}, HEARTBEAT_MS);
heartbeat.unref();

function onlineUsers(room) {
  const seen = new Map();
  for (const c of room.clients) {
    if (!c.ready || !c.user || c.user.visibility === 'hidden') continue;
    seen.set(c.user.id, c.user);
  }
  return [...seen.values()];
}

function reject(ws, message) {
  try {
    ws.send(JSON.stringify({ type: 'error', error: message }));
    ws.close(1008, 'Rejected');
  } catch {
    /* 连接可能已经断了 */
  }
}

function closeWith(ws, code, reason) {
  try {
    ws.close(code, reason);
  } catch {
    /* ignore */
  }
}

/**
 * 握手成功后统一发欢迎序列：历史 + 在线名单 + session + ready。
 * 游客和登录用户共用，只是 client.user 的来源不同。
 */
function sendWelcome(client, room) {
  const { ws } = client;

  // 1) 先发最近历史（对应原项目的 blockedMessages / readHistory）
  const backlog = [];
  for (const other of room.clients) {
    if (other !== client && other.ready && other.user) {
      backlog.push(JSON.stringify({ joined: other.user.displayName, user: other.user }));
    }
  }
  for (const msg of readHistory(client.roomId)) {
    backlog.push(JSON.stringify(msg));
  }
  for (const item of backlog) {
    try { ws.send(item); } catch { /* ignore */ }
  }

  // 2) 发 session（前端靠这个拿 displayName / 身份）
  // guestExpiresAt 必须来自签发的访客身份（180 天），不能在这里再算一个 30 天。
  const guest = client.user.authenticated ? null : verifyGuest(parseCookies(client.req.headers.cookie).nc_guest);
  ws.send(JSON.stringify({
    type: 'session',
    user: client.user,
    authExpiresAt: client.user.authenticated ? Date.now() + AUTH_LEASE_MS : 0,
    guestExpiresAt: guest ? guest.exp : 0,
  }));

  // 3) 广播“有人来了” + 刷新在线名单
  broadcast(room, { joined: client.user.displayName, user: client.user });
  broadcast(room, { type: 'room:members', users: onlineUsers(room) });

  // 4) 告诉前端可以开始收发
  ws.send(JSON.stringify({ ready: true }));
}

async function handleFrame(client, room, frame) {
  const { ws } = client;
  // ---- 第一帧：握手（accessToken 优先，其次游客名字）----
  if (!client.ready) {
    if (frame.accessToken) {
      // SEKAI Pass 登录：必须验签，不能只解码 payload（payload 是明文，可伪造）
      if (!tokenVerifier) {
        ws.send(JSON.stringify({
          type: 'error',
          code: 'auth_unavailable',
          error: '后端未配置 SEKAI Pass（缺少 SEKAI_ISSUER 环境变量）。',
        }));
        return;
      }

      const profile = await tokenVerifier.verify(frame.accessToken);
      if (!profile) {
        // 让前端去刷新 token；刷新失败它自己会退回游客
        ws.send(JSON.stringify({
          type: 'error',
          code: 'auth_required',
          error: '登录状态已失效，请重新登录。',
        }));
        return;
      }

      client.user = { ...profile, isMobile: frame.isMobile === true };
      client.ready = true;
      client.authExpiresAt = 0; // 由 token 自身控制，这里只做展示

      // 登录用户也走一遍历史 + 名单
      sendWelcome(client, room);
      return;
    }

    const name = typeof frame.name === 'string' ? frame.name.trim() : '';
    if (!name || name.length > NAME_MAX_CHARS) {
      return reject(ws, `Name must contain 1 to ${NAME_MAX_CHARS} characters.`);
    }

    // 复用 /api/guest/session 下发的签名 Cookie，保证"同一个人刷新还是同一个人"
    const identity = verifyGuest(parseCookies(client.req.headers.cookie).nc_guest);
    const id = identity?.id || ('guest:' + crypto.randomUUID());
    client.user = { ...guestProfile(name, id), isMobile: frame.isMobile === true };
    client.ready = true;

    sendWelcome(client, room);
    return;
  }

  // ---- 已就绪：处理消息 ----
  // 登录用户的 token 续期：前端会在 authExpiresAt 前 60 秒发 {type:'auth', accessToken}。
  // 这里必须处理，否则前端 12 秒后断开重连（表现为周期性掉线/闪烁）。
  if (frame.type === 'auth') {
    if (!tokenVerifier) {
      ws.send(JSON.stringify({ type: 'error', code: 'auth_unavailable', error: '后端未配置 SEKAI Pass。' }));
      return;
    }
    const profile = await tokenVerifier.verify(frame.accessToken);
    if (!profile || profile.id !== client.user?.id) {
      ws.send(JSON.stringify({ type: 'error', code: 'auth_required', error: '登录状态已失效，请重新登录。' }));
      return;
    }
    // 前端刷新帧不带 isMobile，沿用连接时记录的设备类型
    client.user = { ...profile, isMobile: client.user.isMobile === true };
    client.authExpiresAt = Date.now() + AUTH_LEASE_MS;
    ws.send(JSON.stringify({
      type: 'session',
      user: client.user,
      authExpiresAt: client.authExpiresAt,
      guestExpiresAt: 0,
    }));
    return;
  }

  // 前端发消息是 {"message": "..."}，不带 type（见 websocket-mgr.js send()）。
  // 所以判断条件不能只看 type，还要接受"只有 message 字段"的帧。
  if (frame.type === 'message' || (typeof frame.message === 'string' && !frame.type)) {
    const text = typeof frame.message === 'string' ? frame.message : '';
    if (!text.trim()) return;
    if (text.length > MESSAGE_MAX_CHARS) {
      return reject(ws, `Message must be a string of at most ${MESSAGE_MAX_CHARS} characters.`);
    }

    const entry = insertMessage(
      client.roomId,
      client.user.displayName,
      text,
      JSON.stringify(client.user),
    );

    broadcast(room, { ...entry, user: entry.profile });

    // 系统通知：给订阅了这个房间的设备推送（同房间每分钟合并一次，见 push.js）
    const mentionsEveryone = /@everyone\b/i.test(text);
    const mentionsSomeone = /@\S+/.test(text);
    const kind = mentionsEveryone ? 'everyone' : mentionsSomeone ? 'mention' : 'message';
    pushService.notifyRoom(client.roomId, {
      senderId: client.user.id,
      senderName: client.user.displayName,
      text,
    }, kind).catch((error) => console.warn('[push] 推送失败:', error.message));
    return;
  }

  // ---- presence / 成员列表 ----
  if (frame.type === 'presence') {
    broadcast(room, { type: 'room:members', users: onlineUsers(room) });
    return;
  }

  // ---- 可见性设置（online / offline / hidden）----
  if (frame.type === 'room:visibility') {
    const visibility = ['online', 'offline', 'hidden'].includes(frame.visibility)
      ? frame.visibility
      : 'online';
    client.user.visibility = visibility;
    ws.send(JSON.stringify({
      type: 'room:visibility',
      visibility,
      requestId: frame.requestId,
    }));
    broadcast(room, { type: 'room:members', users: onlineUsers(room) });
    return;
  }
}

// ---------------- 启动 ----------------
server.listen(PORT, HOST, () => {
  console.log(`nightcord-node 已启动`);
  console.log(`  监听:   http://${HOST}:${PORT}`);
  console.log(`  数据库: ${DB_FILE}`);
  console.log(`  静态:   ${PUBLIC_DIR}`);

  // 启动自检：确认能访问 SEKAI Pass（失败不影响启动，但会打日志提醒）
  if (tokenVerifier) {
    tokenVerifier.probe().then((result) => {
      if (result.ok) {
        console.log(`[auth] SEKAI Pass 可达（${SEKAI_ISSUER}）`);
      } else {
        console.warn(`[auth] ⚠️ 无法访问 ${SEKAI_ISSUER}（${result.status || result.error}）`);
        console.warn(`[auth]    登录会失败，游客模式不受影响。请检查 SEKAI_ISSUER、DNS 和网络。`);
      }
    });
  }
});

// 优雅退出：把 WAL 合并回主库，避免留下 -wal 文件
function shutdown(signal) {
  console.log(`\n收到 ${signal}，正在关闭…`);
  for (const room of rooms.values()) {
    for (const c of room.clients) closeWith(c.ws, 1001, 'Server shutting down');
  }
  wss.close();
  server.close(() => {
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close(); } catch { /* ignore */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
