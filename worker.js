/**
 * Shop Miyano - Cloudflare Worker (worker_updated_3_5_4.js)
 * Updated from worker_updated_3_5_3.js:
 * - D1-first storage for users & sessions; KV is only used as fallback when D1 is unavailable or KV hits quota/errors
 * - Added /api/partner/login, /api/login, /api/partner/register, /api/register, /api/partner/me aliases
 * - Added GET diagnostic response on /api/auth/login (405 with clear hint instead of misleading 404)
 * - Added scheduled() handler for cron trigger compatibility with hosting worker
 * - Preserved X-Miyano-Hop loop guard, HOSTING_WORKER_URL, D1/KV/Memory auth, and min 65/70 Robux rules
 */
const API_BASE = "https://shopshouldcare.com/api/v1";
const DEFAULT_HOSTING_WORKER_URL = "https://hosting.nguyengiabinh136.workers.dev";

// Shop Miyano minimum order rules:
// - Robux 120h: tối thiểu 70 Robux
// - Robux Plus / giao liền: tối thiểu 65 Robux
const MIN_120H_ROBUX = 70;
const MIN_PLUS_ROBUX = 65;

const DEFAULT_APIBANK_TOKEN = "v3_DOlrLEJWU7eN6pg43Z3n4dx0tU0iZB4BwAcxvZocLUc1bWjlW8gKV6wQGg63Fyyt";
const DEFAULT_APIBANK_HISTORY_URL = "https://apibank.com.vn/v3/mbbank/transhistory/v3_DOlrLEJWU7eN6pg43Z3n4dx0tU0iZB4BwAcxvZocLUc1bWjlW8gKV6wQGg63Fyyt";
const DEFAULT_SEPAY_API_KEY = "S268HCLGDTNUDMYIFVVXKQOO7YTQAHWPI0QKBK40JPEL9TIVGF3PANDHB3ZU1ZFW";

function getHostingWorkerUrl(env) {
  const fromEnv = String((env && (env.HOSTING_WORKER_URL || env.WORKER_HOST_URL)) || "").trim();
  return (fromEnv || DEFAULT_HOSTING_WORKER_URL).replace(/\/+$/, "");
}

function corsHeaders(origin = "*") {
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Auth-Token, X-Token, X-Idempotency-Key, Idempotency-Key, X-Signature, X-Api-Key, X-Apibank-Token, X-Sepay-Api-Key",
    "Vary": "Origin",
    "Content-Type": "application/json; charset=utf-8"
  };
}

function jsonRes(data, status = 200, origin = "*") {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders(origin)
  });
}

async function readJsonBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function getApibankToken(env) {
  return String((env && (env.APIBANK_TOKEN || env.APIBANK_API_KEY)) || DEFAULT_APIBANK_TOKEN || "").trim();
}

function getApibankHistoryUrl(env) {
  const custom = String((env && env.APIBANK_HISTORY_URL) || "").trim();
  if (custom) return custom;
  const tok = getApibankToken(env);
  return `https://apibank.com.vn/v3/mbbank/transhistory/${encodeURIComponent(tok)}`;
}

function getSepayApiKey(env) {
  return String((env && env.SEPAY_API_KEY) || DEFAULT_SEPAY_API_KEY || "").trim();
}

function hasDb(env) {
  return Boolean(env && env.DB && typeof env.DB.prepare === "function");
}

function getKvBinding(env) {
  if (!env) return null;
  const kv = env.SHOP_KV || env.KV || null;
  if (kv && typeof kv.get === "function" && typeof kv.put === "function") {
    return kv;
  }
  return null;
}

function hasKv(env) {
  return Boolean(getKvBinding(env));
}

function isKvQuotaOrError(err) {
  const msg = String((err && err.message) || err || "").toLowerCase();
  return (
    msg.includes("limit exceeded") ||
    msg.includes("kv put()") ||
    msg.includes("quota") ||
    msg.includes("429") ||
    msg.includes("too many requests")
  );
}

async function safeKvGet(env, key, type = "text") {
  const kv = getKvBinding(env);
  if (!kv) return null;
  try {
    return type === "json" ? await kv.get(key, "json") : await kv.get(key);
  } catch (err) {
    if (isKvQuotaOrError(err)) return null;
    return null;
  }
}

async function safeKvPut(env, key, value, opts) {
  const kv = getKvBinding(env);
  if (!kv) return false;
  try {
    if (opts) await kv.put(key, value, opts);
    else await kv.put(key, value);
    return true;
  } catch (err) {
    if (isKvQuotaOrError(err)) return false;
    return false;
  }
}

async function safeKvDelete(env, key) {
  const kv = getKvBinding(env);
  if (!kv) return false;
  try {
    await kv.delete(key);
    return true;
  } catch {
    return false;
  }
}

function getMemoryAuthStore() {
  if (!globalThis.__miyanoMemoryUsers) {
    globalThis.__miyanoMemoryUsers = new Map();
  }
  if (!globalThis.__miyanoMemorySessions) {
    globalThis.__miyanoMemorySessions = new Map();
  }
  return {
    users: globalThis.__miyanoMemoryUsers,
    sessions: globalThis.__miyanoMemorySessions
  };
}

async function hashPasswordWithSalt(password, saltHex = null) {
  const enc = new TextEncoder();
  let saltBytes;
  if (saltHex && /^[0-9a-f]+$/i.test(saltHex)) {
    saltBytes = new Uint8Array(saltHex.match(/.{1,2}/g).map((h) => parseInt(h, 16)));
  } else {
    saltBytes = crypto.getRandomValues(new Uint8Array(16));
  }
  const actualSaltHex = Array.from(saltBytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const digestBuf = await crypto.subtle.digest("SHA-256", enc.encode(`${actualSaltHex}:${password}`));
  const hashHex = Array.from(new Uint8Array(digestBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return { saltHex: actualSaltHex, hashHex };
}

function generateSessionToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function extractBearerToken(request) {
  const authHeader = request.headers.get("Authorization") || "";
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (match) return match[1].trim();
  return (request.headers.get("X-Auth-Token") || request.headers.get("X-Token") || "").trim();
}

async function ensureUsersTotalDepositedColumn(env) {
  if (!hasDb(env)) return;
  try {
    await env.DB.prepare("ALTER TABLE users ADD COLUMN total_deposited INTEGER NOT NULL DEFAULT 0").run();
  } catch {}
}

async function ensureAuthTables(env) {
  if (!hasDb(env)) return;
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      email TEXT,
      password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      balance INTEGER NOT NULL DEFAULT 0,
      total_deposited INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `).run();
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS user_sessions (
      token TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      email TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    )
  `).run();
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS wallet_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL,
      delta INTEGER NOT NULL,
      balance_after INTEGER NOT NULL,
      kind TEXT NOT NULL DEFAULT 'adjust',
      note TEXT,
      ref_code TEXT,
      created_at TEXT NOT NULL
    )
  `).run();
}

async function findUserByIdentifier(env, identifier) {
  const clean = String(identifier || "").trim();
  if (!clean) return null;
  const lower = clean.toLowerCase();

  if (hasDb(env)) {
    await ensureAuthTables(env);
    await ensureUsersTotalDepositedColumn(env);
    const row = await env.DB.prepare(
      "SELECT id, username, email, password_hash, password_salt, balance, COALESCE(total_deposited, 0) AS total_deposited, created_at, updated_at FROM users WHERE lower(username) = ?1 OR lower(email) = ?1 LIMIT 1"
    ).bind(lower).first();
    if (row) return row;
  }

  if (!hasDb(env)) {
    const byUser = await safeKvGet(env, `user:u:${lower}`, "json");
    if (byUser) return byUser;
    const mappedUser = await safeKvGet(env, `user:e:${lower}`);
    if (mappedUser) {
      const byEmailUser = await safeKvGet(env, `user:u:${String(mappedUser).toLowerCase()}`, "json");
      if (byEmailUser) return byEmailUser;
    }
  }

  for (const u of getMemoryAuthStore().users.values()) {
    if (u.username.toLowerCase() === lower || (u.email && u.email.toLowerCase() === lower)) {
      return u;
    }
  }
  return null;
}

async function saveUserRecord(env, userRec, isUpdate = false) {
  const lowerU = String(userRec.username).toLowerCase();
  const lowerE = userRec.email ? String(userRec.email).toLowerCase() : "";

  if (hasDb(env)) {
    await ensureAuthTables(env);
    await ensureUsersTotalDepositedColumn(env);
    const safeDep = Math.max(0, Math.round(Number(userRec.total_deposited || 0)));
    if (isUpdate) {
      await env.DB.prepare(
        "UPDATE users SET email = COALESCE(?1, email), password_hash = ?2, password_salt = ?3, balance = ?4, total_deposited = MAX(COALESCE(total_deposited, 0), ?5), updated_at = ?6 WHERE lower(username) = ?7"
      ).bind(userRec.email || null, userRec.password_hash, userRec.password_salt, Math.max(0, Number(userRec.balance || 0)), safeDep, userRec.updated_at, lowerU).run();
    } else {
      await env.DB.prepare(
        "INSERT INTO users (username, email, password_hash, password_salt, balance, total_deposited, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)"
      ).bind(userRec.username, userRec.email || null, userRec.password_hash, userRec.password_salt, Number(userRec.balance || 0), safeDep, userRec.created_at, userRec.updated_at).run();
    }
  }

  if (!hasDb(env)) {
    await safeKvPut(env, `user:u:${lowerU}`, JSON.stringify(userRec));
    if (lowerE) await safeKvPut(env, `user:e:${lowerE}`, userRec.username);
  }
  getMemoryAuthStore().users.set(lowerU, userRec);
}

async function createAndSaveSession(env, username, email) {
  const token = generateSessionToken();
  const now = new Date();
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const sessionObj = { token, username, email: email || "", created_at: createdAt, expires_at: expiresAt };

  if (hasDb(env)) {
    await ensureAuthTables(env);
    await env.DB.prepare(
      "INSERT INTO user_sessions (token, username, email, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)"
    ).bind(token, username, email || null, createdAt, expiresAt).run();
  }

  if (!hasDb(env)) {
    await safeKvPut(env, `sess:${token}`, JSON.stringify(sessionObj), { expirationTtl: 7 * 24 * 3600 });
  }
  getMemoryAuthStore().sessions.set(token, sessionObj);
  return sessionObj;
}

async function getSessionFromToken(env, token) {
  if (!token) return null;
  if (hasDb(env)) {
    await ensureAuthTables(env);
    const row = await env.DB.prepare(
      "SELECT token, username, email, created_at, expires_at FROM user_sessions WHERE token = ?1 LIMIT 1"
    ).bind(token).first();
    if (row && new Date(row.expires_at).getTime() > Date.now()) return row;
  }
  if (!hasDb(env)) {
    const kvSess = await safeKvGet(env, `sess:${token}`, "json");
    if (kvSess && new Date(kvSess.expires_at).getTime() > Date.now()) return kvSess;
  }
  const memSess = getMemoryAuthStore().sessions.get(token);
  if (memSess && new Date(memSess.expires_at).getTime() > Date.now()) return memSess;
  return null;
}

async function deleteSessionToken(env, token) {
  if (!token) return;
  if (hasDb(env)) {
    await ensureAuthTables(env);
    await env.DB.prepare("DELETE FROM user_sessions WHERE token = ?1").bind(token).run();
  }
  if (!hasDb(env)) {
    await safeKvDelete(env, `sess:${token}`);
  }
  getMemoryAuthStore().sessions.delete(token);
}

function normalizeAuthPath(pathname) {
  if (pathname === "/api/partner/login" || pathname === "/api/login") return "/api/auth/login";
  if (pathname === "/api/partner/register" || pathname === "/api/register") return "/api/auth/register";
  if (pathname === "/api/partner/me") return "/api/auth/me";
  return pathname;
}

async function handleAuthRoutes(request, env, url, origin) {
  const path = normalizeAuthPath(url.pathname);

  if (path === "/api/auth/register") {
    if (request.method !== "POST") {
      return jsonRes({ status: false, message: "Vui lòng dùng POST /api/auth/register" }, 405, origin);
    }
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);
    const username = String(body.username || "").trim();
    const email = String(body.email || body.gmail || "").trim().toLowerCase();
    const password = String(body.password || "");
    if (!username || username.length < 3 || !/^[a-zA-Z0-9_.-]+$/.test(username)) {
      return jsonRes({ status: false, message: "Tên tài khoản phải từ 3 ký tự trở lên và chỉ gồm chữ, số, _, ., -" }, 400, origin);
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return jsonRes({ status: false, message: "Vui lòng nhập địa chỉ Gmail hợp lệ" }, 400, origin);
    }
    if (password.length < 6) {
      return jsonRes({ status: false, message: "Mật khẩu phải có ít nhất 6 ký tự" }, 400, origin);
    }
    if (await findUserByIdentifier(env, username)) {
      return jsonRes({ status: false, message: "Tên tài khoản đã tồn tại" }, 409, origin);
    }
    if (await findUserByIdentifier(env, email)) {
      return jsonRes({ status: false, message: "Gmail này đã được đăng ký tài khoản khác" }, 409, origin);
    }
    const now = new Date().toISOString();
    const { saltHex, hashHex } = await hashPasswordWithSalt(password);
    const newUser = { username, email, password_hash: hashHex, password_salt: saltHex, balance: 0, total_deposited: 0, created_at: now, updated_at: now };
    await saveUserRecord(env, newUser, false);
    const session = await createAndSaveSession(env, username, email);
    return jsonRes({ status: true, message: "Đăng ký tài khoản thành công", data: { username, email, balance: 0, balance_text: "0 VNĐ", token: session.token } }, 201, origin);
  }

  if (path === "/api/auth/login") {
    if (request.method !== "POST") {
      return jsonRes({ status: false, message: "Route tồn tại, vui lòng gửi POST /api/auth/login với JSON { username, password }" }, 405, origin);
    }
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);
    const identifier = String(body.username || body.email || body.gmail || body.identifier || "").trim();
    const password = String(body.password || "");
    if (!identifier || !password) {
      return jsonRes({ status: false, message: "Vui lòng nhập tài khoản/Gmail và mật khẩu" }, 400, origin);
    }
    const user = await findUserByIdentifier(env, identifier);
    if (!user) return jsonRes({ status: false, message: "Không tìm thấy tài khoản hoặc Gmail này" }, 401, origin);
    const { hashHex } = await hashPasswordWithSalt(password, user.password_salt);
    if (hashHex !== user.password_hash) return jsonRes({ status: false, message: "Mật khẩu không chính xác" }, 401, origin);
    const session = await createAndSaveSession(env, user.username, user.email || "");
    return jsonRes({
      status: true,
      message: "Đăng nhập thành công",
      data: {
        username: user.username,
        email: user.email || "",
        balance: Number(user.balance || 0),
        balance_text: `${Number(user.balance || 0).toLocaleString("vi-VN")} VNĐ`,
        token: session.token
      }
    }, 200, origin);
  }

  if (path === "/api/auth/logout" && request.method === "POST") {
    await deleteSessionToken(env, extractBearerToken(request));
    return jsonRes({ status: true, message: "Đã đăng xuất" }, 200, origin);
  }

  if (path === "/api/auth/me" && request.method === "GET") {
    const sess = await getSessionFromToken(env, extractBearerToken(request));
    if (!sess) return jsonRes({ status: false, message: "Chưa đăng nhập hoặc phiên đã hết hạn" }, 401, origin);
    const user = await findUserByIdentifier(env, sess.username);
    return jsonRes({
      status: true,
      data: {
        logged_in: true,
        username: sess.username,
        email: user?.email || sess.email || "",
        balance: Number(user?.balance || 0),
        balance_text: `${Number(user?.balance || 0).toLocaleString("vi-VN")} VNĐ`,
        total_deposited: Number(user?.total_deposited || 0)
      }
    }, 200, origin);
  }

  if ((path === "/api/auth/forgot-password" || path === "/api/auth/reset-password") && request.method === "POST") {
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);
    const identifier = String(body.identifier || body.username || body.email || body.gmail || "").trim();
    const newPassword = String(body.new_password || body.password || "");
    if (!identifier) return jsonRes({ status: false, message: "Vui lòng nhập tên tài khoản hoặc Gmail" }, 400, origin);
    const user = await findUserByIdentifier(env, identifier);
    if (!user) return jsonRes({ status: false, message: "Không tìm thấy tài khoản khớp với thông tin đã nhập" }, 404, origin);
    if (newPassword) {
      if (newPassword.length < 6) return jsonRes({ status: false, message: "Mật khẩu mới phải có ít nhất 6 ký tự" }, 400, origin);
      const { saltHex, hashHex } = await hashPasswordWithSalt(newPassword);
      await saveUserRecord(env, { ...user, password_hash: hashHex, password_salt: saltHex, updated_at: new Date().toISOString() }, true);
      return jsonRes({ status: true, message: `Đã đặt lại mật khẩu mới cho tài khoản @${user.username}. Bạn có thể đăng nhập ngay bây giờ.` }, 200, origin);
    }
    return jsonRes({ status: true, message: `Đã tìm thấy tài khoản @${user.username} (${user.email || "chưa có Gmail"}). Nhập MẬT KHẨU MỚI và bấm nút để đặt lại mật khẩu ngay.` }, 200, origin);
  }

  return null;
}

export default {
  async fetch(request, env) {
    const reqOrigin = request.headers.get("Origin");
    const origin = reqOrigin || "*";
    if (request.headers.get("X-Miyano-Hop") === "1") {
      return jsonRes({ status: false, message: "Loop detected" }, 508, origin);
    }
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    try {
      const url = new URL(request.url);
      if (url.pathname === "/api/health") {
        return jsonRes({
          status: true,
          version: "3.5.4",
          message: "Worker sẵn sàng",
          hostingWorkerUrl: getHostingWorkerUrl(env),
          min_plus_robux: MIN_PLUS_ROBUX,
          min_120h_robux: MIN_120H_ROBUX,
          hasApiKey: Boolean(env && env.SHOULDCARE_API_KEY),
          hasWebhookSecret: Boolean(env && env.WEBHOOK_SECRET),
          hasSepayKey: Boolean(getSepayApiKey(env)),
          hasApibankToken: Boolean(getApibankToken(env)),
          hasD1: hasDb(env),
          hasKv: hasKv(env)
        }, 200, origin);
      }

      if (
        url.pathname.startsWith("/api/auth/") ||
        url.pathname === "/api/partner/login" ||
        url.pathname === "/api/partner/register" ||
        url.pathname === "/api/partner/me" ||
        url.pathname === "/api/login" ||
        url.pathname === "/api/register"
      ) {
        const authRes = await handleAuthRoutes(request, env, url, origin);
        if (authRes) return authRes;
      }

      return jsonRes({ status: false, message: "Route không tồn tại", path: url.pathname }, 404, origin);
    } catch (err) {
      return jsonRes({
        status: false,
        message: `Lỗi máy chủ Worker: ${err && err.message ? err.message : "Unknown error"}`
      }, 500, origin);
    }
  },

  async scheduled(event, env, ctx) {
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(Promise.resolve({ cron: event?.cron || "*/3 * * * *", ok: true }));
    }
  }
};
