/*
 * Web Push（系统通知）后端。
 *
 * 契约来自前端 js/services/push-notifications.js：
 *   GET  {base}/config      -> { enabled, publicKey }
 *   POST {base}/subscribe   -> 保存这台设备
 *   POST {base}/unsubscribe -> 移除这台设备
 *   POST {base}/room        -> 这个房间的推送偏好
 * 其中 {base} = directMessages.base 去掉 /dm 换成 /push
 *
 * 推送载荷（sw.js 的 push 事件）：
 *   { type: 'room', room, ownerId }
 *   { type: 'dm', conversation, ownerId }
 */

const webpush = require('web-push');
const fs = require('node:fs');
const path = require('node:path');

const MAX_DEVICES = 8;      // 与前端文案一致
const MAX_ROOM_DEVICES = 100;

class PushService {
  /**
   * @param {object} opts
   * @param {import('node:sqlite').DatabaseSync} opts.db
   * @param {string} opts.dataDir
   */
  constructor({ db, dataDir }) {
    this.db = db;
    this.enabled = false;

    // 密钥优先取环境变量，其次用本地生成的文件（第一次启动自动创建）。
    const keyFile = path.join(dataDir, 'vapid.json');
    let publicKey = process.env.VAPID_PUBLIC_KEY || '';
    let privateKey = process.env.VAPID_PRIVATE_KEY || '';

    if ((!publicKey || !privateKey) && fs.existsSync(keyFile)) {
      try {
        const saved = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
        publicKey = publicKey || saved.publicKey;
        privateKey = privateKey || saved.privateKey;
      } catch { /* 损坏就当没有，重新生成 */ }
    }
    if (!publicKey || !privateKey) {
      const generated = webpush.generateVAPIDKeys();
      publicKey = publicKey || generated.publicKey;
      privateKey = privateKey || generated.privateKey;
      try {
        fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(keyFile, JSON.stringify({ publicKey, privateKey }, null, 2), { mode: 0o600 });
        console.log(`[push] 已生成 VAPID 密钥并写入 ${keyFile}`);
      } catch (error) {
        console.warn('[push] 无法写入 VAPID 密钥文件:', error.message);
      }
    }

    this.publicKey = publicKey;
    this.subject = process.env.VAPID_SUBJECT || 'mailto:admin@localhost';

    try {
      webpush.setVapidDetails(this.subject, publicKey, privateKey);
      this.enabled = true;
    } catch (error) {
      console.warn('[push] VAPID 配置无效，推送已禁用:', error.message);
      this.enabled = false;
    }

    this.migrate();
  }

  migrate() {
    // 设备表：一台浏览器一个 endpoint
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS push_devices (
        endpoint   TEXT PRIMARY KEY,
        owner_id   TEXT NOT NULL,
        subscription TEXT NOT NULL,
        paused_until INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      )
    `);
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_push_devices_owner ON push_devices(owner_id)');
    // 房间偏好：某台设备要接收哪个房间的哪类消息
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS push_rooms (
        endpoint TEXT NOT NULL,
        room     TEXT NOT NULL,
        prefs    TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (endpoint, room)
      )
    `);
    // 群发去重：同一房间同一分钟只推一次（对应原项目的合并策略）
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS push_recent (
        room TEXT NOT NULL,
        bucket INTEGER NOT NULL,
        PRIMARY KEY (room, bucket)
      )
    `);
  }

  config() {
    return { enabled: this.enabled, publicKey: this.publicKey };
  }

  /** 从 Authorization: Bearer <sekai token> 里拿身份；未登录返回 null */
  ownerFromRequest(req) {
    const auth = req.headers.authorization || '';
    const match = /^Bearer\s+(.+)$/i.exec(auth);
    if (!match) return null;
    // 自建后端暂时不验签，只把 token 的 sub 当作账号标识。
    // 接入 SEKAI Pass 后这里要换成真正的 JWT 校验（见 server.js 的 verifySekaiToken）。
    const identity = this.serverVerify ? this.serverVerify(match[1]) : null;
    return identity;
  }

  countDevices(ownerId) {
    return this.db.prepare('SELECT COUNT(*) AS c FROM push_devices WHERE owner_id = ?').get(ownerId)?.c ?? 0;
  }

  saveDevice(ownerId, subscription, pausedUntil = 0) {
    const endpoint = subscription?.endpoint;
    if (typeof endpoint !== 'string' || !endpoint.startsWith('https://')) {
      return { ok: false, code: 'invalid_subscription' };
    }
    const existing = this.db.prepare('SELECT owner_id FROM push_devices WHERE endpoint = ?').get(endpoint);
    if (!existing && this.countDevices(ownerId) >= MAX_DEVICES) {
      return { ok: false, code: 'too_many_devices' };
    }
    this.db.prepare(`
      INSERT INTO push_devices(endpoint, owner_id, subscription, paused_until, created_at)
      VALUES(?,?,?,?,?)
      ON CONFLICT(endpoint) DO UPDATE SET
        owner_id = excluded.owner_id,
        subscription = excluded.subscription,
        paused_until = excluded.paused_until
    `).run(endpoint, ownerId, JSON.stringify(subscription), Number(pausedUntil) || 0, Date.now());
    return { ok: true };
  }

  removeDevice(ownerId, endpoint) {
    if (typeof endpoint === 'string' && endpoint) {
      this.db.prepare('DELETE FROM push_devices WHERE endpoint = ? AND owner_id = ?').run(endpoint, ownerId);
      this.db.prepare('DELETE FROM push_rooms WHERE endpoint = ?').run(endpoint);
    } else {
      // 前端未给 endpoint 时按账号清空（退出登录的场景）
      const rows = this.db.prepare('SELECT endpoint FROM push_devices WHERE owner_id = ?').all(ownerId);
      for (const row of rows) {
        this.db.prepare('DELETE FROM push_rooms WHERE endpoint = ?').run(row.endpoint);
      }
      this.db.prepare('DELETE FROM push_devices WHERE owner_id = ?').run(ownerId);
    }
    return { ok: true };
  }

  setRoomPreferences(ownerId, room, endpoint, preferences) {
    if (typeof room !== 'string' || !/^[a-z0-9-]{1,32}$/.test(room)) {
      return { ok: false, code: 'not_found' };
    }
    const device = this.db.prepare('SELECT endpoint FROM push_devices WHERE endpoint = ? AND owner_id = ?')
      .get(endpoint, ownerId);
    if (!device) return { ok: false, code: 'invalid_subscription' };

    const allowed = ['message', 'reply', 'mention', 'everyone'];
    const clean = {};
    for (const key of allowed) clean[key] = preferences?.[key] === true;

    if (!Object.values(clean).some(Boolean)) {
      this.db.prepare('DELETE FROM push_rooms WHERE endpoint = ? AND room = ?').run(endpoint, room);
      return { ok: true };
    }

    const subscribers = this.db.prepare('SELECT COUNT(*) AS c FROM push_rooms WHERE room = ?').get(room)?.c ?? 0;
    if (subscribers >= MAX_ROOM_DEVICES) return { ok: false, code: 'room_push_limit' };

    this.db.prepare(`
      INSERT INTO push_rooms(endpoint, room, prefs, updated_at) VALUES(?,?,?,?)
      ON CONFLICT(endpoint, room) DO UPDATE SET prefs = excluded.prefs, updated_at = excluded.updated_at
    `).run(endpoint, room, JSON.stringify(clean), Date.now());
    return { ok: true };
  }

  /**
   * 给一个房间的所有订阅设备推送。
   * 只在「该设备订阅了该房间」且「该类别开着」时才推。
   *
   * @param {string} room
   * @param {object} message  { senderId, senderName, text }
   * @param {string} kind     message | reply | mention | everyone
   */
  async notifyRoom(room, message, kind = 'message') {
    if (!this.enabled) return { sent: 0, skipped: 'disabled' };

    // 同一房间每分钟最多推一次（对应原项目「连续消息合并」）
    const bucket = Math.floor(Date.now() / 60000);
    try {
      this.db.prepare('INSERT INTO push_recent(room, bucket) VALUES(?,?)').run(room, bucket);
    } catch {
      return { sent: 0, skipped: 'coalesced' };
    }
    // 顺手清理过期的去重记录
    this.db.prepare('DELETE FROM push_recent WHERE bucket < ?').run(bucket - 10);

    const rows = this.db.prepare(`
      SELECT d.endpoint, d.owner_id, d.subscription, d.paused_until, r.prefs
      FROM push_rooms r JOIN push_devices d ON d.endpoint = r.endpoint
      WHERE r.room = ?
    `).all(room);

    let sent = 0;
    const now = Date.now();
    for (const row of rows) {
      if (row.paused_until > now) continue;
      if (row.owner_id === message.senderId) continue; // 不给自己推
      let prefs;
      try { prefs = JSON.parse(row.prefs); } catch { continue; }
      if (!prefs[kind]) continue;

      const payload = JSON.stringify({
        type: 'room',
        room,
        ownerId: row.owner_id,
        title: message.senderName,
        body: message.text.slice(0, 120),
      });

      try {
        await webpush.sendNotification(JSON.parse(row.subscription), payload, { TTL: 60 });
        sent++;
      } catch (error) {
        // 410/404 表示订阅已失效，删掉
        if (error.statusCode === 410 || error.statusCode === 404) {
          this.db.prepare('DELETE FROM push_devices WHERE endpoint = ?').run(row.endpoint);
          this.db.prepare('DELETE FROM push_rooms WHERE endpoint = ?').run(row.endpoint);
        }
      }
    }
    return { sent };
  }
}

module.exports = { PushService };
