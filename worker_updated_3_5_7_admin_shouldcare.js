/**
 * Shop Miyano - Cloudflare Worker (worker_updated_3_5_7_admin_shouldcare.js)
 * Updated from worker_updated_3_5_6_shouldcare.js:
 * - Added full Admin APIs:
 *   * GET  /api/admin/users
 *   * POST /api/admin/wallet/adjust
 *   * GET  /api/admin/wallet/history?username=...
 *   * GET  /api/admin/orders?limit=500&sync=1
 *   * GET  /api/admin/user-purchases?username=...
 *   * GET  /api/admin/partner/me
 *   * GET  /api/admin/partner/orders?limit=500&sync=1
 *   * GET  /api/admin/cards
 *   * POST /api/admin/cards/approve | /reject | /review
 * - Added shouldcare_cards D1 table + atomic wallet credit on card approval
 * - Added order status sync from ShouldCare partner API (/orders/status) + raw response/note/image extraction
 * - Preserved D1-first auth, min 50/70 Robux rules, ShouldCare-only (no Atlantis)
 */
const API_BASE = "https://shopshouldcare.com/api/v1";
const DEFAULT_HOSTING_WORKER_URL = "https://hosting.nguyengiabinh136.workers.dev";

// Shop Miyano minimum order rules:
// - Robux 120h: tối thiểu 70 Robux
// - Robux giao liền (instant): tối thiểu 65 Robux (API Plus proxy: 50)
const MIN_120H_ROBUX = 70;
const MIN_PLUS_ROBUX = 50;

const DEFAULT_APIBANK_TOKEN = "v3_DOlrLEJWU7eN6pg43Z3n4dx0tU0iZB4BwAcxvZocLUc1bWjlW8gKV6wQGg63Fyyt";
const DEFAULT_APIBANK_HISTORY_URL = "https://apibank.com.vn/v3/mbbank/transhistory/v3_DOlrLEJWU7eN6pg43Z3n4dx0tU0iZB4BwAcxvZocLUc1bWjlW8gKV6wQGg63Fyyt";
const DEFAULT_SEPAY_API_KEY = "S268HCLGDTNUDMYIFVVXKQOO7YTQAHWPI0QKBK40JPEL9TIVGF3PANDHB3ZU1ZFW";

function getHostingWorkerUrl(env) {
  const fromEnv = String((env && (env.HOSTING_WORKER_URL || env.WORKER_HOST_URL)) || "").trim();
  return (fromEnv || DEFAULT_HOSTING_WORKER_URL).replace(/\/\/+$/, "");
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
  if (!globalThis.__miyanoMemoryCards) {
    globalThis.__miyanoMemoryCards = [];
  }
  return {
    users: globalThis.__miyanoMemoryUsers,
    sessions: globalThis.__miyanoMemorySessions,
    cards: globalThis.__miyanoMemoryCards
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

async function ensureCardsTable(env) {
  if (!hasDb(env)) return;
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS shouldcare_cards (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      telco TEXT NOT NULL,
      amount INTEGER NOT NULL,
      fee_rate REAL NOT NULL DEFAULT 0,
      fee_amount INTEGER NOT NULL DEFAULT 0,
      receive_amount INTEGER NOT NULL DEFAULT 0,
      serial TEXT NOT NULL,
      code TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      credited INTEGER NOT NULL DEFAULT 0,
      admin_note TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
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

// ============================================================================
// ShouldCare Store Partner API v1 Proxy & Wallet Order Helpers (No Atlantis)
// ============================================================================
function getShouldCareApiKey(env) {
  return String((env && (env.SHOULDCARE_API_KEY || env.PARTNER_API_KEY)) || "").trim();
}

function shouldcareHeaders(env, withJson = false) {
  const key = getShouldCareApiKey(env);
  const h = { "Accept": "application/json" };
  if (key) h["Authorization"] = `Bearer ${key}`;
  if (withJson) h["Content-Type"] = "application/json";
  return h;
}

async function callShouldCare(env, pathWithQuery, { method = "GET", body = null } = {}) {
  const targetUrl = `${API_BASE}${pathWithQuery.startsWith("/") ? "" : "/"}${pathWithQuery}`;
  const init = {
    method,
    headers: shouldcareHeaders(env, body !== null && body !== undefined)
  };
  if (body !== null && body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const resp = await fetch(targetUrl, init);
  const text = await resp.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  return { ok: resp.ok, status: resp.status, data: parsed };
}

function normalizeOrderPath(pathname) {
  const map = {
    "/api/rates": "/api/shouldcare/rates",
    "/api/stock": "/api/shouldcare/stock",
    "/api/stock/detailed": "/api/shouldcare/stock/detailed",
    "/api/roblox/user": "/api/shouldcare/roblox/user",
    "/api/roblox/gamepasses": "/api/shouldcare/roblox/gamepasses",
    "/api/roblox/check-plus": "/api/shouldcare/roblox/check-plus",
    "/api/orders/robux-120h": "/api/shouldcare/orders/robux-120h",
    "/api/orders/robux-plus": "/api/shouldcare/orders/robux-plus",
    "/api/orders/1s": "/api/shouldcare/orders/robux-plus",
    "/api/orders/status": "/api/shouldcare/orders/status",
    "/api/orders/check-status": "/api/shouldcare/orders/check-status",
    "/api/partner/transactions": "/api/shouldcare/partner/transactions",
    "/api/partner/rates": "/api/shouldcare/partner/rates"
  };
  return map[pathname] || pathname;
}

async function ensureOrdersTable(env) {
  if (!hasDb(env)) return;
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS shouldcare_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL,
      roblox_username TEXT NOT NULL,
      service_type TEXT NOT NULL,
      robux_amount INTEGER NOT NULL,
      price_vnd INTEGER NOT NULL,
      supplier TEXT NOT NULL DEFAULT '1',
      order_code TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      partner_note TEXT,
      done_image TEXT,
      raw_response TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `).run();
  try { await env.DB.prepare("ALTER TABLE shouldcare_orders ADD COLUMN partner_note TEXT").run(); } catch {}
  try { await env.DB.prepare("ALTER TABLE shouldcare_orders ADD COLUMN done_image TEXT").run(); } catch {}
}

async function adjustUserBalanceAtomic(env, username, delta, kind, note, refCode = "") {
  const lowerU = String(username || "").toLowerCase();
  const deltaInt = Math.round(Number(delta || 0));
  const now = new Date().toISOString();

  if (hasDb(env)) {
    await ensureAuthTables(env);
    await ensureUsersTotalDepositedColumn(env);
    if (deltaInt < 0) {
      const need = Math.abs(deltaInt);
      const upd = await env.DB.prepare(
        "UPDATE users SET balance = balance - ?1, updated_at = ?2 WHERE lower(username) = ?3 AND balance >= ?1"
      ).bind(need, now, lowerU).run();
      if (!upd || !upd.meta || Number(upd.meta.changes || 0) === 0) {
        return { ok: false, error: "Số dư không đủ để thanh toán đơn hàng" };
      }
    } else if (deltaInt > 0) {
      const addDep = (kind === "card_approve" || kind === "deposit" || kind === "topup") ? deltaInt : 0;
      await env.DB.prepare(
        "UPDATE users SET balance = balance + ?1, total_deposited = COALESCE(total_deposited, 0) + ?2, updated_at = ?3 WHERE lower(username) = ?4"
      ).bind(deltaInt, addDep, now, lowerU).run();
    }
    const row = await env.DB.prepare(
      "SELECT balance FROM users WHERE lower(username) = ?1 LIMIT 1"
    ).bind(lowerU).first();
    const balanceAfter = Number(row?.balance || 0);
    await env.DB.prepare(
      "INSERT INTO wallet_transactions (username, delta, balance_after, kind, note, ref_code, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"
    ).bind(username, deltaInt, balanceAfter, kind, note || "", refCode || "", now).run();
    return { ok: true, balance_after: balanceAfter };
  }

  const user = await findUserByIdentifier(env, username);
  if (!user) return { ok: false, error: "Không tìm thấy tài khoản" };
  const current = Number(user.balance || 0);
  if (deltaInt < 0 && current < Math.abs(deltaInt)) {
    return { ok: false, error: "Số dư không đủ để thanh toán đơn hàng" };
  }
  const nextBal = Math.max(0, current + deltaInt);
  const updatedUser = { ...user, balance: nextBal, updated_at: now };
  await saveUserRecord(env, updatedUser, true);
  return { ok: true, balance_after: nextBal };
}

function extractOrderCode(payload) {
  if (!payload || typeof payload !== "object") return "";
  return String(
    payload.order_code ||
    payload.code ||
    payload.order_id ||
    payload.data?.order_code ||
    payload.data?.code ||
    payload.data?.order_id ||
    ""
  ).trim();
}

function extractPartnerMeta(payload) {
  const obj = payload && typeof payload === "object" ? payload : {};
  const data = obj.data && typeof obj.data === "object" ? obj.data : {};
  const status = String(data.status || obj.status || "").trim();
  const note = String(
    data.note || data.message || data.reason || data.delivery_content ||
    obj.note || obj.message || obj.delivery_content || ""
  ).trim();
  const image = String(
    data.done_image || data.doneImage || data.image_url || data.proof_url ||
    obj.done_image || obj.doneImage || obj.image_url || obj.proof_url || ""
  ).trim();
  return { status, note, image };
}

async function listAllUsersAdmin(env) {
  if (hasDb(env)) {
    await ensureAuthTables(env);
    await ensureUsersTotalDepositedColumn(env);
    const res = await env.DB.prepare(
      "SELECT id, username, email, balance, COALESCE(total_deposited, 0) AS total_deposited, created_at, updated_at FROM users ORDER BY id DESC LIMIT 500"
    ).all();
    return Array.isArray(res?.results) ? res.results : [];
  }
  return Array.from(getMemoryAuthStore().users.values()).map((u, idx) => ({
    id: u.id || idx + 1,
    username: u.username,
    email: u.email || "",
    balance: Number(u.balance || 0),
    total_deposited: Number(u.total_deposited || 0),
    created_at: u.created_at || "",
    updated_at: u.updated_at || ""
  }));
}

async function listWalletHistoryAdmin(env, username = "") {
  if (!hasDb(env)) return [];
  await ensureAuthTables(env);
  const clean = String(username || "").replace(/^@+/, "").trim().toLowerCase();
  if (clean) {
    const res = await env.DB.prepare(
      "SELECT id, username, delta, balance_after, kind, note, ref_code, created_at FROM wallet_transactions WHERE lower(username) = ?1 ORDER BY id DESC LIMIT 200"
    ).bind(clean).all();
    return Array.isArray(res?.results) ? res.results : [];
  }
  const res = await env.DB.prepare(
    "SELECT id, username, delta, balance_after, kind, note, ref_code, created_at FROM wallet_transactions ORDER BY id DESC LIMIT 200"
  ).all();
  return Array.isArray(res?.results) ? res.results : [];
}

async function listOrdersAdmin(env, username = "", limit = 500) {
  if (!hasDb(env)) return [];
  await ensureOrdersTable(env);
  const safeLimit = Math.min(500, Math.max(1, Number(limit) || 500));
  const clean = String(username || "").replace(/^@+/, "").trim().toLowerCase();
  let rows = [];
  if (clean) {
    const res = await env.DB.prepare(
      "SELECT * FROM shouldcare_orders WHERE lower(username) = ?1 OR lower(roblox_username) = ?1 ORDER BY id DESC LIMIT ?2"
    ).bind(clean, safeLimit).all();
    rows = Array.isArray(res?.results) ? res.results : [];
  } else {
    const res = await env.DB.prepare(
      "SELECT * FROM shouldcare_orders ORDER BY id DESC LIMIT ?1"
    ).bind(safeLimit).all();
    rows = Array.isArray(res?.results) ? res.results : [];
  }

  return rows.map((r) => ({
    id: r.id,
    web_username: r.username,
    account_username: r.username,
    username: r.roblox_username,
    roblox_username: r.roblox_username,
    order_type: r.service_type === "120h" ? "robux-120h" : "robux-plus",
    service_type: r.service_type,
    robux_amount: Number(r.robux_amount || 0),
    price_vnd: Number(r.price_vnd || 0),
    shop_price_vnd: Number(r.price_vnd || 0),
    supplier: r.supplier || "1",
    supplier_label: `ShouldCare #${r.supplier || "1"}`,
    order_code: r.order_code || "",
    partner_order_code: r.order_code || "",
    status: r.status || "pending",
    partner_note: r.partner_note || "",
    done_image: r.done_image || "",
    created_at: r.created_at,
    updated_at: r.updated_at,
    _from_partner: Boolean(r.order_code)
  }));
}

async function syncOrderStatusWithShouldCare(env, orderCode) {
  const code = String(orderCode || "").trim();
  if (!code || !getShouldCareApiKey(env)) return null;
  const scRes = await callShouldCare(env, `/orders/status?order_code=${encodeURIComponent(code)}`);
  if (!scRes.ok || !scRes.data) return null;
  const meta = extractPartnerMeta(scRes.data);
  if (hasDb(env)) {
    await ensureOrdersTable(env);
    const now = new Date().toISOString();
    await env.DB.prepare(
      "UPDATE shouldcare_orders SET status = COALESCE(NULLIF(?1, ''), status), partner_note = COALESCE(NULLIF(?2, ''), partner_note), done_image = COALESCE(NULLIF(?3, ''), done_image), raw_response = ?4, updated_at = ?5 WHERE order_code = ?6"
    ).bind(meta.status, meta.note, meta.image, JSON.stringify(scRes.data).slice(0, 4000), now, code).run();
  }
  return { order_code: code, ...meta, raw: scRes.data };
}

async function listCardsAdmin(env) {
  if (hasDb(env)) {
    await ensureCardsTable(env);
    const res = await env.DB.prepare("SELECT * FROM shouldcare_cards ORDER BY created_at DESC LIMIT 300").all();
    return Array.isArray(res?.results) ? res.results : [];
  }
  return getMemoryAuthStore().cards || [];
}

async function handleAdminRoutes(request, env, url, origin) {
  const path = url.pathname;
  if (!path.startsWith("/api/admin/")) return null;

  if (path === "/api/admin/users" && request.method === "GET") {
    const users = await listAllUsersAdmin(env);
    return jsonRes({ status: true, users, data: { users } }, 200, origin);
  }

  if (path === "/api/admin/wallet/adjust" && request.method === "POST") {
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);
    const username = String(body.username || "").replace(/^@+/, "").trim();
    const delta = Math.round(Number(body.delta ?? body.amount ?? 0));
    const reason = String(body.reason || body.note || "Admin điều chỉnh ví thủ công").trim();
    if (!username || !Number.isFinite(delta) || delta === 0) {
      return jsonRes({ status: false, message: "Thiếu username hoặc số tiền delta khác 0" }, 400, origin);
    }
    const existing = await findUserByIdentifier(env, username);
    if (!existing) {
      return jsonRes({ status: false, message: `Không tìm thấy tài khoản @${username}` }, 404, origin);
    }
    const adj = await adjustUserBalanceAtomic(env, existing.username, delta, "admin_adjust", reason, "");
    if (!adj.ok) return jsonRes({ status: false, message: adj.error }, 400, origin);
    return jsonRes({
      status: true,
      message: `Đã cập nhật ví @${existing.username} (${delta >= 0 ? "+" : ""}${delta}đ)`,
      data: { username: existing.username, delta, balance: adj.balance_after }
    }, 200, origin);
  }

  if (path === "/api/admin/wallet/history" && request.method === "GET") {
    const username = url.searchParams.get("username") || "";
    const txs = await listWalletHistoryAdmin(env, username);
    return jsonRes({ status: true, transactions: txs, data: { transactions: txs } }, 200, origin);
  }

  if (path === "/api/admin/user-purchases" && request.method === "GET") {
    const username = String(url.searchParams.get("username") || "").replace(/^@+/, "").trim();
    if (!username) return jsonRes({ status: false, message: "Thiếu username" }, 400, origin);
    const [orders, transactions] = await Promise.all([
      listOrdersAdmin(env, username, 200),
      listWalletHistoryAdmin(env, username)
    ]);
    const user = await findUserByIdentifier(env, username);
    return jsonRes({
      status: true,
      data: {
        username: user?.username || username,
        balance: Number(user?.balance || 0),
        total_deposited: Number(user?.total_deposited || 0),
        orders,
        transactions
      }
    }, 200, origin);
  }

  if ((path === "/api/admin/orders" || path === "/api/admin/partner/orders") && request.method === "GET") {
    const username = url.searchParams.get("username") || "";
    const limit = Number(url.searchParams.get("limit") || 500);
    const forceSync = url.searchParams.get("sync") === "1";
    let orders = await listOrdersAdmin(env, username, limit);
    if (forceSync && orders.length) {
      const targets = orders.filter((o) => o.order_code && !/^(completed|done|failed|cancelled|refunded)$/i.test(String(o.status || ""))).slice(0, 15);
      await Promise.allSettled(targets.map((o) => syncOrderStatusWithShouldCare(env, o.order_code)));
      orders = await listOrdersAdmin(env, username, limit);
    }
    return jsonRes({ status: true, orders, data: { orders } }, 200, origin);
  }

  if (path === "/api/admin/partner/me" && request.method === "GET") {
    if (!getShouldCareApiKey(env)) {
      return jsonRes({ status: true, data: { provider: "shouldcare", connected: false, balance: 0 } }, 200, origin);
    }
    const res = await callShouldCare(env, "/partner/me");
    return jsonRes({
      status: true,
      data: {
        provider: "shouldcare",
        connected: res.ok,
        ...(res.data && typeof res.data === "object" ? (res.data.data || res.data) : {})
      }
    }, 200, origin);
  }

  if (path === "/api/admin/cards" && request.method === "GET") {
    const cards = await listCardsAdmin(env);
    return jsonRes({ status: true, cards, data: { cards } }, 200, origin);
  }

  if (
    (path === "/api/admin/cards/approve" || path === "/api/admin/cards/reject" || path === "/api/admin/cards/review") &&
    request.method === "POST"
  ) {
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);
    const cardId = String(body.id || body.card_id || "").trim();
    const action = path.endsWith("/reject") ? "reject" : (path.endsWith("/approve") ? "approve" : String(body.action || "approve").toLowerCase());
    const isApprove = action === "approve";
    const username = String(body.username || "").replace(/^@+/, "").trim();
    const creditAmount = Math.max(0, Math.round(Number(body.credit_amount ?? body.amount ?? 0)));
    const now = new Date().toISOString();

    let credited = false;
    if (hasDb(env)) {
      await ensureCardsTable(env);
      const existingCard = cardId
        ? await env.DB.prepare("SELECT * FROM shouldcare_cards WHERE id = ?1 LIMIT 1").bind(cardId).first()
        : null;
      const targetUser = existingCard?.username || username;
      const targetAmount = Number(existingCard?.receive_amount || creditAmount || 0);
      const alreadyCredited = Number(existingCard?.credited || 0) === 1;

      if (isApprove && targetUser && targetAmount > 0 && !alreadyCredited) {
        const adj = await adjustUserBalanceAtomic(env, targetUser, targetAmount, "card_approve", `Duyệt thẻ cào #${cardId || "NEW"}`, cardId);
        credited = adj.ok;
      }

      if (cardId) {
        await env.DB.prepare(
          "UPDATE shouldcare_cards SET status = ?1, credited = CASE WHEN ?2 = 1 THEN 1 ELSE credited END, updated_at = ?3 WHERE id = ?4"
        ).bind(isApprove ? "approved" : "rejected", credited ? 1 : 0, now, cardId).run();
      }
    }

    return jsonRes({
      status: true,
      credited,
      balance_updated: credited,
      status_updated: isApprove ? "approved" : "rejected"
    }, 200, origin);
  }

  return jsonRes({ status: false, message: "Route Admin không tồn tại", path }, 404, origin);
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
          version: "3.5.7-admin-shouldcare",
          message: "Worker sẵn sàng",
          hostingWorkerUrl: getHostingWorkerUrl(env),
          min_plus_robux: MIN_PLUS_ROBUX,
          min_120h_robux: MIN_120H_ROBUX,
          hasApiKey: Boolean(env && env.SHOULDCARE_API_KEY),
          hasWebhookSecret: Boolean(env && env.WEBHOOK_SECRET),
          hasSepayKey: Boolean(getSepayApiKey(env)),
          hasApibankToken: Boolean(getApibankToken(env)),
          hasD1: hasDb(env),
          hasKv: hasKv(env),
          provider: "shouldcare"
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

      if (url.pathname.startsWith("/api/admin/")) {
        const adminRes = await handleAdminRoutes(request, env, url, origin);
        if (adminRes) return adminRes;
      }

      const scRes = await handleShouldCareRoutes(request, env, url, origin);
      if (scRes) return scRes;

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
