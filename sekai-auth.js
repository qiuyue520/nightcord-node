/*
 * SEKAI Pass token 校验（nightcord 侧）。
 *
 * 关键认知：SEKAI Pass 的 access_token 是 32 字符的**不透明字符串**，不是 JWT。
 * 所以后端不能本地验签，必须拿它去调 SEKAI Pass 的 /oauth/userinfo，
 * 让签发方告诉我们"这个 token 属于谁"。
 *
 * 这与原版 Cloudflare 版一致（backend/src/chat.ts:269）：
 *   env.SEKAI_PASS.fetch(ISSUER + '/oauth/userinfo', { Authorization: Bearer ... })
 *
 * id_token 才是 JWT，但那是给前端本地用的，后端用不到。
 */

class SekaiTokenVerifier {
  /**
   * @param {object} opts
   * @param {string} opts.issuer   例如 https://id.nightcord.xiaonai.top
   * @param {number} [opts.timeoutMs] 调 userinfo 的超时
   */
  constructor({ issuer, endpoint, timeoutMs = 10_000 }) {
    if (!issuer) throw new Error('SekaiTokenVerifier 需要 issuer');
    this.issuer = issuer.replace(/\/$/, '');
    this.timeoutMs = timeoutMs;
    // 内网直连端点：本机访问自己的公网域名可能只解析到 IPv6 导致 fetch failed。
    // endpoint 只用于实际发请求；issuer 仍是身份标识（保持公网域名）。
    const ep = (endpoint || this.issuer).trim();
    this.endpoint = ep.endsWith('/') ? ep.slice(0, -1) : ep;
    this.userinfoUrl = this.endpoint + '/oauth/userinfo';

    // 缓存已验过的 token（key: token → profile），token 本身不落日志、不落库。
    this.cache = new Map();
    this.cacheTtlMs = 60_000;
  }

  _pruneCache(now) {
    if (this.cache.size < 1000) return;
    for (const [key, entry] of this.cache) {
      if (entry.expiresAt <= now) this.cache.delete(key);
    }
  }

  /**
   * 校验 token，成功返回用户资料；失败返回 null（不抛异常）。
   *
   * @param {string} token access_token（不透明字符串）
   * @returns {Promise<null | object>} 与 identity.ts 的 profileFromUserInfo 字段对齐
   */
  async verify(token) {
    if (typeof token !== 'string' || !token || token.length > 4096) return null;

    const now = Date.now();
    const cached = this.cache.get(token);
    if (cached && cached.expiresAt > now) return cached.profile;

    try {
      const result = await fetch(this.userinfoUrl, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      // 401/403 = token 无效或过期；其他错误 = 服务不可用
      if (!result.ok) return null;

      const info = await result.json();
      const profile = this._profileFromUserInfo(info);
      if (!profile) return null;

      this.cache.set(token, { profile, expiresAt: now + this.cacheTtlMs });
      this._pruneCache(now);
      return profile;
    } catch (error) {
      if (process.env.DEBUG_AUTH) {
        console.warn('[auth] userinfo 校验失败:', error?.code || error?.name || 'unknown');
      }
      return null;
    }
  }

  /** 与 identity.ts 的 profileFromUserInfo 保持字段一致 */
  _profileFromUserInfo(value) {
    if (!value || typeof value !== 'object' || typeof value.sub !== 'string' || !value.sub || value.sub.length > 128) {
      return null;
    }
    const firstString = (...vals) => vals.find(v => typeof v === 'string' && v.trim())?.trim() || '';
    const avatar = firstString(value.picture, value.avatar_url);
    let avatarUrl = null;
    if (avatar) {
      try {
        const url = new URL(avatar);
        if (url.protocol === 'https:' && !url.username && !url.password && avatar.length <= 1024) avatarUrl = url.href;
      } catch { /* 无效头像用默认 */ }
    }
    return {
      id: `sekai:${value.sub}`,
      sub: value.sub,
      issuer: this.issuer,
      authenticated: true,
      isMobile: false,
      displayName: firstString(value.name, value.display_name, value.preferred_username, value.username, value.sub).slice(0, 50),
      username: firstString(value.preferred_username, value.username).slice(0, 50),
      avatarUrl,
      bio: firstString(value.bio).slice(0, 200),
    };
  }

  /** 供启动自检用：确认能访问 issuer */
  async probe() {
    try {
      const res = await fetch(this.endpoint + '/.well-known/openid-configuration', {
        signal: AbortSignal.timeout(8000),
      });
      return { ok: res.ok, status: res.status };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }
}

module.exports = { SekaiTokenVerifier };
