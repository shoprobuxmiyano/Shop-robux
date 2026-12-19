/**
 * Shop Miyano - Cloudflare Worker (worker-v4_3_4.js)
 * Integrated from worker-v4_3_3.js + D1/KV order persistence routes:
 * - POST /api/orders/create (save order to D1 shouldcare_orders + KV + memory)
 * - GET  /api/orders/me     (load user orders from D1/KV)
 * - Added X-Owner-Username to CORS headers
 */
const API_BASE = "https://shopshouldcare.com/api/v1";
const DEFAULT_HOSTING_WORKER_URL = "https://hosting.nguyengiabinh136.workers.dev";

const MIN_120H_ROBUX = 70;
const MIN_PLUS_ROBUX = 50;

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
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Auth-Token, X-Token, X-Idempotency-Key, Idempotency-Key, X-Signature, X-Api-Key, X-Apibank-Token, X-Sepay-Api-Key, X-Owner-Username, X-Admin-Key",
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
  } catch {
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

function getMemoryAuthStore() {
  if (!globalThis.__miyanoMemoryUsers) globalThis.__miyanoMemoryUsers = new Map();
  if (!globalThis.__miyanoMemorySessions) globalThis.__miyanoMemorySessions = new Map();
  if (!globalThis.__miyanoMemoryCards) globalThis.__miyanoMemoryCards = [];
  if (!globalThis.__miyanoMemoryOrders) globalThis.__miyanoMemoryOrders = [];
  return {
    users: globalThis.__miyanoMemoryUsers,
    sessions: globalThis.__miyanoMemorySessions,
    cards: globalThis.__miyanoMemoryCards,
    orders: globalThis.__miyanoMemoryOrders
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
  const actualSaltHex = Array.from(saltBytes).map((b) => b.toString(16).padStart(2, "0")).join("");
  const digestBuf = await crypto.subtle.digest("SHA-256", enc.encode(`${actualSaltHex}:${password}`));
  const hashHex = Array.from(new Uint8Array(digestBuf)).map((b) => b.toString(16).padStart(2, "0")).join("");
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

async function ensureRefundTable(env) {
  if (!hasDb(env)) return;
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS order_refunds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL UNIQUE,
      username TEXT NOT NULL,
      amount INTEGER NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      reason TEXT,
      source TEXT,
      balance_after INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )
  `).run();
}

async function ensureSepayTable(env) {
  if (!hasDb(env)) return;
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS sepay_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sepay_tx_id TEXT UNIQUE,
      reference_code TEXT,
      gateway TEXT,
      content TEXT,
      transfer_amount INTEGER NOT NULL DEFAULT 0,
      credited_amount INTEGER NOT NULL DEFAULT 0,
      matched_username TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      raw_payload TEXT,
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
  if (path === "/api/auth/register" && request.method === "POST") {
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);
    const username = String(body.username || "").trim();
    const email = String(body.email || body.gmail || "").trim().toLowerCase();
    const password = String(body.password || "");
    if (!username || username.length < 3 || !/^[a-zA-Z0-9_.-]+$/.test(username)) {
      return jsonRes({ status: false, message: "Tên tài khoản không hợp lệ" }, 400, origin);
    }
    if (await findUserByIdentifier(env, username)) {
      return jsonRes({ status: false, message: "Tên tài khoản đã tồn tại" }, 409, origin);
    }
    const now = new Date().toISOString();
    const { saltHex, hashHex } = await hashPasswordWithSalt(password);
    const newUser = { username, email, password_hash: hashHex, password_salt: saltHex, balance: 0, total_deposited: 0, created_at: now, updated_at: now };
    await saveUserRecord(env, newUser, false);
    const session = await createAndSaveSession(env, username, email);
    return jsonRes({ status: true, message: "Đăng ký thành công", data: { username, email, balance: 0, balance_text: "0 VNĐ", token: session.token } }, 201, origin);
  }
  if (path === "/api/auth/login" && request.method === "POST") {
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);
    const identifier = String(body.username || body.email || body.identifier || "").trim();
    const password = String(body.password || "");
    const user = await findUserByIdentifier(env, identifier);
    if (!user) return jsonRes({ status: false, message: "Không tìm thấy tài khoản" }, 401, origin);
    const { hashHex } = await hashPasswordWithSalt(password, user.password_salt);
    if (hashHex !== user.password_hash) return jsonRes({ status: false, message: "Mật khẩu không chính xác" }, 401, origin);
    const session = await createAndSaveSession(env, user.username, user.email || "");
    return jsonRes({ status: true, message: "Đăng nhập thành công", data: { username: user.username, email: user.email || "", balance: Number(user.balance || 0), balance_text: `${Number(user.balance || 0).toLocaleString("vi-VN")} VNĐ`, token: session.token } }, 200, origin);
  }
  if (path === "/api/auth/logout" && request.method === "POST") {
    await deleteSessionToken(env, extractBearerToken(request));
    return jsonRes({ status: true, message: "Đã đăng xuất" }, 200, origin);
  }
  if (path === "/api/auth/me" && request.method === "GET") {
    const sess = await getSessionFromToken(env, extractBearerToken(request));
    if (!sess) return jsonRes({ status: false, message: "Chưa đăng nhập" }, 401, origin);
    const user = await findUserByIdentifier(env, sess.username);
    return jsonRes({ status: true, data: { logged_in: true, username: sess.username, email: user?.email || "", balance: Number(user?.balance || 0), balance_text: `${Number(user?.balance || 0).toLocaleString("vi-VN")} VNĐ`, total_deposited: Number(user?.total_deposited || 0) } }, 200, origin);
  }
  return null;
}

function getShouldCareApiKey(env) {
  return String((env && (env.SHOULDCARE_API_KEY || env.PARTNER_API_KEY)) || "").trim();
}

function shouldcareHeaders(env, withJson = false) {
  const key = getShouldCareApiKey(env);
  const h = { "Accept": "application/json" };
  if (key) {
    h["Authorization"] = `Bearer ${key}`;
    h["X-Api-Key"] = key;
  }
  if (withJson) h["Content-Type"] = "application/json";
  return h;
}

async function callShouldCare(env, pathWithQuery, { method = "GET", body = null } = {}) {
  const targetUrl = `${API_BASE}${pathWithQuery.startsWith("/") ? "" : "/"}${pathWithQuery}`;
  const init = { method, headers: shouldcareHeaders(env, body !== null && body !== undefined) };
  if (body !== null && body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
  const resp = await fetch(targetUrl, init);
  const text = await resp.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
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
}

function parseTimestampSafe(val) {
  if (!val) return 0;
  const iso = Date.parse(String(val));
  if (!Number.isNaN(iso)) return iso;
  const m = String(val).match(/(\d{1,2}):(\d{2})(?::(\d{2}))?\s+(\d{1,2})[-/](\d{1,2})(?:[-/](\d{2,4}))?/);
  if (m) {
    const year = m[6] ? (m[6].length === 2 ? 2000 + Number(m[6]) : Number(m[6])) : new Date().getUTCFullYear();
    return Date.UTC(year, Number(m[5]) - 1, Number(m[4]), Number(m[1]), Number(m[2]), Number(m[3] || 0));
  }
  return 0;
}

function normalizeOrderRowForAdmin(row) {
  if (!row || typeof row !== "object") return null;
  const orderCode = String(row.order_code || row.partner_order_code || row.code || "").trim();
  const partnerOrderCode = String(row.partner_order_code || orderCode).trim();
  const webUser = String(row.web_username || row.account_username || row.owner_username || row.username || "guest").trim();
  const robloxUser = String(row.roblox_username || row.roblox || row.player || row.username || "-").trim();
  const serviceType = String(row.service_type || row.order_type || row.type || "robux").trim();
  const robuxAmount = Number(row.robux_amount ?? row.robux ?? row.amount ?? 0);
  const priceVnd = Math.round(Number(row.shop_price_vnd ?? row.price_vnd ?? row.total_vnd ?? 0));
  return {
    id: row.id ?? orderCode,
    order_code: orderCode || (row.id ? String(row.id) : ""),
    partner_order_code: partnerOrderCode || "",
    username: robloxUser,
    web_username: webUser,
    account_username: webUser,
    roblox_username: robloxUser,
    service_type: serviceType,
    order_type: serviceType,
    robux_amount: robuxAmount,
    price_vnd: priceVnd,
    shop_price_vnd: priceVnd,
    supplier: String(row.supplier || "1"),
    status: String(row.status || "pending"),
    refunded: Number(row.refunded || 0),
    partner_note: String(row.partner_note || row.note || row.message || ""),
    done_image: String(row.done_image || row.proof_image || row.image || ""),
    created_at: row.created_at || row.createdAt || new Date().toISOString(),
    updated_at: row.updated_at || row.updatedAt || row.created_at || new Date().toISOString()
  };
}


async function ensureShopWalletOrdersTable(env) {
  if (!hasDb(env)) throw new Error("Cần cấu hình D1 binding DB để xử lý ví an toàn.");
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS shop_wallet_orders (
      order_code TEXT PRIMARY KEY,
      client_request_id TEXT NOT NULL UNIQUE,
      web_username TEXT NOT NULL,
      roblox_username TEXT NOT NULL,
      service_type TEXT NOT NULL,
      robux_amount INTEGER NOT NULL,
      price_vnd INTEGER NOT NULL,
      gamepass_id TEXT,
      partner_order_code TEXT,
      status TEXT NOT NULL DEFAULT 'processing',
      partner_note TEXT,
      done_image TEXT,
      refunded INTEGER NOT NULL DEFAULT 0,
      raw_response TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `).run();
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS shop_order_refunds (
      order_id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      amount INTEGER NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      reason TEXT,
      balance_after INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )
  `).run();
}

function shopStatusIsCompleted(status) {
  return FINAL_NON_REFUND_STATUSES.has(normalizeOrderStatusUpper(status));
}
function shopStatusNeedsRefund(status) {
  const s = normalizeOrderStatusUpper(status);
  return ["CANCELLED","CANCELED","CANCEL","FAILED","FAIL","ERROR","REJECTED","REFUND","REFUNDED","OUT_OF_STOCK","TIMEOUT_FAILED","HỦY","HUỶ","HOÀN TIỀN","THẤT BẠI"].includes(s);
}
function extractPartnerOrderData(payload) {
  const root = payload && typeof payload === "object" ? payload : {};
  let d = root.data && typeof root.data === "object" ? root.data : root;
  if (d.data && typeof d.data === "object") d = d.data;
  if (d.order && typeof d.order === "object") d = d.order;
  return {
    code: String(d.partner_order_code || d.agency_order_code || d.shouldcare_order_id || d.external_id || d.order_code || d.order_id || d.id || "").trim(),
    status: String(d.status || d.state || "processing").trim(),
    note: String(d.partner_note || d.note || d.message || d.error_message || "").trim(),
    image: String(d.done_image || d.proof_image || d.image_url || d.image || "").trim(),
    raw: d
  };
}

async function refundShopWalletOrderAtomic(env, orderCode, reason = "Đại lý hủy/hoàn đơn") {
  await ensureShopWalletOrdersTable(env);
  const code = String(orderCode || "").trim().toUpperCase();
  if (!code) return { ok: false, message: "Thiếu mã đơn" };
  const row = await env.DB.prepare("SELECT * FROM shop_wallet_orders WHERE upper(order_code)=?1 LIMIT 1").bind(code).first();
  if (!row) return { ok: false, message: "Không tìm thấy đơn cần hoàn" };
  if (Number(row.refunded || 0) === 1) {
    const old = await env.DB.prepare("SELECT amount,balance_after,created_at FROM shop_order_refunds WHERE order_id=?1").bind(row.order_code).first();
    return { ok: true, already_refunded: true, amount: Number(old?.amount || row.price_vnd || 0), balance: Number(old?.balance_after || 0) };
  }
  if (shopStatusIsCompleted(row.status)) return { ok: false, message: "Đơn đã hoàn thành, không được tự động hoàn tiền" };

  const now = new Date().toISOString();
  const idem = `SHOP_REFUND_${row.order_code}`;
  try {
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO shop_order_refunds (order_id, username, amount, idempotency_key, reason, balance_after, created_at)
        SELECT order_code, web_username, price_vnd, ?1, ?2, 0, ?3
        FROM shop_wallet_orders
        WHERE order_code=?4 AND refunded=0
          AND upper(status) NOT IN ('COMPLETED','SUCCESS','DONE','DELIVERED','PAID_DONE','HOÀN THÀNH','THÀNH CÔNG')
      `).bind(idem, reason, now, row.order_code),
      env.DB.prepare(`
        UPDATE users SET balance=balance + ?1, updated_at=?2
        WHERE lower(username)=lower(?3)
          AND EXISTS (SELECT 1 FROM shop_order_refunds WHERE order_id=?4 AND idempotency_key=?5)
      `).bind(Number(row.price_vnd), now, row.web_username, row.order_code, idem),
      env.DB.prepare(`
        UPDATE shop_order_refunds
        SET balance_after=(SELECT balance FROM users WHERE lower(username)=lower(?1) LIMIT 1)
        WHERE order_id=?2 AND idempotency_key=?3
      `).bind(row.web_username, row.order_code, idem),
      env.DB.prepare(`
        INSERT INTO wallet_transactions (username,delta,balance_after,kind,note,ref_code,created_at)
        SELECT u.username, ?1, u.balance, 'refund', ?2, ?3, ?4
        FROM users u
        JOIN shop_order_refunds r ON r.username=u.username
        WHERE r.order_id=?5 AND r.idempotency_key=?6
      `).bind(Number(row.price_vnd), `${reason} (#${row.order_code})`, idem, now, row.order_code, idem),
      env.DB.prepare(`
        UPDATE shop_wallet_orders SET refunded=1,status='refunded',partner_note=?1,updated_at=?2
        WHERE order_code=?3 AND refunded=0
      `).bind(reason, now, row.order_code)
    ]);
  } catch (err) {
    const existing = await env.DB.prepare("SELECT amount,balance_after FROM shop_order_refunds WHERE order_id=?1").bind(row.order_code).first();
    if (existing) return { ok: true, already_refunded: true, amount: Number(existing.amount || 0), balance: Number(existing.balance_after || 0) };
    return { ok: false, message: `Không thể hoàn tiền an toàn: ${err?.message || "lỗi D1"}` };
  }
  const refund = await env.DB.prepare("SELECT amount,balance_after FROM shop_order_refunds WHERE order_id=?1").bind(row.order_code).first();
  const balance = Number(refund?.balance_after || 0);
  return { ok: Boolean(refund), already_refunded: false, amount: Number(refund?.amount || row.price_vnd), balance };
}

async function handleShopWalletOrderRoutes(request, env, url, origin) {
  const path = url.pathname.replace(/\/+$/, "");
  if (path !== "/api/shop/orders/create" && path !== "/api/shop/orders/sync") return null;
  const sess = await getSessionFromToken(env, extractBearerToken(request));
  if (!sess) return jsonRes({ status: false, message: "Phiên đăng nhập không hợp lệ. Vui lòng đăng nhập lại." }, 401, origin);
  if (!hasDb(env)) return jsonRes({ status: false, message: "Shop đang thiếu D1 binding; đã chặn mua để tránh trừ tiền không an toàn." }, 503, origin);
  await ensureAuthTables(env);
  await ensureShopWalletOrdersTable(env);

  if (path === "/api/shop/orders/create" && request.method === "POST") {
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);
    const requestId = String(body.client_request_id || "").trim();
    if (!/^[A-Za-z0-9_-]{12,100}$/.test(requestId)) return jsonRes({ status: false, message: "Thiếu mã yêu cầu mua hàng hợp lệ; vui lòng thử lại." }, 400, origin);

    const previous = await env.DB.prepare("SELECT * FROM shop_wallet_orders WHERE client_request_id=?1 LIMIT 1").bind(requestId).first();
    if (previous) {
      const u = await findUserByIdentifier(env, sess.username);
      return jsonRes({ status: true, duplicate: true, order: previous, balance: Number(u?.balance || 0) }, 200, origin);
    }

    const robloxUsername = String(body.roblox_username || body.username || "").trim();
    const pkg = String(body.package || body.pkg || "").toLowerCase();
    const robux = Math.floor(Number(body.robux_amount ?? body.robux ?? 0));
    const min = pkg === "plus" ? MIN_PLUS_ROBUX : (pkg === "120h" ? MIN_120H_ROBUX : 0);
    const gamepassId = String(body.gamepass_id || "").trim();
    if (!robloxUsername || !min || !Number.isSafeInteger(robux) || robux < min || robux > 1000000) {
      return jsonRes({ status: false, message: "Thông tin đơn hàng không hợp lệ." }, 400, origin);
    }
    if (pkg === "120h" && (!/^\d{1,20}$/.test(gamepassId) || Number(gamepassId) <= 0)) {
      return jsonRes({ status: false, message: "Gamepass ID không hợp lệ." }, 400, origin);
    }
    // Giá được tính lại ở máy chủ; không tin giá do trình duyệt gửi lên.
    const price = Math.round(robux * (pkg === "plus" ? (13000 / 50) : (11000 / 70)));
    if (!Number.isSafeInteger(price) || price <= 0) return jsonRes({ status: false, message: "Giá đơn hàng không hợp lệ." }, 400, origin);

    const orderCode = `MYN-${Date.now().toString(36).toUpperCase()}-${crypto.randomUUID().slice(0,8).toUpperCase()}`;
    const now = new Date().toISOString();
    try {
      // Trừ ví + tạo đơn + ghi sổ giao dịch trong cùng một D1 batch.
      // changes() bảo đảm đơn chỉ được tạo nếu câu UPDATE trừ tiền thực sự thành công.
      await env.DB.batch([
        env.DB.prepare("UPDATE users SET balance=balance-?1,updated_at=?2 WHERE lower(username)=lower(?3) AND balance>=?1")
          .bind(price, now, sess.username),
        env.DB.prepare(`
          INSERT INTO shop_wallet_orders
          (order_code,client_request_id,web_username,roblox_username,service_type,robux_amount,price_vnd,gamepass_id,status,created_at,updated_at)
          SELECT ?1,?2,?3,?4,?5,?6,?7,?8,'processing',?9,?9 WHERE changes()>0
        `).bind(orderCode, requestId, sess.username, robloxUsername, pkg === "plus" ? "robux-plus" : "robux-120h", robux, price, gamepassId || null, now),
        env.DB.prepare(`
          INSERT INTO wallet_transactions (username,delta,balance_after,kind,note,ref_code,created_at)
          SELECT username,?1,balance,'shop_order',?2,?3,?4 FROM users
          WHERE lower(username)=lower(?5)
            AND EXISTS (SELECT 1 FROM shop_wallet_orders WHERE order_code=?3)
        `).bind(-price, `Thanh toán đơn ${orderCode}`, orderCode, now, sess.username)
      ]);
    } catch (err) {
      const duplicate = await env.DB.prepare("SELECT * FROM shop_wallet_orders WHERE client_request_id=?1 LIMIT 1").bind(requestId).first();
      if (duplicate) {
        const u = await findUserByIdentifier(env, sess.username);
        return jsonRes({ status: true, duplicate: true, order: duplicate, balance: Number(u?.balance || 0) }, 200, origin);
      }
      return jsonRes({ status: false, message: "Không thể tạo đơn an toàn. Nếu số dư bị thay đổi, vui lòng tải lại ví trước khi thử lại." }, 500, origin);
    }
    const reservedOrder = await env.DB.prepare("SELECT * FROM shop_wallet_orders WHERE order_code=?1 LIMIT 1").bind(orderCode).first();
    if (!reservedOrder) {
      return jsonRes({ status: false, code: "INSUFFICIENT_BALANCE", message: "Số dư ví không đủ để mua đơn hàng này." }, 409, origin);
    }
    const debit = { ok: true, balance_after: Number((await findUserByIdentifier(env, sess.username))?.balance || 0) };

    const partnerPath = pkg === "plus" ? "/orders/robux-plus" : "/orders/robux-120h";
    const partnerPayload = {
      agency: "SHOULD", supplier: "SHOULD",
      username: robloxUsername, robux_amount: robux, robux,
      package: pkg, mode: pkg === "plus" ? "auto" : "120h",
      gamepass_id: pkg === "120h" ? Number(gamepassId) : null,
      price_vnd: price, client_order_id: orderCode, idempotency_key: orderCode
    };

    try {
      const partner = await callShouldCare(env, partnerPath, { method: "POST", body: partnerPayload });
      if (!partner.ok || partner.data?.status === false || partner.data?.success === false) {
        const msg = String(partner.data?.message || partner.data?.error || "Đại lý từ chối đơn hàng").slice(0,500);
        await env.DB.prepare("UPDATE shop_wallet_orders SET status='cancelled',partner_note=?1,raw_response=?2,updated_at=?3 WHERE order_code=?4")
          .bind(msg, JSON.stringify(partner.data || {}).slice(0,8000), new Date().toISOString(), orderCode).run();
        const refund = await refundShopWalletOrderAtomic(env, orderCode, msg);
        const saved = await env.DB.prepare("SELECT * FROM shop_wallet_orders WHERE order_code=?1").bind(orderCode).first();
        return jsonRes({ status: true, order: saved, refunded: refund.ok, refund, balance: refund.balance ?? debit.balance_after, message: msg }, 200, origin);
      }

      const pd = extractPartnerOrderData(partner.data);
      const status = pd.status || "processing";
      await env.DB.prepare(`
        UPDATE shop_wallet_orders SET partner_order_code=?1,status=?2,partner_note=?3,done_image=?4,raw_response=?5,updated_at=?6
        WHERE order_code=?7
      `).bind(pd.code || orderCode, status, pd.note, pd.image, JSON.stringify(partner.data || {}).slice(0,8000), new Date().toISOString(), orderCode).run();

      let refund = null;
      if (shopStatusNeedsRefund(status)) refund = await refundShopWalletOrderAtomic(env, orderCode, pd.note || "Đại lý hủy/hoàn đơn");
      const saved = await env.DB.prepare("SELECT * FROM shop_wallet_orders WHERE order_code=?1").bind(orderCode).first();
      const userNow = await findUserByIdentifier(env, sess.username);
      return jsonRes({ status: true, order: saved, refunded: Boolean(refund?.ok), refund, balance: Number(userNow?.balance ?? debit.balance_after) }, 200, origin);
    } catch (err) {
      // Timeout/mất kết nối không đồng nghĩa đại lý đã từ chối: giữ đơn và tiền ở trạng thái chờ xác minh.
      await env.DB.prepare("UPDATE shop_wallet_orders SET status='processing',partner_note=?1,updated_at=?2 WHERE order_code=?3")
        .bind("Đang chờ xác minh phản hồi từ đại lý; không tự hoàn tiền khi chưa có kết quả.", new Date().toISOString(), orderCode).run();
      const saved = await env.DB.prepare("SELECT * FROM shop_wallet_orders WHERE order_code=?1").bind(orderCode).first();
      return jsonRes({ status: true, uncertain: true, order: saved, balance: debit.balance_after, message: "Đơn đã được ghi nhận. Kết nối đại lý bị gián đoạn nên đơn đang chờ xác minh; không đặt lại để tránh trùng đơn." }, 200, origin);
    }
  }

  if (path === "/api/shop/orders/sync" && request.method === "POST") {
    const body = await readJsonBody(request) || {};
    const code = String(body.order_code || "").trim().toUpperCase();
    if (!code) return jsonRes({ status: false, message: "Thiếu mã đơn" }, 400, origin);
    const row = await env.DB.prepare("SELECT * FROM shop_wallet_orders WHERE upper(order_code)=?1 AND lower(web_username)=lower(?2) LIMIT 1").bind(code, sess.username).first();
    if (!row) return jsonRes({ status: false, message: "Không tìm thấy đơn của tài khoản này." }, 404, origin);
    if (Number(row.refunded || 0) === 1 || shopStatusIsCompleted(row.status)) {
      return jsonRes({ status: true, order: row, balance: Number((await findUserByIdentifier(env,sess.username))?.balance || 0) }, 200, origin);
    }
    const partnerCode = String(row.partner_order_code || row.order_code);
    const candidates = [
      `/orders/status?order_code=${encodeURIComponent(partnerCode)}`,
      `/orders/check-status?order_code=${encodeURIComponent(partnerCode)}`,
      `/orders/status?order_id=${encodeURIComponent(partnerCode)}`
    ];
    let partner = null;
    for (const endpoint of candidates) {
      try {
        const result = await callShouldCare(env, endpoint, { method: "GET" });
        if (result.ok && result.data && result.data.status !== false) { partner = result; break; }
      } catch {}
    }
    if (!partner) return jsonRes({ status: true, pending: true, order: row, message: "Đại lý chưa trả kết quả mới." }, 200, origin);
    const pd = extractPartnerOrderData(partner.data);
    const status = pd.status || row.status;
    const now = new Date().toISOString();
    await env.DB.prepare("UPDATE shop_wallet_orders SET status=?1,partner_note=?2,done_image=CASE WHEN ?3!='' THEN ?3 ELSE done_image END,raw_response=?4,updated_at=?5 WHERE order_code=?6")
      .bind(status, pd.note, pd.image, JSON.stringify(partner.data || {}).slice(0,8000), now, code).run();
    let refund = null;
    if (shopStatusNeedsRefund(status)) refund = await refundShopWalletOrderAtomic(env, code, pd.note || "Đại lý hủy/hoàn đơn");
    const fresh = await env.DB.prepare("SELECT * FROM shop_wallet_orders WHERE order_code=?1").bind(code).first();
    const userNow = await findUserByIdentifier(env, sess.username);
    return jsonRes({ status: true, order: fresh, refund, balance: Number(userNow?.balance || 0) }, 200, origin);
  }
  return null;
}

async function listOrdersFromD1AndKv(env, { limit = 500, username = "" } = {}) {
  const safeLimit = Math.min(1000, Math.max(1, Number(limit) || 500));
  const cleanUser = String(username || "").replace(/^@+/, "").trim().toLowerCase();
  const mergedMap = new Map();

  const addRow = (rawRow) => {
    const norm = normalizeOrderRowForAdmin(rawRow);
    if (!norm) return;
    const stype = String(norm.service_type || "").toLowerCase();
    const ocode = String(norm.order_code || "").toLowerCase();
    if (stype.includes("deposit") || stype.includes("topup") || stype.includes("nap")) return;
    if (ocode.startsWith("err_")) return;
    if (cleanUser) {
      const wu = norm.web_username.toLowerCase();
      const ru = norm.roblox_username.toLowerCase();
      const rawU = String(rawRow.username || "").toLowerCase();
      if (wu !== cleanUser && ru !== cleanUser && rawU !== cleanUser) return;
    }
    const key = norm.order_code ? `code:${norm.order_code.toLowerCase()}` : `id:${norm.id}`;
    if (!mergedMap.has(key)) mergedMap.set(key, norm);
  };

  if (hasDb(env)) {
    try {
      await ensureOrdersTable(env);
      const q = cleanUser
        ? env.DB.prepare(
            "SELECT * FROM shouldcare_orders WHERE lower(username) = ?1 OR lower(roblox_username) = ?1 ORDER BY id DESC LIMIT ?2"
          ).bind(cleanUser, safeLimit)
        : env.DB.prepare(
            "SELECT * FROM shouldcare_orders ORDER BY id DESC LIMIT ?1"
          ).bind(safeLimit);
      const res = await q.all();
      if (Array.isArray(res?.results)) {
        for (const r of res.results) addRow(r);
      }
    } catch {}
  }

  if (hasDb(env)) {
    try {
      await ensureShopWalletOrdersTable(env);
      const shopRows = cleanUser
        ? await env.DB.prepare("SELECT * FROM shop_wallet_orders WHERE lower(web_username)=?1 OR lower(roblox_username)=?1 ORDER BY created_at DESC LIMIT ?2").bind(cleanUser, safeLimit).all()
        : await env.DB.prepare("SELECT * FROM shop_wallet_orders ORDER BY created_at DESC LIMIT ?1").bind(safeLimit).all();
      if (Array.isArray(shopRows?.results)) {
        for (const r of shopRows.results) addRow(r);
      }
    } catch {}
  }

  if (hasKv(env)) {
    const kvKeysToTry = ["orders:all", "shouldcare:orders", "orders"];
    if (cleanUser) {
      kvKeysToTry.unshift(`orders:user:${cleanUser}`, `orders:${cleanUser}`);
    }
    for (const k of kvKeysToTry) {
      const kvVal = await safeKvGet(env, k, "json");
      if (Array.isArray(kvVal)) {
        for (const r of kvVal) addRow(r);
      } else if (kvVal && Array.isArray(kvVal.orders)) {
        for (const r of kvVal.orders) addRow(r);
      }
    }
  }

  for (const r of getMemoryAuthStore().orders) {
    addRow(r);
  }

  const out = Array.from(mergedMap.values());
  out.sort((a, b) => parseTimestampSafe(b.created_at) - parseTimestampSafe(a.created_at));
  return out.slice(0, safeLimit);
}

async function listCardsFromD1AndKv(env, limit = 500) {
  const safeLimit = Math.min(1000, Math.max(1, Number(limit) || 500));
  const merged = new Map();
  const addCard = (c) => {
    if (!c || !c.id) return;
    if (!merged.has(String(c.id))) merged.set(String(c.id), c);
  };

  if (hasDb(env)) {
    try {
      await ensureCardsTable(env);
      const res = await env.DB.prepare("SELECT * FROM shouldcare_cards ORDER BY created_at DESC LIMIT ?1").bind(safeLimit).all();
      if (Array.isArray(res?.results)) res.results.forEach(addCard);
    } catch {}
  }

  if (hasKv(env)) {
    for (const k of ["cards:all", "shouldcare:cards", "cards"]) {
      const kvVal = await safeKvGet(env, k, "json");
      if (Array.isArray(kvVal)) kvVal.forEach(addCard);
    }
  }

  getMemoryAuthStore().cards.forEach(addCard);
  const out = Array.from(merged.values());
  out.sort((a, b) => parseTimestampSafe(b.created_at) - parseTimestampSafe(a.created_at));
  return out.slice(0, safeLimit);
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
      const addDep = (kind === "card_approve" || kind === "deposit" || kind === "topup" || kind === "sepay") ? deltaInt : 0;
      await env.DB.prepare(
        "UPDATE users SET balance = balance + ?1, total_deposited = COALESCE(total_deposited, 0) + ?2, updated_at = ?3 WHERE lower(username) = ?4"
      ).bind(deltaInt, addDep, now, lowerU).run();
    }
    const row = await env.DB.prepare("SELECT balance FROM users WHERE lower(username) = ?1 LIMIT 1").bind(lowerU).first();
    const balanceAfter = Number(row?.balance || 0);
    await env.DB.prepare(
      "INSERT INTO wallet_transactions (username, delta, balance_after, kind, note, ref_code, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"
    ).bind(username, deltaInt, balanceAfter, kind, note || "", refCode || "", now).run();
    return { ok: true, balance_after: balanceAfter };
  }

  const user = await findUserByIdentifier(env, username);
  if (!user) return { ok: false, error: "Không tìm thấy tài khoản" };
  const current = Number(user.balance || 0);
  if (deltaInt < 0 && current < Math.abs(deltaInt)) return { ok: false, error: "Số dư không đủ" };
  const nextBal = Math.max(0, current + deltaInt);
  await saveUserRecord(env, { ...user, balance: nextBal, updated_at: now }, true);
  return { ok: true, balance_after: nextBal };
}

function extractUsernameFromContent(content) {
  const raw = String(content || "").trim();
  if (!raw) return "";
  const patterns = [
    /(?:^|[\s._:-])(?:NAP|TOPUP|MIYANO|SHOP|CK|QR)[\s._:-]+([a-zA-Z0-9_.-]{3,32})/i,
    /(?:^|[\s._:-])(?:NAP|TOPUP|MIYANO)([a-zA-Z0-9_.-]{3,32})/i,
    /@([a-zA-Z0-9_.-]{3,32})/
  ];
  for (const re of patterns) {
    const m = raw.match(re);
    if (m && m[1]) return String(m[1]).replace(/^@+/, "").trim().toLowerCase();
  }
  return "";
}

function verifySepayAuth(request, env) {
  const expectedKey = getSepayApiKey(env);
  if (!expectedKey) return true;
  const authHeader = (request.headers.get("Authorization") || "").trim();
  const apiKeyHeader = (request.headers.get("X-Sepay-Api-Key") || request.headers.get("X-Api-Key") || "").trim();
  const bearerMatch = authHeader.match(/^(?:Apikey|Bearer)\s+(.+)$/i);
  const provided = (bearerMatch ? bearerMatch[1] : apiKeyHeader || authHeader).trim();
  if (!provided) return true;
  return provided === expectedKey;
}

async function processSepayWebhookPayload(env, body) {
  const obj = body && typeof body === "object" ? body : {};
  const txId = String(obj.id || obj.transaction_id || obj.sepay_tx_id || obj.referenceCode || obj.code || `sp_${Date.now()}`).trim();
  const refCode = String(obj.referenceCode || obj.reference_code || txId).trim();
  const gateway = String(obj.gateway || obj.bank_brand_name || obj.bankName || "SePay").trim();
  const content = String(obj.content || obj.description || obj.transferContent || obj.note || "").trim();
  const description = String(obj.description || "").trim();
  const transferType = String(obj.transferType || obj.type || "in").toLowerCase();
  const amount = Math.round(Number(obj.transferAmount ?? obj.amount ?? obj.transfer_amount ?? 0));
  const now = new Date().toISOString();

  if (hasDb(env)) {
    await ensureSepayTable(env);
    const dup = await env.DB.prepare(
      "SELECT id, status, matched_username, credited_amount FROM sepay_transactions WHERE sepay_tx_id = ?1 LIMIT 1"
    ).bind(txId).first();
    if (dup) {
      return {
        status: true,
        duplicate: true,
        sepay_tx_id: txId,
        matched_username: dup.matched_username || "",
        credited_amount: Number(dup.credited_amount || 0),
        tx_status: dup.status || "credited"
      };
    }
  }

  if (transferType && transferType !== "in" && transferType !== "credit" && amount <= 0) {
    return { status: false, message: "Giao dịch không phải chiều tiền vào" };
  }

  const candidateUser = extractUsernameFromContent(content) || extractUsernameFromContent(description);
  const matchedUser = candidateUser ? await findUserByIdentifier(env, candidateUser) : null;
  let creditedAmount = 0;
  let txStatus = "pending";
  let matchedUsername = candidateUser || "";

  if (matchedUser && amount > 0) {
    matchedUsername = matchedUser.username;
    const adj = await adjustUserBalanceAtomic(
      env,
      matchedUser.username,
      amount,
      "sepay",
      `SePay QR (${gateway})${content ? ` • ${content}` : ""}`,
      refCode
    );
    if (adj.ok) {
      creditedAmount = amount;
      txStatus = "credited";
    } else {
      txStatus = "failed";
    }
  }

  if (hasDb(env)) {
    await ensureSepayTable(env);
    await env.DB.prepare(`
      INSERT INTO sepay_transactions (
        sepay_tx_id, reference_code, gateway, content, transfer_amount,
        credited_amount, matched_username, status, raw_payload, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
    `).bind(
      txId, refCode, gateway, content, Math.max(0, amount),
      creditedAmount, matchedUsername, txStatus, JSON.stringify(obj).slice(0, 4000), now
    ).run();
  }

  return {
    status: true,
    duplicate: false,
    sepay_tx_id: txId,
    reference_code: refCode,
    gateway,
    content,
    transfer_amount: amount,
    credited_amount: creditedAmount,
    matched_username: matchedUsername,
    tx_status: txStatus
  };
}

async function listSepayTransactions(env, limit = 50) {
  if (!hasDb(env)) return [];
  await ensureSepayTable(env);
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  const res = await env.DB.prepare(
    "SELECT id, sepay_tx_id, reference_code, gateway, content, transfer_amount, credited_amount, matched_username, status, created_at FROM sepay_transactions ORDER BY id DESC LIMIT ?1"
  ).bind(safeLimit).all();
  return Array.isArray(res?.results) ? res.results : [];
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

function extractOrdersArrayFromPartnerResponse(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== "object") return [];
  const candidates = [
    raw.orders,
    raw.items,
    raw.list,
    raw.transactions,
    raw.data?.orders,
    raw.data?.items,
    raw.data?.list,
    raw.data?.transactions,
    Array.isArray(raw.data) ? raw.data : null
  ];
  for (const c of candidates) {
    if (Array.isArray(c)) return c;
  }
  return [];
}

async function syncPartnerOrdersToD1(env) {
  const apiKey = getShouldCareApiKey(env);
  if (!apiKey) {
    return { ok: false, synced: 0, skipped: true, reason: "missing_shouldcare_api_key", tried: [], errors: [] };
  }
  if (!hasDb(env)) {
    return { ok: false, synced: 0, skipped: true, reason: "missing_d1_binding", tried: [], errors: [] };
  }
  await ensureOrdersTable(env);

  const candidatePaths = [
    "/partner/transactions?limit=200",
    "/partner/orders?limit=200",
    "/orders?limit=200",
    "/robux/orders?limit=200"
  ];
  let list = [];
  let usedEndpoint = "";
  const tried = [];
  const errors = [];

  for (const p of candidatePaths) {
    try {
      const res = await callShouldCare(env, p, { method: "GET" });
      tried.push({ path: p, status: res.status, ok: res.ok });
      const arr = extractOrdersArrayFromPartnerResponse(res?.data);
      if (res.ok && arr.length > 0) {
        list = arr;
        usedEndpoint = p;
        break;
      }
      if (!res.ok) {
        errors.push({ path: p, status: res.status, message: res?.data?.message || res?.data?.error || "HTTP error" });
      }
    } catch (err) {
      errors.push({ path: p, message: err?.message || "Fetch error" });
    }
  }

  let synced = 0;
  let updated = 0;
  let inserted = 0;
  const now = new Date().toISOString();

  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const orderCode = String(item.order_code || item.partner_order_code || item.code || item.id || "").trim();
    if (!orderCode) continue;
    const rawType = String(item.service_type || item.order_type || item.type || "").toLowerCase();
    if (rawType.includes("deposit") || rawType.includes("topup") || rawType.includes("nap")) continue;
    if (/^err_/i.test(orderCode)) continue;

    const status = String(item.status || item.state || "pending").toLowerCase();
    const note = String(item.note || item.partner_note || item.message || item.error_message || "").trim();
    const doneImage = String(item.done_image || item.proof_image || item.image || "").trim();
    const robuxAmount = Math.round(Number(item.robux_amount ?? item.robux ?? item.amount ?? 0));
    const priceVnd = Math.round(Number(item.price_vnd ?? item.total_vnd ?? item.shop_price_vnd ?? 0));
    const serviceType = String(item.service_type || item.order_type || item.type || "robux").trim();
    const robloxUser = String(item.roblox_username || item.player || item.username || "-").trim();

    const existing = await env.DB.prepare(
      "SELECT id, username FROM shouldcare_orders WHERE lower(order_code) = lower(?1) ORDER BY id DESC LIMIT 1"
    ).bind(orderCode).first();

    if (existing) {
      await env.DB.prepare(`
        UPDATE shouldcare_orders
        SET status = ?1,
            partner_note = CASE WHEN ?2 != '' THEN ?2 ELSE partner_note END,
            done_image = CASE WHEN ?3 != '' THEN ?3 ELSE done_image END,
            updated_at = ?4
        WHERE id = ?5
      `).bind(status, note, doneImage, now, existing.id).run();
      updated++;
    } else {
      const webUser = String(item.web_username || item.account_username || "partner_sync").trim();
      await env.DB.prepare(`
        INSERT INTO shouldcare_orders (
          username, roblox_username, service_type, robux_amount, price_vnd,
          supplier, order_code, status, partner_note, done_image, raw_response,
          created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, '1', ?6, ?7, ?8, ?9, ?10, ?11, ?11)
      `).bind(
        webUser, robloxUser, serviceType, robuxAmount, priceVnd,
        orderCode, status, note, doneImage, JSON.stringify(item).slice(0, 4000), now
      ).run();
      inserted++;
    }
    synced++;
  }

  return {
    ok: usedEndpoint !== "" || errors.length === 0,
    synced,
    updated,
    inserted,
    endpoint: usedEndpoint,
    tried,
    errors,
    synced_at: now
  };
}

async function saveOrderToD1AndKvFromWorker(env, body) {
  const now = new Date().toISOString();
  const obj = body && typeof body === "object" ? body : {};
  const orderCode = String(obj.partner_order_code || obj.order_code || obj.code || `ORD_${Date.now()}`).trim();
  const webUser = String(obj.web_username || obj.owner_username || obj.account_username || "guest").replace(/^@+/, "").trim().toLowerCase();
  const robloxUser = String(obj.roblox_username || obj.username || webUser || "-").trim();
  const serviceType = String(obj.service_type || obj.order_type || obj.pkg || "robux").trim();
  const robuxAmount = Math.round(Number(obj.robux_amount ?? obj.robux ?? 0));
  const priceVnd = Math.round(Number(obj.price_vnd ?? obj.shop_price_vnd ?? obj.estimated_price_vnd ?? 0));
  const status = String(obj.status || "processing").trim();
  const partnerNote = String(obj.partner_note || obj.note || "").trim();
  const doneImage = String(obj.done_image || obj.proof_image || "").trim();
  const vsphoneCodes = Array.isArray(obj.vsphone_codes) ? obj.vsphone_codes.join("\n") : String(obj.vsphone_codes || "");

  const record = {
    order_code: orderCode,
    partner_order_code: orderCode,
    owner_username: webUser,
    web_username: webUser,
    username: robloxUser,
    roblox_username: robloxUser,
    service_type: serviceType,
    order_type: serviceType,
    robux_amount: robuxAmount,
    price_vnd: priceVnd,
    shop_price_vnd: priceVnd,
    status,
    partner_note: partnerNote,
    vsphone_codes: vsphoneCodes,
    done_image: doneImage,
    created_at: String(obj.created_at || now),
    updated_at: now
  };

  if (hasDb(env)) {
    try {
      await ensureOrdersTable(env);
      const existing = await env.DB.prepare(
        "SELECT id FROM shouldcare_orders WHERE lower(order_code) = lower(?1) LIMIT 1"
      ).bind(orderCode).first();
      if (existing) {
        await env.DB.prepare(`
          UPDATE shouldcare_orders
          SET status = ?1,
              partner_note = CASE WHEN ?2 != '' THEN ?2 ELSE partner_note END,
              done_image = CASE WHEN ?3 != '' THEN ?3 ELSE done_image END,
              updated_at = ?4
          WHERE id = ?5
        `).bind(status, partnerNote, doneImage, now, existing.id).run();
      } else {
        await env.DB.prepare(`
          INSERT INTO shouldcare_orders (
            username, roblox_username, service_type, robux_amount, price_vnd,
            supplier, order_code, status, partner_note, done_image, raw_response,
            created_at, updated_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, '1', ?6, ?7, ?8, ?9, ?10, ?11, ?11)
        `).bind(
          webUser, robloxUser, serviceType, robuxAmount, priceVnd,
          orderCode, status, partnerNote, doneImage, JSON.stringify(record).slice(0, 4000), now
        ).run();
      }
    } catch {}
  }

  if (hasKv(env)) {
    const keys = [`orders:user:${webUser}`, `orders:${webUser}`, "orders:all"];
    for (const k of keys) {
      let list = [];
      const raw = await safeKvGet(env, k, "json");
      if (Array.isArray(raw)) list = raw;
      const idx = list.findIndex((x) => String(x?.order_code || x?.partner_order_code || "").toLowerCase() === orderCode.toLowerCase());
      if (idx >= 0) list[idx] = Object.assign({}, list[idx], record);
      else list.unshift(record);
      await safeKvPut(env, k, JSON.stringify(list.slice(0, 200)));
    }
  }

  const mem = getMemoryAuthStore().orders;
  const mIdx = mem.findIndex((x) => String(x?.order_code || x?.partner_order_code || "").toLowerCase() === orderCode.toLowerCase());
  if (mIdx >= 0) mem[mIdx] = Object.assign({}, mem[mIdx], record);
  else mem.unshift(record);

  return record;
}

async function syncSingleOrderFromPartner(env, orderCode) {
  const cleanCode = String(orderCode || "").trim();
  if (!cleanCode) return { ok: false, message: "Thiếu order_code" };
  if (!getShouldCareApiKey(env)) return { ok: false, message: "Thiếu SHOULDCARE_API_KEY" };

  const endpoints = [
    `/orders/status?order_code=${encodeURIComponent(cleanCode)}`,
    `/orders/check-status?order_code=${encodeURIComponent(cleanCode)}`,
    `/orders/${encodeURIComponent(cleanCode)}`
  ];

  for (const ep of endpoints) {
    try {
      const res = await callShouldCare(env, ep, { method: "GET" });
      if (res.ok && res.data && typeof res.data === "object") {
        const d = res.data.data && typeof res.data.data === "object" ? res.data.data : res.data;
        const status = String(d.status || d.state || "").toLowerCase();
        const note = String(d.note || d.partner_note || d.message || d.error_message || "").trim();
        const doneImage = String(d.done_image || d.image || "").trim();
        const now = new Date().toISOString();

        if (hasDb(env) && status) {
          await ensureOrdersTable(env);
          await env.DB.prepare(`
            UPDATE shouldcare_orders
            SET status = ?1,
                partner_note = CASE WHEN ?2 != '' THEN ?2 ELSE partner_note END,
                done_image = CASE WHEN ?3 != '' THEN ?3 ELSE done_image END,
                updated_at = ?4
            WHERE lower(order_code) = lower(?5)
          `).bind(status, note, doneImage, now, cleanCode).run();
        }
        return { ok: true, endpoint: ep, status: status || "unknown", note, raw: res.data };
      }
    } catch {}
  }

  return { ok: false, message: "Không lấy được trạng thái đơn từ đại lý" };
}

async function handleAdminRoutes(request, env, url, origin) {
  const path = url.pathname.replace(/\/+$/, "");
  if (!path.startsWith("/api/admin/")) return null;
  // Read-only dashboard and order-status synchronization are intentionally
  // available without an Admin API Key for this deployment. Sensitive write
  // operations remain protected below.
  const configuredAdminKey = String(env?.ADMIN_API_KEY || "").trim();
  const hasValidAdminKey = !!configuredAdminKey &&
    String(request.headers.get("X-Admin-Key") || "") === configuredAdminKey;
  const requireAdminKey = () => hasValidAdminKey ? null : jsonRes(
    { status: false, message: "Thao tác thay đổi dữ liệu cần ADMIN_API_KEY hợp lệ. Tra cứu tài khoản/đơn hàng không cần Key." },
    configuredAdminKey ? 401 : 403,
    origin
  );

  if (path === "/api/admin/users" && request.method === "GET") {
    if (!hasDb(env)) return jsonRes({ status: true, users: [] }, 200, origin);
    await ensureAuthTables(env);
    await ensureUsersTotalDepositedColumn(env);
    const res = await env.DB.prepare("SELECT id, username, email, balance, COALESCE(total_deposited, 0) AS total_deposited, created_at, updated_at FROM users ORDER BY id DESC LIMIT 500").all();
    return jsonRes({ status: true, users: res?.results || [] }, 200, origin);
  }

  if (path === "/api/admin/orders/sync-one" && request.method === "POST") {
    const body = await readJsonBody(request) || {};
    const code = String(body.order_code || "").trim().toUpperCase();
    if (!code) return jsonRes({ status: false, message: "Thiếu mã đơn" }, 400, origin);
    await ensureShopWalletOrdersTable(env);
    const row = await env.DB.prepare("SELECT * FROM shop_wallet_orders WHERE upper(order_code)=?1 LIMIT 1").bind(code).first();
    if (!row) return jsonRes({ status: false, message: "Không tìm thấy đơn Shop Miyano" }, 404, origin);
    if (Number(row.refunded || 0) === 1 || shopStatusIsCompleted(row.status)) {
      return jsonRes({ status: true, order: row }, 200, origin);
    }
    const partnerCode = String(row.partner_order_code || row.order_code);
    let partner = null;
    for (const endpoint of [
      `/orders/status?order_code=${encodeURIComponent(partnerCode)}`,
      `/orders/check-status?order_code=${encodeURIComponent(partnerCode)}`,
      `/orders/status?order_id=${encodeURIComponent(partnerCode)}`
    ]) {
      try {
        const result = await callShouldCare(env, endpoint, { method: "GET" });
        if (result.ok && result.data && result.data.status !== false) { partner = result; break; }
      } catch {}
    }
    if (!partner) return jsonRes({ status: true, pending: true, order: row, message: "Đại lý chưa trả kết quả mới." }, 200, origin);
    const pd = extractPartnerOrderData(partner.data);
    const now = new Date().toISOString();
    await env.DB.prepare("UPDATE shop_wallet_orders SET status=?1,partner_note=?2,done_image=CASE WHEN ?3!='' THEN ?3 ELSE done_image END,raw_response=?4,updated_at=?5 WHERE order_code=?6")
      .bind(pd.status || row.status, pd.note, pd.image, JSON.stringify(partner.data || {}).slice(0,8000), now, code).run();
    let refund = null;
    if (shopStatusNeedsRefund(pd.status)) refund = await refundShopWalletOrderAtomic(env, code, pd.note || "Đại lý hủy/hoàn đơn");
    const fresh = await env.DB.prepare("SELECT * FROM shop_wallet_orders WHERE order_code=?1").bind(code).first();
    return jsonRes({ status: true, order: fresh, refund }, 200, origin);
  }

  if (path === "/api/admin/orders/sync" && request.method === "POST") {
    const syncRes = await syncPartnerOrdersToD1(env);
    const orders = await listOrdersFromD1AndKv(env, { limit: 500 });
    return jsonRes({ status: syncRes.ok, sync: syncRes, orders, data: { orders, sync: syncRes } }, 200, origin);
  }

  if (path === "/api/admin/orders" && request.method === "GET") {
    const limit = Number(url.searchParams.get("limit") || 500);
    const username = url.searchParams.get("username") || "";
    const shouldSync = url.searchParams.get("sync") === "1";
    let syncInfo = null;
    if (shouldSync) {
      syncInfo = await syncPartnerOrdersToD1(env);
    }
    const orders = await listOrdersFromD1AndKv(env, { limit, username });
    return jsonRes({ status: true, sync: syncInfo, orders, data: { orders, sync: syncInfo } }, 200, origin);
  }

  if (path === "/api/admin/user-purchases" && request.method === "GET") {
    const username = url.searchParams.get("username") || "";
    const orders = await listOrdersFromD1AndKv(env, { limit: 200, username });
    return jsonRes({ status: true, orders, data: { orders } }, 200, origin);
  }

  if (path === "/api/admin/cards" && request.method === "GET") {
    const cards = await listCardsFromD1AndKv(env, 500);
    return jsonRes({ status: true, cards, data: { cards } }, 200, origin);
  }

  if (path === "/api/admin/cards/approve" && request.method === "POST") {
    const keyError = requireAdminKey();
    if (keyError) return keyError;
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);
    const cardId = String(body.id || "").trim();
    const username = String(body.username || "").replace(/^@+/, "").trim();
    const creditAmount = Math.round(Number(body.credit_amount ?? body.receive_amount ?? body.amount ?? 0));
    if (!cardId || !username) return jsonRes({ status: false, message: "Thiếu id hoặc username" }, 400, origin);
    const user = await findUserByIdentifier(env, username);
    if (!user) return jsonRes({ status: false, message: `Không tìm thấy @${username}` }, 404, origin);

    const now = new Date().toISOString();
    let balanceAfter = Number(user.balance || 0);
    if (creditAmount > 0) {
      const adj = await adjustUserBalanceAtomic(env, user.username, creditAmount, "card_approve", `Duyệt thẻ #${cardId}`, cardId);
      if (!adj.ok) return jsonRes({ status: false, message: adj.error }, 400, origin);
      balanceAfter = adj.balance_after;
    }
    if (hasDb(env)) {
      try {
        await ensureCardsTable(env);
        await env.DB.prepare(
          "UPDATE shouldcare_cards SET status = 'approved', credited = 1, updated_at = ?1 WHERE id = ?2"
        ).bind(now, cardId).run();
      } catch {}
    }
    return jsonRes({ status: true, message: "Đã duyệt thẻ", data: { id: cardId, username: user.username, balance: balanceAfter } }, 200, origin);
  }

  if (path === "/api/admin/cards/reject" && request.method === "POST") {
    const keyError = requireAdminKey();
    if (keyError) return keyError;
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);
    const cardId = String(body.id || "").trim();
    if (!cardId) return jsonRes({ status: false, message: "Thiếu id thẻ" }, 400, origin);
    const now = new Date().toISOString();
    if (hasDb(env)) {
      try {
        await ensureCardsTable(env);
        await env.DB.prepare(
          "UPDATE shouldcare_cards SET status = 'rejected', updated_at = ?1 WHERE id = ?2"
        ).bind(now, cardId).run();
      } catch {}
    }
    return jsonRes({ status: true, message: "Đã từ chối thẻ", data: { id: cardId } }, 200, origin);
  }

  if (path === "/api/admin/partner/me" && request.method === "GET") {
    if (!getShouldCareApiKey(env)) {
      return jsonRes({ status: true, data: { configured: false, balance: null } }, 200, origin);
    }
    try {
      const scRes = await callShouldCare(env, "/partner/me", { method: "GET" });
      return jsonRes(scRes.data || { status: scRes.ok }, scRes.status || 200, origin);
    } catch {
      return jsonRes({ status: false, message: "Không kết nối được đại lý" }, 502, origin);
    }
  }

  if (path === "/api/admin/wallet/adjust" && request.method === "POST") {
    const keyError = requireAdminKey();
    if (keyError) return keyError;
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);
    const username = String(body.username || "").replace(/^@+/, "").trim();
    const delta = Math.round(Number(body.delta ?? body.amount ?? 0));
    const reason = String(body.reason || body.note || "Admin điều chỉnh ví thủ công").trim();
    const existing = await findUserByIdentifier(env, username);
    if (!existing) return jsonRes({ status: false, message: `Không tìm thấy @${username}` }, 404, origin);
    const adj = await adjustUserBalanceAtomic(env, existing.username, delta, "admin_adjust", reason, "");
    if (!adj.ok) return jsonRes({ status: false, message: adj.error }, 400, origin);
    return jsonRes({ status: true, data: { username: existing.username, delta, balance: adj.balance_after } }, 200, origin);
  }

  if (path === "/api/admin/wallet/history" && request.method === "GET") {
    const txs = await listWalletHistoryAdmin(env, url.searchParams.get("username") || "");
    return jsonRes({ status: true, transactions: txs, data: { transactions: txs } }, 200, origin);
  }

  return jsonRes({ status: false, message: "Route Admin không tồn tại", path }, 404, origin);
}

const FINAL_NON_REFUND_STATUSES = new Set([
  "COMPLETED", "SUCCESS", "DONE", "DELIVERED", "PAID_DONE", "HOÀN THÀNH", "THÀNH CÔNG"
]);

function normalizeOrderStatusUpper(raw) {
  return String(raw || "").trim().toUpperCase();
}

async function processOrderRefundStrict(env, body, request) {
  const obj = body && typeof body === "object" ? body : {};
  const orderId = String(obj.order_id || obj.orderId || "").trim().toUpperCase();
  const username = String(obj.username || "").replace(/^@+/, "").trim().toLowerCase();
  const amount = Math.round(Number(obj.refund_amount ?? obj.amount ?? 0));
  const reason = String(obj.reason || "Đại lý hủy / hoàn tiền").trim();
  const source = String(obj.source || "worker_refund").trim();
  const hdrIdem = String(request.headers.get("Idempotency-Key") || request.headers.get("X-Idempotency-Key") || "").trim();
  const idempotencyKey = String(obj.idempotency_key || hdrIdem || `RFD_${orderId}_${username}_${amount}`).trim();

  if (!orderId) return { ok: false, status: 400, message: "Thiếu order_id để hoàn tiền" };
  if (!username) return { ok: false, status: 400, message: "Thiếu username để hoàn tiền" };
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, status: 400, message: "Số tiền hoàn không hợp lệ" };

  const user = await findUserByIdentifier(env, username);
  if (!user) return { ok: false, status: 404, message: `Không tìm thấy tài khoản @${username}` };

  if (hasDb(env)) {
    await ensureRefundTable(env);
    await ensureOrdersTable(env);

    const existingRefund = await env.DB.prepare(
      "SELECT order_id, amount, idempotency_key, balance_after, created_at FROM order_refunds WHERE order_id = ?1 OR idempotency_key = ?2 LIMIT 1"
    ).bind(orderId, idempotencyKey).first();

    if (existingRefund) {
      return {
        ok: true,
        status: 200,
        data: {
          status: true,
          already_refunded: true,
          order_id: existingRefund.order_id,
          refund_tx_id: existingRefund.idempotency_key,
          refunded_amount: Number(existingRefund.amount || 0),
          balance: Number(existingRefund.balance_after || user.balance || 0),
          refunded_at: existingRefund.created_at
        }
      };
    }

    const ordRow = await env.DB.prepare(
      "SELECT id, username, price_vnd, status FROM shouldcare_orders WHERE upper(order_code) = ?1 ORDER BY id DESC LIMIT 1"
    ).bind(orderId).first();

    if (!ordRow) {
      return { ok: false, status: 404, message: "Không tìm thấy đơn hàng gốc; từ chối hoàn tiền." };
    }
    if (String(ordRow.username || "").toLowerCase() !== username) {
      return { ok: false, status: 403, message: "Đơn hàng không thuộc tài khoản yêu cầu hoàn tiền." };
    }
    const st = normalizeOrderStatusUpper(ordRow.status);
    if (FINAL_NON_REFUND_STATUSES.has(st)) {
      return { ok: false, status: 409, message: `Đơn #${orderId} đã hoàn thành (${st}), không thể hoàn tiền` };
    }
    if (!shopStatusNeedsRefund(st)) {
      return { ok: false, status: 409, message: `Đơn #${orderId} chưa có trạng thái hủy/hoàn được đại lý xác nhận.` };
    }
    const origPrice = Math.round(Number(ordRow.price_vnd || 0));
    if (origPrice <= 0 || amount !== origPrice) {
      return { ok: false, status: 400, message: `Số tiền hoàn (${amount}) không khớp giá gốc đơn (${origPrice})` };
    }
  }

  const adj = await adjustUserBalanceAtomic(
    env,
    user.username,
    amount,
    "refund",
    `${reason} (#${orderId})`,
    idempotencyKey
  );
  if (!adj.ok) {
    return { ok: false, status: 400, message: adj.error || "Không thể cộng tiền hoàn" };
  }

  const now = new Date().toISOString();
  if (hasDb(env)) {
    await ensureRefundTable(env);
    try {
      await env.DB.prepare(`
        INSERT INTO order_refunds (order_id, username, amount, idempotency_key, reason, source, balance_after, created_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
      `).bind(orderId, user.username, amount, idempotencyKey, reason, source, adj.balance_after, now).run();
    } catch (e) {
      if (String(e?.message || "").toLowerCase().includes("unique")) {
        return {
          ok: true,
          status: 200,
          data: {
            status: true,
            already_refunded: true,
            order_id: orderId,
            refund_tx_id: idempotencyKey,
            refunded_amount: amount,
            balance: adj.balance_after
          }
        };
      }
    }
    try {
      await env.DB.prepare(
        "UPDATE shouldcare_orders SET status = 'refunded', updated_at = ?1 WHERE upper(order_code) = ?2"
      ).bind(now, orderId).run();
    } catch {}
  }

  return {
    ok: true,
    status: 200,
    data: {
      status: true,
      already_refunded: false,
      order_id: orderId,
      refund_tx_id: idempotencyKey,
      refunded_amount: amount,
      balance: adj.balance_after,
      refunded_at: now
    }
  };
}

async function handleShouldCareRoutes(request, env, url, origin) {
  const path = normalizeOrderPath(url.pathname).replace(/\/+$/, "");

  if (request.method === "POST" && [
    "/api/shouldcare/orders/robux-plus",
    "/api/shouldcare/orders/robux-120h"
  ].includes(path)) {
    return jsonRes({ status: false, message: "Đơn Robux phải được tạo qua ví Shop Miyano để kiểm tra và trừ số dư an toàn." }, 403, origin);
  }

  const isSepayWebhookPath =
    path === "/api/webhook/sepay" ||
    path === "/api/webhooks/sepay" ||
    path === "/api/sepay/webhook" ||
    path === "/api/sepay/webhooks";

  if (isSepayWebhookPath && request.method === "POST") {
    if (!verifySepayAuth(request, env)) {
      return jsonRes({ status: false, message: "SePay API Key không hợp lệ" }, 401, origin);
    }
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);
    const result = await processSepayWebhookPayload(env, body);
    return jsonRes(result, result.status === false ? 400 : 200, origin);
  }

  if (path === "/api/sepay/transactions" && request.method === "GET") {
    const limit = Number(url.searchParams.get("limit") || 50);
    const transactions = await listSepayTransactions(env, limit);
    return jsonRes({ status: true, transactions, data: { transactions } }, 200, origin);
  }

  if (path === "/api/orders/create" && request.method === "POST") {
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);
    const saved = await saveOrderToD1AndKvFromWorker(env, body);
    return jsonRes({ ok: true, status: true, order: saved, data: { order: saved } }, 200, origin);
  }

  if (path === "/api/orders/me" && request.method === "GET") {
    const sess = await getSessionFromToken(env, extractBearerToken(request));
    const qUser = url.searchParams.get("username") || request.headers.get("X-Owner-Username, X-Admin-Key") || (sess ? sess.username : "");
    const limit = Number(url.searchParams.get("limit") || 100);
    const orders = await listOrdersFromD1AndKv(env, { limit, username: qUser });
    return jsonRes({ ok: true, status: true, orders, data: { orders } }, 200, origin);
  }

  if ((path === "/api/orders/history" || path === "/api/orders/my") && request.method === "GET") {
    const sess = await getSessionFromToken(env, extractBearerToken(request));
    const qUser = url.searchParams.get("username") || (sess ? sess.username : "");
    const limit = Number(url.searchParams.get("limit") || 100);
    const orders = await listOrdersFromD1AndKv(env, { limit, username: qUser });
    return jsonRes({ ok: true, orders, data: { orders } }, 200, origin);
  }

  if (path === "/api/orders/sync" && request.method === "POST") {
    const body = await readJsonBody(request) || {};
    const orderCode = String(body.order_code || url.searchParams.get("order_code") || "").trim();
    if (orderCode) {
      const single = await syncSingleOrderFromPartner(env, orderCode);
      return jsonRes({ status: single.ok, sync: single, data: single }, single.ok ? 200 : 400, origin);
    }
    const syncRes = await syncPartnerOrdersToD1(env);
    return jsonRes({ status: syncRes.ok, sync: syncRes, data: syncRes }, 200, origin);
  }

  if (path === "/api/wallet/movements" && request.method === "GET") {
    const rows = await listWalletHistoryAdmin(env, url.searchParams.get("username") || "");
    const movements = rows.map((r) => ({
      id: r.id,
      username: r.username,
      delta: Number(r.delta || 0),
      amount: Math.abs(Number(r.delta || 0)),
      sign: Number(r.delta || 0) < 0 ? "-" : "+",
      balance_after: Number(r.balance_after || 0),
      kind: r.kind || "adjust",
      source: r.kind === "sepay" ? "sepay" : (r.kind === "admin_adjust" ? "admin" : "wallet"),
      note: r.note || "",
      ref_code: r.ref_code || "",
      status: r.kind === "refund" ? "refunded" : (Number(r.delta || 0) < 0 ? "deducted" : "credited"),
      created_at: r.created_at
    }));
    return jsonRes({ status: true, movements, data: { movements } }, 200, origin);
  }

  if ((path === "/api/orders/refund" || path === "/api/wallet/refund") && request.method === "POST") {
    const sess = await getSessionFromToken(env, extractBearerToken(request));
    if (!sess) return jsonRes({ status: false, message: "Chưa đăng nhập" }, 401, origin);
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);
    if (!body.username) body.username = sess.username;
    if (String(body.username).toLowerCase() !== String(sess.username).toLowerCase()) {
      return jsonRes({ status: false, message: "Không thể hoàn tiền cho tài khoản khác" }, 403, origin);
    }
    const res = await processOrderRefundStrict(env, body, request);
    if (!res.ok) return jsonRes({ status: false, message: res.message }, res.status || 400, origin);
    return jsonRes(res.data, 200, origin);
  }

  if (path === "/api/wallet/history" && request.method === "GET") {
    const transactions = await listWalletHistoryAdmin(env, url.searchParams.get("username") || "");
    return jsonRes({ status: true, transactions, data: { transactions } }, 200, origin);
  }

  if (path === "/api/shouldcare/orders/status" && request.method === "GET") {
    const code = String(url.searchParams.get("order_code") || "").trim();
    if (code) {
      const all = await listOrdersFromD1AndKv(env, { limit: 500 });
      const found = all.find((o) => String(o.order_code || o.partner_order_code || "").toLowerCase() === code.toLowerCase());
      if (found && !getShouldCareApiKey(env)) {
        return jsonRes({ ok: true, status: true, data: found }, 200, origin);
      }
    }
  }

  if (path.startsWith("/api/shouldcare/")) {
    const subPath = path.replace(/^\/api\/shouldcare/, "");
    const qs = url.search ? url.search : "";
    const scRes = await callShouldCare(env, `${subPath}${qs}`, {
      method: request.method,
      body: request.method === "POST" || request.method === "PUT" ? await readJsonBody(request) : null
    });
    return jsonRes(scRes.data || { status: scRes.ok }, scRes.status || 200, origin);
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
          version: "4.4.0-wallet-atomic-orders",
          message: "Worker sẵn sàng",
          hostingWorkerUrl: getHostingWorkerUrl(env),
          min_plus_robux: MIN_PLUS_ROBUX,
          min_120h_robux: MIN_120H_ROBUX,
          hasApiKey: Boolean(getShouldCareApiKey(env)),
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

      const shopOrderRes = await handleShopWalletOrderRoutes(request, env, url, origin);
      if (shopOrderRes) return shopOrderRes;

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
    const task = syncPartnerOrdersToD1(env).catch((err) => ({ ok: false, error: err?.message || "cron_error" }));
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  }
};
