const API_BASE = "https://shopshouldcare.com/api/v1";

const MIN_120H_ROBUX = 70;
const MIN_PLUS_ROBUX = 55;

const DEFAULT_APIBANK_TOKEN = "v3_DOlrLEJWU7eN6pg43Z3n4dx0tU0iZB4BwAcxvZocLUc1bWjlW8gKV6wQGg63Fyyt";
const DEFAULT_APIBANK_HISTORY_URL = "https://apibank.com.vn/v3/mbbank/transhistory/v3_DOlrLEJWU7eN6pg43Z3n4dx0tU0iZB4BwAcxvZocLUc1bWjlW8gKV6wQGg63Fyyt";
const DEFAULT_SEPAY_API_KEY = "S268HCLGDTNUDMYIFVVXKQOO7YTQAHWPI0QKBK40JPEL9TIVGF3PANDHB3ZU1ZFW";

function corsHeaders(origin = "*") {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Auth-Token, X-Token, X-Idempotency-Key, Idempotency-Key, X-Signature, X-Api-Key, X-Apibank-Token, X-Sepay-Api-Key, X-Admin-Key, X-Bot-Key",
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

function hasKv(env) {
  return Boolean(env && env.KV && typeof env.KV.get === "function" && typeof env.KV.put === "function");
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

function getMemoryOrdersStore() {
  if (!globalThis.__miyanoMemoryOrders) {
    globalThis.__miyanoMemoryOrders = [];
  }
  return globalThis.__miyanoMemoryOrders;
}

function getMemoryCardsStore() {
  if (!globalThis.__miyanoMemoryCards) {
    globalThis.__miyanoMemoryCards = [];
  }
  return globalThis.__miyanoMemoryCards;
}

async function callShouldcare(env, path, { method = "GET", body = null, idempotencyKey = null } = {}) {
  try {
    const headers = {
      "Authorization": `Bearer ${env.SHOULDCARE_API_KEY}`,
      "Accept": "application/json"
    };
    if (body !== null) {
      headers["Content-Type"] = "application/json";
    }
    if (idempotencyKey) {
      headers["Idempotency-Key"] = idempotencyKey;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);

    let res;
    try {
      res = await fetch(`${API_BASE}${path}`, {
        method,
        headers,
        body: body !== null ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });
    } finally {
      clearTimeout(timeoutId);
    }

    const text = await res.text();
    try {
      return { ok: res.ok, status: res.status, data: JSON.parse(text) };
    } catch {
      return { ok: res.ok, status: res.status, data: { status: res.ok, message: text || "Phản hồi không phải JSON", raw: text } };
    }
  } catch (err) {
    const isTimeout = err && err.name === "AbortError";
    return {
      ok: false,
      status: isTimeout ? 504 : 502,
      timeout: isTimeout,
      data: {
        status: false,
        timeout: isTimeout,
        message: isTimeout
          ? "Nhà cung cấp phản hồi chậm (timeout)"
          : `Không kết nối được tới nhà cung cấp (${err && err.message ? err.message : "network error"})`
      }
    };
  }
}

function evaluateAgencyOrderOutcome(r) {
  const top = r && r.data && typeof r.data === "object" ? r.data : {};
  const inner = top.data && typeof top.data === "object" ? top.data : {};
  const rawStatus = String(inner.status || top.status || "").toLowerCase().trim();

  const explicitlyRejected =
    top.accepted === false ||
    inner.accepted === false ||
    top.success === false ||
    inner.success === false ||
    top.status === false ||
    inner.status === false ||
    ["rejected", "reject", "declined", "cancelled", "canceled", "failed", "fail", "error", "refunded"].includes(rawStatus);

  const explicitlyAccepted =
    !explicitlyRejected &&
    r &&
    r.ok &&
    (top.accepted === true ||
      inner.accepted === true ||
      top.success === true ||
      inner.success === true ||
      top.status === true ||
      inner.status === true ||
      ["accepted", "accept", "completed", "done", "success", "processing", "pending", "in_progress"].includes(rawStatus));

  if (explicitlyAccepted) {
    return {
      decision: "accepted",
      ui_status: "accepted",
      ui_color: "green",
      should_refund: false
    };
  }

  if (explicitlyRejected || (r && !r.ok && !r.timeout)) {
    return {
      decision: "rejected",
      ui_status: "rejected",
      ui_color: "red",
      should_refund: true
    };
  }

  return {
    decision: "processing",
    ui_status: "processing",
    ui_color: "yellow",
    should_refund: false
  };
}

function extractPartnerOrderCode(respData) {
  if (!respData || typeof respData !== "object") return null;
  const top = respData;
  const inner = top.data && typeof top.data === "object" ? top.data : {};
  const orderObj =
    (inner.order && typeof inner.order === "object" ? inner.order : null) ||
    (top.order && typeof top.order === "object" ? top.order : null) ||
    {};

  const candidates = [
    inner.order_code,
    inner.partner_order_code,
    inner.supplier_order_code,
    inner.agency_order_code,
    inner.orderId,
    inner.order_id,
    inner.code,
    inner.id,
    top.order_code,
    top.partner_order_code,
    top.supplier_order_code,
    top.agency_order_code,
    top.orderId,
    top.order_id,
    top.code,
    top.id,
    orderObj.order_code,
    orderObj.partner_order_code,
    orderObj.code,
    orderObj.id
  ];

  for (const c of candidates) {
    if (c === undefined || c === null) continue;
    const s = String(c).trim();
    if (s && !/^ORD_/i.test(s)) {
      return s;
    }
  }
  return null;
}

async function verifyHmacSha256(secret, rawBody, signatureHeader) {
  if (!secret || !signatureHeader) return false;
  const cleanSig = signatureHeader.replace(/^sha256=/i, "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanSig)) return false;

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuffer = await crypto.subtle.sign("HMAC", key, enc.encode(rawBody));
  const computedHex = Array.from(new Uint8Array(sigBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  if (computedHex.length !== cleanSig.length) return false;
  let diff = 0;
  for (let i = 0; i < computedHex.length; i++) {
    diff |= computedHex.charCodeAt(i) ^ cleanSig.charCodeAt(i);
  }
  return diff === 0;
}

function extractDoneImageUrl(obj) {
  if (!obj || typeof obj !== "object") return null;
  const candidates = [
    obj.done_image,
    obj.doneImage,
    obj.proof_image,
    obj.proofImage,
    obj.image,
    obj.image_url,
    obj.imageUrl,
    obj.screenshot,
    obj.screenshot_url,
    obj.data && obj.data.done_image,
    obj.data && obj.data.doneImage,
    obj.data && obj.data.proof_image,
    obj.data && obj.data.proofImage,
    obj.data && obj.data.image,
    obj.data && obj.data.image_url,
    obj.data && obj.data.imageUrl,
    obj.data && obj.data.screenshot,
    obj.data && obj.data.screenshot_url,
    obj.order && obj.order.done_image,
    obj.data && obj.data.order && obj.data.order.done_image
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) {
      const val = c.trim();
      if (/^https?:\/\//i.test(val) || val.startsWith("/")) return val;
    }
  }
  return null;
}

function extractPartnerNoteText(obj) {
  if (!obj || typeof obj !== "object") return null;
  const candidates = [
    obj.partner_note,
    obj.partnerNote,
    obj.partner_content,
    obj.partnerContent,
    obj.partner_message,
    obj.agent_note,
    obj.agent_content,
    obj.agent_message,
    obj.note,
    obj.content,
    obj.message,
    obj.reason,
    obj.status_note,
    obj.data && obj.data.partner_note,
    obj.data && obj.data.partnerNote,
    obj.data && obj.data.partner_content,
    obj.data && obj.data.agent_note,
    obj.data && obj.data.agent_content,
    obj.data && obj.data.note,
    obj.data && obj.data.content,
    obj.data && obj.data.message,
    obj.data && obj.data.reason,
    obj.data && obj.data.status_note,
    obj.order && obj.order.partner_note,
    obj.order && obj.order.partner_content,
    obj.order && obj.order.note,
    obj.order && obj.order.message,
    obj.data && obj.data.order && obj.data.order.partner_note,
    obj.data && obj.data.order && obj.data.order.partner_content,
    obj.data && obj.data.order && obj.data.order.note,
    obj.data && obj.data.order && obj.data.order.message
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) {
      return c.trim();
    }
  }
  return null;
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

async function ensureSepayTables(env) {
  if (!hasDb(env)) return;
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS sepay_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sepay_tx_id TEXT NOT NULL UNIQUE,
      reference_code TEXT,
      gateway TEXT,
      account_number TEXT,
      transfer_type TEXT,
      transfer_amount INTEGER NOT NULL DEFAULT 0,
      content TEXT,
      matched_username TEXT,
      credited_amount INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'processed',
      raw_payload TEXT,
      created_at TEXT NOT NULL
    )
  `).run();
}

async function ensureOrdersWebUserColumn(env) {
  if (!hasDb(env)) return;
  try {
    await env.DB.prepare("ALTER TABLE orders ADD COLUMN web_username TEXT").run();
  } catch {}
}

async function ensureOrdersRefundColumn(env) {
  if (!hasDb(env)) return;
  try {
    await env.DB.prepare("ALTER TABLE orders ADD COLUMN refunded_at TEXT").run();
  } catch {}
}

async function ensureOrdersPartnerNoteColumn(env) {
  if (!hasDb(env)) return;
  try {
    await env.DB.prepare("ALTER TABLE orders ADD COLUMN partner_note TEXT").run();
  } catch {}
}

async function ensureOrderPayloadColumn(env) {
  if (!hasDb(env)) return;
  try {
    await env.DB.prepare("ALTER TABLE orders ADD COLUMN supplier_payload TEXT").run();
  } catch {}
}

async function ensureOrdersTable(env) {
  if (!hasDb(env)) return;
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      local_order_code TEXT NOT NULL UNIQUE,
      partner_order_code TEXT,
      order_type TEXT NOT NULL,
      username TEXT,
      user_id TEXT,
      gamepass_id INTEGER,
      place_id INTEGER,
      robux_amount INTEGER NOT NULL DEFAULT 0,
      price_vnd INTEGER NOT NULL DEFAULT 0,
      supplier TEXT,
      supplier_label TEXT,
      plus_mode TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      done_image TEXT,
      partner_note TEXT,
      refunded_at TEXT,
      supplier_payload TEXT,
      idempotency_key TEXT,
      raw_response TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      web_username TEXT
    )
  `).run();
  await ensureOrdersWebUserColumn(env);
  await ensureOrdersRefundColumn(env);
  await ensureOrdersPartnerNoteColumn(env);
  await ensureOrderPayloadColumn(env);
}

async function ensureCardsTable(env) {
  if (!hasDb(env)) return;
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS card_topups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_code TEXT NOT NULL UNIQUE,
      username TEXT,
      telco TEXT,
      serial TEXT,
      pin TEXT,
      declared_amount INTEGER NOT NULL DEFAULT 0,
      credited_amount INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      note TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT
    )
  `).run();
}

async function ensureWebhookLogsTable(env) {
  if (!hasDb(env)) return;
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS webhook_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_code TEXT,
      signature_valid INTEGER NOT NULL DEFAULT 0,
      payload TEXT,
      received_at TEXT NOT NULL
    )
  `).run();
}

async function logWebhookToD1(env, orderCode, signatureValid, rawBody) {
  if (!hasDb(env)) return;
  try {
    await ensureWebhookLogsTable(env);
    await env.DB.prepare(`
      INSERT INTO webhook_logs (order_code, signature_valid, payload, received_at)
      VALUES (?1, ?2, ?3, ?4)
    `).bind(
      orderCode || null,
      signatureValid ? 1 : 0,
      String(rawBody ?? ""),
      new Date().toISOString()
    ).run();
  } catch (err) {
    console.error("logWebhookToD1 error:", err);
  }
}

async function logWalletTransaction(env, username, delta, balanceAfter, kind = "adjust", note = "", refCode = "") {
  const cleanU = String(username || "").replace(/^@+/, "").trim();
  const dInt = Math.round(Number(delta || 0));
  const balInt = Math.max(0, Math.round(Number(balanceAfter || 0)));
  if (!cleanU || dInt === 0) return;

  const entry = {
    username: cleanU,
    delta: dInt,
    balance_after: balInt,
    kind: String(kind || "adjust"),
    note: String(note || ""),
    ref_code: String(refCode || ""),
    created_at: new Date().toISOString()
  };

  const cleanRef = String(refCode || "").trim();
  if (entry.kind === "refund" && cleanRef) {
    if (hasDb(env)) {
      try {
        await ensureAuthTables(env);
        const dupRow = await env.DB.prepare(
          `SELECT id FROM wallet_transactions
           WHERE lower(username) = ?1 AND kind = 'refund' AND ref_code = ?2
           LIMIT 1`
        ).bind(cleanU.toLowerCase(), cleanRef).first();
        if (dupRow) return;
      } catch {}
    }
    if (hasKv(env)) {
      try {
        const k = `wtx:${cleanU.toLowerCase()}`;
        const existing = (await env.KV.get(k, "json")) || [];
        if (Array.isArray(existing) && existing.some((it) => it && it.kind === "refund" && String(it.ref_code || "").trim() === cleanRef)) {
          return;
        }
      } catch {}
    }
  }

  if (hasDb(env)) {
    try {
      await ensureAuthTables(env);
      await env.DB.prepare(
        `INSERT INTO wallet_transactions (username, delta, balance_after, kind, note, ref_code, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`
      ).bind(
        entry.username,
        entry.delta,
        entry.balance_after,
        entry.kind,
        entry.note || null,
        entry.ref_code || null,
        entry.created_at
      ).run();
    } catch {}
  }

  if (hasKv(env)) {
    try {
      const k = `wtx:${cleanU.toLowerCase()}`;
      const existing = (await env.KV.get(k, "json")) || [];
      existing.unshift(entry);
      await env.KV.put(k, JSON.stringify(existing.slice(0, 100)));
    } catch {}
  }

  if (!globalThis.__miyanoWalletTx) {
    globalThis.__miyanoWalletTx = new Map();
  }
  const mKey = cleanU.toLowerCase();
  const mList = globalThis.__miyanoWalletTx.get(mKey) || [];
  mList.unshift(entry);
  globalThis.__miyanoWalletTx.set(mKey, mList.slice(0, 100));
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
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function extractBearerToken(request) {
  const authHeader = request.headers.get("Authorization") || "";
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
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

  if (hasKv(env)) {
    const byUser = await env.KV.get(`user:u:${lower}`, "json");
    if (byUser) return byUser;
    const mappedUser = await env.KV.get(`user:e:${lower}`);
    if (mappedUser) {
      const byEmailUser = await env.KV.get(`user:u:${String(mappedUser).toLowerCase()}`, "json");
      if (byEmailUser) return byEmailUser;
    }
  }

  const mem = getMemoryAuthStore().users;
  for (const u of mem.values()) {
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
      ).bind(
        userRec.username,
        userRec.email || null,
        userRec.password_hash,
        userRec.password_salt,
        Number(userRec.balance || 0),
        safeDep,
        userRec.created_at,
        userRec.updated_at
      ).run();
    }
  }

  if (hasKv(env)) {
    await env.KV.put(`user:u:${lowerU}`, JSON.stringify(userRec));
    if (lowerE) {
      await env.KV.put(`user:e:${lowerE}`, userRec.username);
    }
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

  if (hasKv(env)) {
    await env.KV.put(`sess:${token}`, JSON.stringify(sessionObj), { expirationTtl: 7 * 24 * 3600 });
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
    if (row && new Date(row.expires_at).getTime() > Date.now()) {
      return row;
    }
  }
  if (hasKv(env)) {
    const kvSess = await env.KV.get(`sess:${token}`, "json");
    if (kvSess && new Date(kvSess.expires_at).getTime() > Date.now()) {
      return kvSess;
    }
  }
  const memSess = getMemoryAuthStore().sessions.get(token);
  if (memSess && new Date(memSess.expires_at).getTime() > Date.now()) {
    return memSess;
  }
  return null;
}

async function deleteSessionToken(env, token) {
  if (!token) return;
  if (hasDb(env)) {
    await ensureAuthTables(env);
    await env.DB.prepare("DELETE FROM user_sessions WHERE token = ?1").bind(token).run();
  }
  if (hasKv(env)) {
    await env.KV.delete(`sess:${token}`);
  }
  getMemoryAuthStore().sessions.delete(token);
}

async function getAuthenticatedUserForRequest(request, env) {
  const token = extractBearerToken(request);
  if (!token) return null;
  const sess = await getSessionFromToken(env, token);
  if (!sess || !sess.username) return null;
  const user = await findUserByIdentifier(env, sess.username);
  return user || null;
}

function calcServerOrderPriceVnd(orderType, robuxAmount, plusMode = "auto") {
  const qty = Math.max(0, Number(robuxAmount) || 0);
  if (orderType === "robux-120h") {
    return Math.round((qty / 70) * 11000);
  }
  if (String(plusMode || "").toLowerCase() === "manual") {
    return Math.round((qty / 50) * 15000);
  }
  return Math.round((qty / 50) * 13000);
}

function isCancelledLikeStatus(statusStr) {
  const st = String(statusStr || "").toLowerCase().trim();
  if (!st) return false;
  return [
    "cancelled",
    "canceled",
    "refunded",
    "refund",
    "failed",
    "fail",
    "void",
    "rejected",
    "đã hủy",
    "da huy",
    "hủy",
    "huy",
    "hoàn tiền",
    "hoan tien"
  ].some((k) => st === k || st.includes(k));
}

async function hasExistingRefundTx(env, username, codes = []) {
  const cleanU = String(username || "").replace(/^@+/, "").trim().toLowerCase();
  const cleanCodes = [...new Set((codes || []).map((c) => String(c || "").trim()).filter(Boolean))];
  if (!cleanU || !cleanCodes.length) return false;

  if (hasDb(env)) {
    try {
      await ensureAuthTables(env);
      const placeholders = cleanCodes.map(() => "?").join(", ");
      const found = await env.DB.prepare(
        `SELECT id FROM wallet_transactions
         WHERE lower(username) = ? AND kind = 'refund' AND ref_code IN (${placeholders})
         LIMIT 1`
      ).bind(cleanU, ...cleanCodes).first();
      if (found) return true;
    } catch {}
  }

  if (hasKv(env)) {
    try {
      const kvList = (await env.KV.get(`wtx:${cleanU}`, "json")) || [];
      if (Array.isArray(kvList) && kvList.some((it) => it && it.kind === "refund" && cleanCodes.includes(String(it.ref_code || "").trim()))) {
        return true;
      }
    } catch {}
  }

  if (globalThis.__miyanoWalletTx && globalThis.__miyanoWalletTx.has(cleanU)) {
    const memList = globalThis.__miyanoWalletTx.get(cleanU) || [];
    if (memList.some((it) => it && it.kind === "refund" && cleanCodes.includes(String(it.ref_code || "").trim()))) {
      return true;
    }
  }

  return false;
}

async function refundOrderByCode(env, orderCode, fallbackUser = null, fallbackAmount = null) {
  const codeTrim = String(orderCode || "").trim();
  let row = null;

  if (hasDb(env) && codeTrim) {
    await ensureOrdersTable(env);
    row = await env.DB.prepare(
      `SELECT local_order_code, partner_order_code, web_username, order_type, robux_amount, price_vnd, plus_mode, refunded_at
       FROM orders
       WHERE partner_order_code = ? OR local_order_code = ?
       LIMIT 1`
    ).bind(codeTrim, codeTrim).first();
  }

  const targetWebUser = String(
    row?.web_username || fallbackUser || ""
  ).replace(/^@+/, "").trim();
  if (!targetWebUser) return { refunded: false, reason: "missing_web_username" };

  const agencyCode = String(row?.partner_order_code || "").trim();
  const localCodeFinal = String(row?.local_order_code || codeTrim || "").trim();
  const codeSet = [...new Set([agencyCode, codeTrim, localCodeFinal].map((c) => String(c || "").trim()).filter(Boolean))];
  const checkCodes = [...new Set([agencyCode, localCodeFinal, codeTrim].filter(Boolean))];
  const alreadyTx = await hasExistingRefundTx(env, targetWebUser, checkCodes);

  if ((row && row.refunded_at) || alreadyTx) {
    const uAlready = await findUserByIdentifier(env, targetWebUser);
    const balAlready = Math.max(0, Math.round(Number(uAlready?.balance || 0)));
    return {
      refunded: false,
      alreadyRefunded: true,
      username: uAlready?.username || targetWebUser,
      refunded_vnd: 0,
      balance: balAlready,
      balance_text: `${balAlready.toLocaleString("vi-VN")} VNĐ`
    };
  }

  const storedPrice = Number(row?.price_vnd);
  const fbAmt = Number(fallbackAmount);
  const refundAmount = Number.isFinite(storedPrice) && storedPrice > 0
    ? Math.round(storedPrice)
    : (Number.isFinite(fbAmt) && fbAmt > 0
      ? Math.round(fbAmt)
      : calcServerOrderPriceVnd(row?.order_type, row?.robux_amount, row?.plus_mode || "auto"));

  if (refundAmount <= 0) return { refunded: false, reason: "zero_amount" };

  const nowIso = new Date().toISOString();
  const refCodeFinal = agencyCode || localCodeFinal || "";

  if (hasDb(env) && codeSet.length) {
    const placeholders = codeSet.map(() => "?").join(", ");
    const sql = `
      UPDATE orders
      SET refunded_at = ?,
          price_vnd = COALESCE(price_vnd, ?),
          updated_at = ?
      WHERE refunded_at IS NULL
        AND (local_order_code IN (${placeholders}) OR partner_order_code IN (${placeholders}))
    `;
    const bindArgs = [nowIso, refundAmount, nowIso, ...codeSet, ...codeSet];
    const claimRes = await env.DB.prepare(sql).bind(...bindArgs).run();

    if (row && (!claimRes.meta || claimRes.meta.changes === 0)) {
      const uAlready = await findUserByIdentifier(env, targetWebUser);
      const balAlready = Math.max(0, Math.round(Number(uAlready?.balance || 0)));
      return {
        refunded: false,
        alreadyRefunded: true,
        username: uAlready?.username || targetWebUser,
        refunded_vnd: 0,
        balance: balAlready,
        balance_text: `${balAlready.toLocaleString("vi-VN")} VNĐ`
      };
    }
  }

  const user = await findUserByIdentifier(env, targetWebUser);
  if (!user) return { refunded: false, reason: "user_not_found" };

  const prevBal = Math.max(0, Math.round(Number(user.balance || 0)));
  const nextBal = prevBal + refundAmount;

  await saveUserRecord(env, {
    ...user,
    balance: nextBal,
    updated_at: nowIso
  }, true);
  await logWalletTransaction(
    env,
    user.username,
    refundAmount,
    nextBal,
    "refund",
    refCodeFinal
      ? `Hoàn tiền đơn (${refCodeFinal})`
      : "Hoàn tiền đơn",
    refCodeFinal
  );

  return {
    refunded: true,
    username: user.username,
    refunded_vnd: refundAmount,
    balance: nextBal,
    balance_text: `${nextBal.toLocaleString("vi-VN")} VNĐ`
  };
}

async function refundCancelledOrderIfNeeded(env, orderCode, nextStatus) {
  if (!orderCode || !isCancelledLikeStatus(nextStatus)) {
    return { refunded: false };
  }
  return await refundOrderByCode(env, orderCode);
}

function resolveOrderCodeForSync(row) {
  if (!row || typeof row !== "object") return "";
  return String(row.partner_order_code || "").trim();
}

async function saveOrderToD1(env, record) {
  if (!hasDb(env)) return;
  await ensureOrdersTable(env);
  await env.DB.prepare(`
    INSERT INTO orders (
      local_order_code, partner_order_code, order_type, username, user_id,
      gamepass_id, place_id, robux_amount, price_vnd, supplier, supplier_label,
      plus_mode, status, done_image, partner_note, supplier_payload, idempotency_key, raw_response, created_at, updated_at, web_username
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21)
    ON CONFLICT(local_order_code) DO UPDATE SET
      partner_order_code = COALESCE(excluded.partner_order_code, orders.partner_order_code),
      price_vnd = COALESCE(excluded.price_vnd, orders.price_vnd),
      supplier = COALESCE(excluded.supplier, orders.supplier),
      supplier_label = COALESCE(excluded.supplier_label, orders.supplier_label),
      plus_mode = COALESCE(excluded.plus_mode, orders.plus_mode),
      status = COALESCE(excluded.status, orders.status),
      done_image = COALESCE(excluded.done_image, orders.done_image),
      partner_note = COALESCE(excluded.partner_note, orders.partner_note),
      supplier_payload = COALESCE(excluded.supplier_payload, orders.supplier_payload),
      raw_response = excluded.raw_response,
      updated_at = excluded.updated_at,
      web_username = COALESCE(excluded.web_username, orders.web_username)
  `).bind(
    record.local_order_code,
    record.partner_order_code ?? null,
    record.order_type,
    record.username ?? null,
    record.user_id ?? null,
    record.gamepass_id ?? null,
    record.place_id ?? null,
    record.robux_amount,
    record.price_vnd ?? null,
    record.supplier ?? null,
    record.supplier_label ?? null,
    record.plus_mode ?? null,
    record.status || "pending",
    record.done_image ?? null,
    record.partner_note ?? null,
    record.supplier_payload ?? null,
    record.idempotency_key ?? null,
    record.raw_response ?? null,
    record.created_at,
    record.updated_at,
    record.web_username ?? null
  ).run();
}

async function updateOrderStatusInD1(env, orderCode, nextStatus, extra = {}) {
  if (!hasDb(env) || !orderCode) return;
  await ensureOrdersTable(env);
  const now = new Date().toISOString();
  await env.DB.prepare(`
    UPDATE orders
    SET status = COALESCE(?1, status),
        done_image = COALESCE(?2, done_image),
        partner_note = COALESCE(?3, partner_note),
        updated_at = ?4
    WHERE partner_order_code = ?5 OR local_order_code = ?5
  `).bind(
    nextStatus || null,
    extra.done_image || null,
    extra.partner_note || null,
    now,
    orderCode
  ).run();
}

async function submitOrderToSupplierNow(env, orderRow) {
  let savedPayload = {};
  try {
    savedPayload = orderRow.supplier_payload ? JSON.parse(orderRow.supplier_payload) : {};
  } catch {
    savedPayload = {};
  }

  const is120h = String(orderRow.order_type || "").toLowerCase() === "robux-120h";
  const endpoint = is120h ? "/orders/robux-120h" : "/orders/robux-plus";

  const body = is120h
    ? {
        gamepass_id: Number(savedPayload.gamepass_id ?? orderRow.gamepass_id),
        robux_amount: Number(savedPayload.robux_amount ?? orderRow.robux_amount),
        ...(savedPayload.supplier ? { supplier: savedPayload.supplier } : {}),
        ...(savedPayload.username ? { username: savedPayload.username } : {}),
        ...(savedPayload.place_id ? { place_id: Number(savedPayload.place_id) } : {}),
        ...(savedPayload.rate_id ? { rate_id: String(savedPayload.rate_id) } : {}),
        ...(savedPayload.webhook_url ? { webhook_url: String(savedPayload.webhook_url) } : {})
      }
    : {
        username: String(savedPayload.username ?? orderRow.username ?? "").trim(),
        robux_amount: Number(savedPayload.robux_amount ?? orderRow.robux_amount),
        ...(savedPayload.mode ? { mode: String(savedPayload.mode) } : {}),
        ...(savedPayload.rate_id ? { rate_id: String(savedPayload.rate_id) } : {}),
        ...(savedPayload.webhook_url ? { webhook_url: String(savedPayload.webhook_url) } : {}),
        ...(savedPayload.note ? { note: String(savedPayload.note) } : {})
      };

  const idempotencyKey =
    orderRow.idempotency_key ||
    savedPayload.idempotency_key ||
    crypto.randomUUID();

  const r = await callShouldcare(env, endpoint, {
    method: "POST",
    body,
    idempotencyKey
  });

  const outcome = evaluateAgencyOrderOutcome(r);
  const apiData = r.data?.data || {};
  const partnerCode = extractPartnerOrderCode(r.data) || orderRow.partner_order_code || null;
  const noteText = extractPartnerNoteText(r.data) || extractPartnerNoteText(apiData) || orderRow.partner_note || null;
  const doneImage = extractDoneImageUrl(r.data) || apiData.done_image || orderRow.done_image || null;
  const finalStatus = outcome.decision === "accepted" ? "agency_processing" : outcome.ui_status;
  const nowIso = new Date().toISOString();

  if (hasDb(env)) {
    await ensureOrdersTable(env);
    await env.DB.prepare(
      `UPDATE orders
       SET partner_order_code = COALESCE(?1, partner_order_code),
           status = ?2,
           done_image = COALESCE(?3, done_image),
           partner_note = COALESCE(?4, partner_note),
           raw_response = ?5,
           updated_at = ?6
       WHERE id = ?7`
    ).bind(
      partnerCode,
      finalStatus,
      doneImage,
      noteText,
      JSON.stringify(r.data),
      nowIso,
      orderRow.id
    ).run();
  }

  let refundInfo = null;
  if (outcome.should_refund && orderRow.web_username) {
    refundInfo = await refundOrderByCode(
      env,
      partnerCode || orderRow.local_order_code,
      orderRow.web_username,
      Number(orderRow.price_vnd || 0)
    );
  }

  return { r, outcome, partnerCode, noteText, finalStatus, refundInfo };
}

async function syncPendingOrdersFromShouldcare(env, rows, maxSync = 8) {
  if (!Array.isArray(rows) || !rows.length || !env || !env.SHOULDCARE_API_KEY) return rows;
  const terminalStatuses = new Set(["completed", "done", "success", "completed_order", "failed", "cancelled", "canceled", "refunded", "rejected"]);
  let syncedCount = 0;
  const updatedList = [...rows];

  for (let i = 0; i < updatedList.length; i++) {
    if (syncedCount >= maxSync) break;
    const row = updatedList[i];
    const st = String(row.status || "").toLowerCase().trim();
    if (st === "pending") continue;
    const hasImg = Boolean(row.done_image && String(row.done_image).trim());
    const hasNote = Boolean(row.partner_note && String(row.partner_note).trim());
    if (terminalStatuses.has(st) && hasImg && hasNote) continue;

    const code = resolveOrderCodeForSync(row);
    if (!code) continue;

    syncedCount++;
    try {
      const checkRes = await callShouldcare(env, `/orders/status?order_code=${encodeURIComponent(code)}`);
      const respData = checkRes && checkRes.data ? checkRes.data : {};
      const inner = respData.data && typeof respData.data === "object" ? respData.data : respData;
      const nextStatus = String(inner.status || respData.status || row.status || "").trim();
      const imgUrl = extractDoneImageUrl(respData) || row.done_image || null;
      const noteText = extractPartnerNoteText(respData) || row.partner_note || null;
      const mappedStatus = isCancelledLikeStatus(nextStatus) ? "rejected" : (nextStatus || row.status);
      const mappedColor = mappedStatus === "rejected"
        ? "red"
        : (["accepted", "agency_processing", "completed", "done", "success"].includes(String(mappedStatus || "").toLowerCase()) ? "green" : "yellow");

      if (nextStatus || imgUrl || noteText) {
        updatedList[i] = {
          ...row,
          status: mappedStatus,
          status_color: mappedColor,
          done_image: imgUrl || row.done_image || null,
          partner_note: noteText || row.partner_note || null,
          updated_at: new Date().toISOString()
        };
        if (hasDb(env)) {
          await updateOrderStatusInD1(env, code, mappedStatus || null, {
            done_image: imgUrl || null,
            partner_note: noteText || null
          });
          if (nextStatus) {
            await refundCancelledOrderIfNeeded(env, code, nextStatus);
          }
        }
      }
    } catch {}
  }

  return updatedList;
}

async function deductUserBalanceForOrder(env, username, amountVnd, refCode = "") {
  const cleanU = String(username || "").trim();
  const cost = Math.max(0, Math.round(Number(amountVnd) || 0));
  if (!cleanU || cost <= 0) {
    const u = await findUserByIdentifier(env, cleanU);
    const bal = Math.max(0, Math.round(Number(u?.balance || 0)));
    return { ok: true, balance: bal, deducted: 0 };
  }

  if (hasDb(env)) {
    await ensureAuthTables(env);
    const upd = await env.DB.prepare(
      `UPDATE users
       SET balance = balance - ?1, updated_at = ?2
       WHERE lower(username) = ?3 AND balance >= ?1`
    ).bind(cost, new Date().toISOString(), cleanU.toLowerCase()).run();

    if (!upd.meta || upd.meta.changes === 0) {
      const latest = await findUserByIdentifier(env, cleanU);
      const curBal = Math.max(0, Math.round(Number(latest?.balance || 0)));
      return {
        ok: false,
        message: `Số dư không đủ (${curBal.toLocaleString("vi-VN")} VNĐ < ${cost.toLocaleString("vi-VN")} VNĐ). Vui lòng nạp thêm tiền.`
      };
    }

    const refreshed = await findUserByIdentifier(env, cleanU);
    const nextBal = Math.max(0, Math.round(Number(refreshed?.balance || 0)));
    await saveUserRecord(env, refreshed, true);
    await logWalletTransaction(
      env,
      refreshed.username,
      -cost,
      nextBal,
      "order",
      `Trừ tiền đơn hàng (${cost.toLocaleString("vi-VN")} VNĐ)`,
      refCode
    );
    return { ok: true, balance: nextBal, deducted: cost };
  }

  const user = await findUserByIdentifier(env, cleanU);
  if (!user) {
    return { ok: false, message: "Không tìm thấy tài khoản người dùng" };
  }
  const currentBal = Math.max(0, Math.round(Number(user.balance || 0)));
  if (currentBal < cost) {
    return {
      ok: false,
      message: `Số dư không đủ (${currentBal.toLocaleString("vi-VN")} VNĐ < ${cost.toLocaleString("vi-VN")} VNĐ). Vui lòng nạp thêm tiền.`
    };
  }

  const nextBal = currentBal - cost;
  const updatedUser = {
    ...user,
    balance: nextBal,
    updated_at: new Date().toISOString()
  };
  await saveUserRecord(env, updatedUser, true);
  await logWalletTransaction(
    env,
    user.username,
    -cost,
    nextBal,
    "order",
    `Trừ tiền đơn hàng (${cost.toLocaleString("vi-VN")} VNĐ)`,
    refCode
  );
  return { ok: true, balance: nextBal, deducted: cost };
}

function normalizeAnyOrderRow(r, idx = 0) {
  if (!r || typeof r !== "object") return null;
  const partnerCode = r.partner_order_code ? String(r.partner_order_code).trim() : "";
  const localCode = r.local_order_code ? String(r.local_order_code).trim() : "";
  const code = String(
    partnerCode || r.order_code || localCode || r.code || r.orderCode || r.id || r.order_id || ("ĐƠN_" + (idx + 1))
  ).trim();
  const webUser = String(
    r.web_username || r.username || r.user || r.account || r.buyer || ""
  ).replace(/^@+/, "").trim();
  const robloxUser = String(
    r.username || r.roblox_username || r.roblox || r.target_username || r.ign || webUser || ""
  ).replace(/^@+/, "").trim();
  const robux = Math.max(0, Math.round(Number(r.robux_amount ?? r.robux ?? r.quantity ?? r.qty ?? 0) || 0));
  const amount = Math.max(0, Math.round(Number(r.price_vnd ?? r.amount ?? r.total_amount ?? r.price ?? r.money ?? 0) || 0));
  const pkgType = String(r.order_type || r.package_type || r.package || r.type || "plus").trim();
  const mode = String(r.plus_mode || r.mode || (pkgType === "robux-120h" || pkgType === "120h" ? "120h" : "auto")).trim();
  const status = String(r.status || r.state || "pending").trim();
  const note = String(r.partner_note || r.note || r.reason || r.message || "").trim();
  const createdAt = String(r.created_at || r.createdAt || r.time || r.date || "").trim();
  const updatedAt = String(r.updated_at || r.updatedAt || createdAt).trim();

  return {
    id: r.id ?? (idx + 1),
    local_order_code: localCode || code,
    partner_order_code: partnerCode || null,
    display_order_code: partnerCode || localCode || code,
    order_code: code,
    web_username: webUser,
    username: robloxUser,
    roblox_username: robloxUser,
    order_type: pkgType,
    package_type: pkgType,
    plus_mode: r.plus_mode || null,
    mode,
    gamepass_id: r.gamepass_id ?? null,
    robux_amount: robux,
    price_vnd: amount,
    amount,
    status,
    done_image: r.done_image || null,
    partner_note: r.partner_note || null,
    note,
    created_at: createdAt,
    updated_at: updatedAt
  };
}

async function listOrders(env, limit = 500) {
  const byKey = new Map();
  const maxItems = Math.min(1000, Math.max(1, Number(limit) || 500));

  const addOrder = (raw, idx) => {
    const norm = normalizeAnyOrderRow(raw, idx);
    if (!norm) return;
    const key = String(norm.local_order_code || norm.order_code || norm.id).toLowerCase();
    if (!byKey.has(key)) {
      byKey.set(key, norm);
    } else {
      const existing = byKey.get(key);
      byKey.set(key, {
        ...existing,
        partner_order_code: existing.partner_order_code || norm.partner_order_code,
        web_username: existing.web_username || norm.web_username,
        roblox_username: existing.roblox_username || norm.roblox_username,
        robux_amount: existing.robux_amount || norm.robux_amount,
        amount: existing.amount || norm.amount,
        done_image: existing.done_image || norm.done_image,
        partner_note: existing.partner_note || norm.partner_note,
        created_at: existing.created_at || norm.created_at
      });
    }
  };

  if (hasDb(env)) {
    try {
      await ensureOrdersTable(env);
      const res = await env.DB.prepare(
        `SELECT * FROM orders ORDER BY id DESC LIMIT ?1`
      ).bind(maxItems).all();
      (res.results || []).forEach((r, i) => addOrder(r, i));
    } catch {}
  }

  if (hasKv(env)) {
    const kvKeys = ["orders:list", "orders", "orders_all", "order_history"];
    for (const k of kvKeys) {
      try {
        const kvVal = await env.KV.get(k, "json");
        if (Array.isArray(kvVal)) {
          kvVal.forEach((r, i) => addOrder(r, i));
        }
      } catch {}
    }
  }

  getMemoryOrdersStore().forEach((r, i) => addOrder(r, i));
  return Array.from(byKey.values()).slice(0, maxItems);
}

async function createCardRecord(env, cardInput) {
  const now = new Date().toISOString();
  const code = String(cardInput.card_code || ("CRD" + Date.now().toString().slice(-8) + Math.floor(10 + Math.random() * 89)));
  const rec = {
    card_code: code,
    username: String(cardInput.username || "").replace(/^@+/, "").trim(),
    telco: String(cardInput.telco || "").trim(),
    serial: String(cardInput.serial || "").trim(),
    pin: String(cardInput.pin || "").trim(),
    declared_amount: Math.max(0, Math.round(Number(cardInput.declared_amount || 0))),
    credited_amount: Math.max(0, Math.round(Number(cardInput.credited_amount || 0))),
    status: String(cardInput.status || "pending").trim(),
    note: String(cardInput.note || "").trim(),
    created_at: now,
    updated_at: now
  };

  if (hasDb(env)) {
    try {
      await ensureCardsTable(env);
      await env.DB.prepare(`
        INSERT INTO card_topups (
          card_code, username, telco, serial, pin, declared_amount, credited_amount, status, note, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
      `).bind(
        rec.card_code, rec.username || null, rec.telco || null, rec.serial || null, rec.pin || null,
        rec.declared_amount, rec.credited_amount, rec.status, rec.note || null, rec.created_at, rec.updated_at
      ).run();
    } catch {}
  }

  if (hasKv(env)) {
    try {
      const list = (await env.KV.get("cards:list", "json")) || [];
      list.unshift(rec);
      await env.KV.put("cards:list", JSON.stringify(list.slice(0, 300)));
    } catch {}
  }

  const memCards = getMemoryCardsStore();
  memCards.unshift(rec);
  if (memCards.length > 300) memCards.length = 300;
  return rec;
}

async function listCards(env, limit = 500) {
  const byCode = new Map();
  const maxItems = Math.min(1000, Math.max(1, Number(limit) || 500));

  if (hasDb(env)) {
    try {
      await ensureCardsTable(env);
      const res = await env.DB.prepare(
        `SELECT * FROM card_topups ORDER BY id DESC LIMIT ?1`
      ).bind(maxItems).all();
      for (const r of (res.results || [])) {
        if (r && r.card_code) byCode.set(String(r.card_code), r);
      }
    } catch {}
  }

  if (hasKv(env)) {
    try {
      const kvList = (await env.KV.get("cards:list", "json")) || [];
      for (const r of kvList) {
        if (r && r.card_code && !byCode.has(String(r.card_code))) {
          byCode.set(String(r.card_code), r);
        }
      }
    } catch {}
  }

  for (const r of getMemoryCardsStore()) {
    if (r && r.card_code && !byCode.has(String(r.card_code))) {
      byCode.set(String(r.card_code), r);
    }
  }

  return Array.from(byCode.values()).slice(0, maxItems);
}

async function creditUserBalanceFromTopup(env, user, amountVnd, providerLabel = "Topup") {
  const cleanAmt = Math.max(0, Math.round(Number(amountVnd) || 0));
  const currentBal = Math.max(0, Math.round(Number(user.balance || 0)));
  const currentDep = Math.max(0, Math.round(Number(user.total_deposited || 0)));
  const nextBal = currentBal + cleanAmt;
  const nextDep = currentDep + cleanAmt;
  const updatedUser = {
    ...user,
    balance: nextBal,
    total_deposited: nextDep,
    updated_at: new Date().toISOString()
  };
  await saveUserRecord(env, updatedUser, true);
  await logWalletTransaction(
    env,
    user.username,
    cleanAmt,
    nextBal,
    "sepay_topup",
    `Nạp ${providerLabel} tự động (${cleanAmt.toLocaleString("vi-VN")} VNĐ)`,
    ""
  );
  return { prevBalance: currentBal, nextBalance: nextBal, credited: cleanAmt };
}

async function reviewCardRecord(env, cardCode, action, creditedAmountOverride = null, note = "") {
  const cleanCode = String(cardCode || "").trim();
  const isApprove = String(action || "").toLowerCase() === "approve" || String(action || "").toLowerCase() === "approved";
  const now = new Date().toISOString();
  const all = await listCards(env, 300);
  const target = all.find((c) => String(c.card_code) === cleanCode);
  if (!target) return null;

  const nextStatus = isApprove ? "approved" : "rejected";
  const finalCredited = isApprove
    ? Math.max(0, Math.round(Number(creditedAmountOverride ?? target.declared_amount ?? 0)))
    : 0;

  let walletAfter = null;
  if (isApprove && finalCredited > 0 && target.username && String(target.status).toLowerCase() !== "approved") {
    const u = await findUserByIdentifier(env, target.username);
    if (u) {
      const res = await creditUserBalanceFromTopup(env, u, finalCredited, "Thẻ cào");
      walletAfter = res.nextBalance;
    }
  }

  if (hasDb(env)) {
    try {
      await ensureCardsTable(env);
      await env.DB.prepare(
        `UPDATE card_topups SET status = ?1, credited_amount = ?2, note = CASE WHEN ?3 != '' THEN ?3 ELSE note END, updated_at = ?4 WHERE card_code = ?5`
      ).bind(nextStatus, finalCredited, String(note || ""), now, cleanCode).run();
    } catch {}
  }

  if (hasKv(env)) {
    try {
      const list = (await env.KV.get("cards:list", "json")) || [];
      for (const item of list) {
        if (item && String(item.card_code) === cleanCode) {
          item.status = nextStatus;
          item.credited_amount = finalCredited;
          if (note) item.note = String(note);
          item.updated_at = now;
        }
      }
      await env.KV.put("cards:list", JSON.stringify(list));
    } catch {}
  }

  for (const item of getMemoryCardsStore()) {
    if (item && String(item.card_code) === cleanCode) {
      item.status = nextStatus;
      item.credited_amount = finalCredited;
      if (note) item.note = String(note);
      item.updated_at = now;
    }
  }

  return {
    ...target,
    status: nextStatus,
    credited_amount: finalCredited,
    note: note || target.note || "",
    updated_at: now,
    wallet_balance: walletAfter
  };
}

function extractUsernameFromTransferContent(content) {
  const raw = String(content || "").trim();
  if (!raw) return "";

  const napDirectMatch = raw.match(/NAP\s*[:\-_#\/\s]*@?([a-zA-Z0-9_.-]{3,32})/i);
  if (napDirectMatch && napDirectMatch[1]) {
    return napDirectMatch[1].replace(/^@+/, "").trim();
  }

  const taggedMatch = raw.match(/(?:NAP\s*MIYANO|MIYANO|SEVQR|SEPAY|APIBANK|TOPUP|CK)\s*[:\-_#\/\s]*@?([a-zA-Z0-9_.-]{3,32})/i);
  if (taggedMatch && taggedMatch[1]) {
    return taggedMatch[1].replace(/^@+/, "").trim();
  }

  const atMatch = raw.match(/@([a-zA-Z0-9_.-]{3,32})/);
  if (atMatch && atMatch[1]) {
    return atMatch[1].trim();
  }

  return "";
}

function extractTokensFromTransferContent(content) {
  const raw = String(content || "").trim();
  if (!raw) return [];
  const tokens = [];
  const matches = raw.match(/[a-zA-Z0-9_.-]{3,32}/g) || [];
  const skipWords = new Set(["NAP", "MIYANO", "SEVQR", "SEPAY", "APIBANK", "TOPUP", "CK", "MBVCB", "FT", "MOMO", "ZALO", "VND"]);
  for (const m of matches) {
    const clean = m.replace(/^[._-]+|[._-]+$/g, "");
    if (!clean) continue;
    const upper = clean.toUpperCase();
    if (upper.startsWith("NAP") && clean.length > 3) {
      tokens.push(clean.slice(3));
    }
    if (clean.length >= 3 && !skipWords.has(upper)) {
      tokens.push(clean);
    }
  }
  return tokens;
}

async function resolveTargetUserForTopup(env, payload) {
  const candidates = [];
  const fullContent = `${payload.content || ""} ${payload.description || ""} ${payload.note || ""} ${payload.remark || ""}`.trim();
  const extracted = extractUsernameFromTransferContent(fullContent);
  if (extracted) candidates.push(extracted);

  for (const field of ["username", "user", "account", "target_username", "customer"]) {
    if (payload[field]) {
      candidates.push(String(payload[field]).replace(/^@+/, "").trim());
    }
  }

  for (const tok of extractTokensFromTransferContent(fullContent)) {
    candidates.push(tok);
  }

  for (const cand of candidates) {
    const found = await findUserByIdentifier(env, cand);
    if (found) return found;
  }

  if (hasDb(env) && fullContent) {
    await ensureAuthTables(env);
    const allUsers = await env.DB.prepare(
      "SELECT id, username, email, password_hash, password_salt, balance, COALESCE(total_deposited, 0) AS total_deposited, created_at, updated_at FROM users ORDER BY id DESC LIMIT 100"
    ).all();
    const list = allUsers.results || [];
    const lowerContent = fullContent.toLowerCase();
    for (const u of list) {
      if (u.username && u.username.length >= 3 && lowerContent.includes(String(u.username).toLowerCase())) {
        return u;
      }
    }
  }

  return null;
}

function verifyApibankAuth(request, env) {
  const expectedToken = getApibankToken(env);
  if (!expectedToken) return true;

  const authHeader = (request.headers.get("Authorization") || "").trim();
  const xToken = (
    request.headers.get("X-Api-Key") ||
    request.headers.get("X-Apibank-Token") ||
    request.headers.get("X-Token") ||
    request.headers.get("Api-Key") ||
    ""
  ).trim();
  const bearerMatch = authHeader.match(/^(?:Bearer|Apikey|Token)\s+(.+)$/i);
  const bearerToken = bearerMatch ? bearerMatch[1].trim() : authHeader;

  if (bearerToken === expectedToken || xToken === expectedToken) return true;

  try {
    const u = new URL(request.url);
    const qTok = u.searchParams.get("token") || u.searchParams.get("api_key") || "";
    if (qTok === expectedToken) return true;
  } catch {}

  return false;
}

function normalizeApibankTransactions(payload) {
  const root = payload && typeof payload === "object" ? payload : {};
  const listCandidates = [
    root.transactions,
    root.transactionHistory,
    root.transaction_history,
    root.items,
    root.list,
    root.records,
    root.data && root.data.transactions,
    root.data && root.data.transactionHistory,
    root.data && root.data.items,
    root.data && root.data.list,
    Array.isArray(root.data) ? root.data : null
  ];
  for (const cand of listCandidates) {
    if (Array.isArray(cand)) return cand;
  }
  if (root.id || root.transaction_id || root.transactionId || root.referenceCode || root.reference_code || root.amount || root.transferAmount || root.creditAmount) {
    return [root];
  }
  return [];
}

async function processSingleApibankItem(env, item, rawSourceText = "") {
  if (!item || typeof item !== "object") {
    return { ok: false, reason: "invalid_item" };
  }

  const rawTxId = String(
    item.id ||
    item.transaction_id ||
    item.transactionId ||
    item.transId ||
    item.refNo ||
    item.referenceCode ||
    item.reference_code ||
    ""
  ).trim();
  const txId = `APIBANK_${rawTxId || (Date.now() + "_" + Math.random().toString(36).slice(2, 8))}`;

  const rawType = String(
    item.transferType ||
    item.transfer_type ||
    item.type ||
    item.io ||
    item.direction ||
    "in"
  ).toLowerCase().trim();
  const isOutgoing = ["out", "debit", "withdrawal", "send", "spent", "-"].includes(rawType);

  const amtCandidate =
    item.transferAmount ??
    item.transfer_amount ??
    item.creditAmount ??
    item.credit_amount ??
    item.amount ??
    item.money ??
    item.value ??
    0;
  const amount = Math.round(Number(String(amtCandidate).replace(/[^\d.-]/g, "")) || 0);

  const content = String(
    item.content ||
    item.description ||
    item.addInfo ||
    item.remark ||
    item.narration ||
    item.note ||
    item.comment ||
    ""
  ).trim();
  const gateway = String(item.gateway || item.bank || item.bankName || item.bank_name || "APIBank-MBBank").trim();
  const accountNumber = String(item.accountNumber || item.account_number || item.accountNo || item.va || "").trim();
  const referenceCode = String(item.referenceCode || item.reference_code || item.refNo || rawTxId || "").trim();
  const serializedItem = rawSourceText || JSON.stringify(item);

  if (hasDb(env)) {
    await ensureSepayTables(env);
    const existingById = await env.DB.prepare(
      "SELECT id, matched_username, credited_amount, status FROM sepay_transactions WHERE sepay_tx_id = ?1 LIMIT 1"
    ).bind(txId).first();
    if (existingById) {
      return {
        ok: true,
        duplicate: true,
        transaction_id: txId,
        credited_amount: Number(existingById.credited_amount || 0),
        username: existingById.matched_username || null
      };
    }

    if (referenceCode) {
      const existingByRef = await env.DB.prepare(
        "SELECT id, matched_username, credited_amount, status FROM sepay_transactions WHERE reference_code = ?1 AND status = 'credited' LIMIT 1"
      ).bind(referenceCode).first();
      if (existingByRef) {
        return {
          ok: true,
          duplicate: true,
          transaction_id: txId,
          credited_amount: Number(existingByRef.credited_amount || 0),
          username: existingByRef.matched_username || null
        };
      }
    }
  }

  if (isOutgoing || amount < 0) {
    if (hasDb(env)) {
      await ensureSepayTables(env);
      await env.DB.prepare(`
        INSERT OR IGNORE INTO sepay_transactions (
          sepay_tx_id, reference_code, gateway, account_number, transfer_type,
          transfer_amount, content, matched_username, credited_amount, status, raw_payload, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
      `).bind(
        txId, referenceCode || null, gateway, accountNumber || null, "out",
        Math.abs(amount), content, null, 0, "ignored_outgoing", serializedItem, new Date().toISOString()
      ).run();
    }
    return { ok: true, ignored: true, transaction_id: txId };
  }

  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, reason: "invalid_amount", transaction_id: txId };
  }

  const targetUser = await resolveTargetUserForTopup(env, {
    ...item,
    content
  });

  if (!targetUser) {
    if (hasDb(env)) {
      await ensureSepayTables(env);
      await env.DB.prepare(`
        INSERT OR IGNORE INTO sepay_transactions (
          sepay_tx_id, reference_code, gateway, account_number, transfer_type,
          transfer_amount, content, matched_username, credited_amount, status, raw_payload, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
      `).bind(
        txId, referenceCode || null, gateway, accountNumber || null, "in",
        amount, content, null, 0, "unmatched_user", serializedItem, new Date().toISOString()
      ).run();
    }
    return { ok: true, credited: false, unmatched: true, transaction_id: txId, amount };
  }

  const creditRes = await creditUserBalanceFromTopup(env, targetUser, amount, "APIBank");
  if (hasDb(env)) {
    await ensureSepayTables(env);
    await env.DB.prepare(`
      INSERT OR IGNORE INTO sepay_transactions (
        sepay_tx_id, reference_code, gateway, account_number, transfer_type,
        transfer_amount, content, matched_username, credited_amount, status, raw_payload, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
    `).bind(
      txId,
      referenceCode || null,
      gateway,
      accountNumber || null,
      "in",
      amount,
      content,
      targetUser.username,
      creditRes.credited,
      "credited",
      serializedItem,
      new Date().toISOString()
    ).run();
  }

  return {
    ok: true,
    credited: true,
    transaction_id: txId,
    username: targetUser.username,
    credited_amount: creditRes.credited,
    balance: creditRes.nextBalance
  };
}

async function handleApibankWebhook(request, env, origin) {
  const rawBody = await request.text();
  let bodyJson = null;
  try {
    bodyJson = JSON.parse(rawBody);
  } catch {
    bodyJson = null;
  }

  const bodyToken = bodyJson && typeof bodyJson === "object"
    ? String(bodyJson.token || bodyJson.api_key || bodyJson.apiKey || "").trim()
    : "";
  const expectedToken = getApibankToken(env);

  if (!verifyApibankAuth(request, env) && (!expectedToken || bodyToken !== expectedToken)) {
    await logWebhookToD1(env, "APIBANK_UNAUTHORIZED", false, rawBody);
    return jsonRes({ status: false, success: false, message: "APIBank token không hợp lệ" }, 401, origin);
  }

  if (!bodyJson || typeof bodyJson !== "object") {
    return jsonRes({ status: false, success: false, message: "Payload JSON APIBank không hợp lệ" }, 400, origin);
  }

  const items = normalizeApibankTransactions(bodyJson);
  if (!items.length) {
    await logWebhookToD1(env, "APIBANK_EMPTY", true, rawBody);
    return jsonRes({ status: true, success: true, message: "Đã nhận webhook APIBank nhưng không có giao dịch để xử lý" }, 200, origin);
  }

  const results = [];
  for (const it of items) {
    const res = await processSingleApibankItem(env, it, items.length === 1 ? rawBody : JSON.stringify(it));
    results.push(res);
  }

  const firstTxId = results[0] && results[0].transaction_id ? results[0].transaction_id : "APIBANK_WEBHOOK";
  await logWebhookToD1(env, firstTxId, true, rawBody);

  const creditedItems = results.filter((r) => r && r.credited);
  const lastCredited = creditedItems[creditedItems.length - 1] || null;

  return jsonRes({
    status: true,
    success: true,
    provider: "apibank",
    credited: creditedItems.length > 0,
    processed_count: results.length,
    credited_count: creditedItems.length,
    results,
    ...(lastCredited
      ? {
          data: {
            transaction_id: lastCredited.transaction_id,
            username: lastCredited.username,
            credited_amount: lastCredited.credited_amount,
            balance: lastCredited.balance,
            balance_text: `${Number(lastCredited.balance || 0).toLocaleString("vi-VN")} VNĐ`
          }
        }
      : {})
  }, 200, origin);
}

async function syncApibankHistoryFromUpstream(env, extraParams = "") {
  const token = getApibankToken(env);
  let historyUrl = getApibankHistoryUrl(env);
  if (extraParams) {
    historyUrl += (historyUrl.includes("?") ? "&" : "?") + extraParams.replace(/^\?+/, "");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(historyUrl, {
      method: "GET",
      headers: {
        "Accept": "application/json",
        ...(token ? { "Authorization": `Bearer ${token}`, "X-Api-Key": token } : {})
      },
      signal: controller.signal
    });
    const text = await res.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        ok: false,
        status: res.status || 502,
        message: "APIBank lịch sử giao dịch không trả về JSON hợp lệ",
        raw: text.slice(0, 300)
      };
    }

    const items = normalizeApibankTransactions(parsed);
    const processed = [];
    for (const it of items) {
      processed.push(await processSingleApibankItem(env, it, JSON.stringify(it)));
    }

    return {
      ok: res.ok,
      status: res.ok ? 200 : (res.status || 502),
      total_fetched: items.length,
      credited_count: processed.filter((p) => p && p.credited).length,
      duplicate_count: processed.filter((p) => p && p.duplicate).length,
      unmatched_count: processed.filter((p) => p && p.unmatched).length,
      results: processed
    };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      message: `Lỗi gọi API lịch sử giao dịch APIBank: ${err && err.message ? err.message : "network error"}`
    };
  } finally {
    clearTimeout(timer);
  }
}

function verifySepayAuth(request, env) {
  const expectedKey = getSepayApiKey(env);
  if (!expectedKey) return true;

  const authHeader = (request.headers.get("Authorization") || "").trim();
  const xApiKey = (
    request.headers.get("X-Api-Key") ||
    request.headers.get("X-Sepay-Api-Key") ||
    request.headers.get("Api-Key") ||
    ""
  ).trim();

  const bearerMatch = authHeader.match(/^(?:Apikey|Bearer)\s+(.+)$/i);
  const bearerToken = bearerMatch ? bearerMatch[1].trim() : authHeader;

  if (bearerToken === expectedKey || xApiKey === expectedKey) {
    return true;
  }

  try {
    const u = new URL(request.url);
    if (u.searchParams.get("api_key") === expectedKey) return true;
  } catch {}

  return false;
}

async function handleSepayWebhook(request, env, origin) {
  const rawBody = await request.text();
  let bodyJson = null;
  try {
    bodyJson = JSON.parse(rawBody);
  } catch {
    bodyJson = null;
  }

  const bodyKey = bodyJson && typeof bodyJson === "object"
    ? String(bodyJson.api_key || bodyJson.apiKey || bodyJson.token || "").trim()
    : "";
  const expectedKey = getSepayApiKey(env);

  if (!verifySepayAuth(request, env) && (!expectedKey || bodyKey !== expectedKey)) {
    await logWebhookToD1(env, "SEPAY_UNAUTHORIZED", false, rawBody);
    return jsonRes({ status: false, success: false, message: "SePay API key không hợp lệ" }, 401, origin);
  }

  if (!bodyJson || typeof bodyJson !== "object") {
    return jsonRes({ status: false, success: false, message: "Payload JSON SePay không hợp lệ" }, 400, origin);
  }

  const txId = String(
    bodyJson.id ||
    bodyJson.transaction_id ||
    bodyJson.referenceCode ||
    bodyJson.reference_code ||
    bodyJson.code ||
    ""
  ).trim() || `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const transferType = String(bodyJson.transferType || bodyJson.transfer_type || "in").toLowerCase();
  const amount = Math.round(Number(bodyJson.transferAmount ?? bodyJson.amount ?? 0));
  const content = String(bodyJson.content || bodyJson.description || bodyJson.note || "").trim();
  const gateway = String(bodyJson.gateway || bodyJson.bank_name || "SePay").trim();
  const accountNumber = String(bodyJson.accountNumber || bodyJson.account_number || "").trim();
  const referenceCode = String(bodyJson.referenceCode || bodyJson.reference_code || "").trim();

  if (hasDb(env)) {
    await ensureSepayTables(env);
    const existingTx = await env.DB.prepare(
      "SELECT id, matched_username, credited_amount, status FROM sepay_transactions WHERE sepay_tx_id = ?1 LIMIT 1"
    ).bind(txId).first();

    if (existingTx) {
      await logWebhookToD1(env, `SEPAY_DUP_${txId}`, true, rawBody);
      return jsonRes({
        status: true,
        success: true,
        duplicate: true,
        message: "Giao dịch SePay đã được xử lý trước đó",
        transaction_id: txId,
        credited_amount: Number(existingTx.credited_amount || 0),
        username: existingTx.matched_username || null
      }, 200, origin);
    }
  }

  if (transferType && transferType !== "in" && transferType !== "credit") {
    if (hasDb(env)) {
      await ensureSepayTables(env);
      await env.DB.prepare(`
        INSERT OR IGNORE INTO sepay_transactions (
          sepay_tx_id, reference_code, gateway, account_number, transfer_type,
          transfer_amount, content, matched_username, credited_amount, status, raw_payload, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
      `).bind(
        txId, referenceCode || null, gateway, accountNumber || null, transferType,
        amount, content, null, 0, "ignored_outgoing", rawBody, new Date().toISOString()
      ).run();
    }
    await logWebhookToD1(env, `SEPAY_OUT_${txId}`, true, rawBody);
    return jsonRes({
      status: true,
      success: true,
      ignored: true,
      message: "Bỏ qua giao dịch không phải tiền vào"
    }, 200, origin);
  }

  if (!Number.isFinite(amount) || amount <= 0) {
    return jsonRes({
      status: false,
      success: false,
      message: "Số tiền chuyển khoản không hợp lệ"
    }, 400, origin);
  }

  const targetUser = await resolveTargetUserForTopup(env, bodyJson);
  if (!targetUser) {
    if (hasDb(env)) {
      await ensureSepayTables(env);
      await env.DB.prepare(`
        INSERT OR IGNORE INTO sepay_transactions (
          sepay_tx_id, reference_code, gateway, account_number, transfer_type,
          transfer_amount, content, matched_username, credited_amount, status, raw_payload, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
      `).bind(
        txId, referenceCode || null, gateway, accountNumber || null, transferType,
        amount, content, null, 0, "unmatched_user", rawBody, new Date().toISOString()
      ).run();
    }
    await logWebhookToD1(env, `SEPAY_UNMATCHED_${txId}`, true, rawBody);
    return jsonRes({
      status: true,
      success: true,
      credited: false,
      message: "Đã nhận giao dịch SePay nhưng chưa khớp tài khoản người dùng",
      transaction_id: txId,
      amount
    }, 200, origin);
  }

  const creditRes = await creditUserBalanceFromTopup(env, targetUser, amount, "SePay");

  if (hasDb(env)) {
    await ensureSepayTables(env);
    await env.DB.prepare(`
      INSERT OR IGNORE INTO sepay_transactions (
        sepay_tx_id, reference_code, gateway, account_number, transfer_type,
        transfer_amount, content, matched_username, credited_amount, status, raw_payload, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
    `).bind(
      txId,
      referenceCode || null,
      gateway,
      accountNumber || null,
      transferType,
      amount,
      content,
      targetUser.username,
      creditRes.credited,
      "credited",
      rawBody,
      new Date().toISOString()
    ).run();
  }

  await logWebhookToD1(env, `SEPAY_${txId}`, true, rawBody);

  return jsonRes({
    status: true,
    success: true,
    credited: true,
    message: `Đã tự động cộng ${creditRes.credited.toLocaleString("vi-VN")} VNĐ cho tài khoản @${targetUser.username}`,
    data: {
      transaction_id: txId,
      username: targetUser.username,
      credited_amount: creditRes.credited,
      previous_balance: creditRes.prevBalance,
      balance: creditRes.nextBalance,
      balance_text: `${creditRes.nextBalance.toLocaleString("vi-VN")} VNĐ`
    }
  }, 200, origin);
}

async function buildTopDepositorsFromD1(env, limit = 10) {
  const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 50);
  const aggregated = new Map();

  if (hasDb(env)) {
    try {
      await ensureSepayTables(env);
      const sRes = await env.DB.prepare(`
        SELECT
          matched_username AS username,
          SUM(CASE WHEN credited_amount > 0 THEN credited_amount ELSE transfer_amount END) AS total_amount,
          COUNT(*) AS tx_count
        FROM sepay_transactions
        WHERE matched_username IS NOT NULL
          AND TRIM(matched_username) != ''
          AND status = 'credited'
        GROUP BY LOWER(TRIM(matched_username))
        ORDER BY total_amount DESC
        LIMIT ?1
      `).bind(safeLimit).all();

      for (const r of (sRes.results || [])) {
        const u = String(r.username || "").replace(/^@+/, "").trim();
        const amt = Math.max(0, Math.round(Number(r.total_amount || 0)));
        const cnt = Math.max(0, Math.round(Number(r.tx_count || 0)));
        if (u && amt > 0) {
          aggregated.set(u.toLowerCase(), {
            username: u,
            total_deposited: amt,
            tx_count: cnt
          });
        }
      }
    } catch {}

    try {
      await ensureAuthTables(env);
      const wRes = await env.DB.prepare(`
        SELECT
          username,
          SUM(delta) AS total_amount,
          COUNT(*) AS tx_count
        FROM wallet_transactions
        WHERE delta > 0
          AND kind IN ('sepay_topup', 'topup', 'deposit')
        GROUP BY LOWER(TRIM(username))
        ORDER BY total_amount DESC
        LIMIT ?1
      `).bind(safeLimit).all();

      for (const r of (wRes.results || [])) {
        const u = String(r.username || "").replace(/^@+/, "").trim();
        const amt = Math.max(0, Math.round(Number(r.total_amount || 0)));
        const cnt = Math.max(0, Math.round(Number(r.tx_count || 0)));
        if (u && amt > 0) {
          const prev = aggregated.get(u.toLowerCase());
          if (!prev || amt > prev.total_deposited) {
            aggregated.set(u.toLowerCase(), {
              username: u,
              total_deposited: amt,
              tx_count: Math.max(prev ? prev.tx_count : 0, cnt)
            });
          }
        }
      }
    } catch {}

    try {
      await ensureAuthTables(env);
      await ensureUsersTotalDepositedColumn(env);
      const uRes = await env.DB.prepare(`
        SELECT username, COALESCE(total_deposited, 0) AS total_deposited
        FROM users
        WHERE COALESCE(total_deposited, 0) > 0
        ORDER BY total_deposited DESC
        LIMIT ?1
      `).bind(safeLimit).all();

      for (const r of (uRes.results || [])) {
        const u = String(r.username || "").replace(/^@+/, "").trim();
        const amt = Math.max(0, Math.round(Number(r.total_deposited || 0)));
        if (u && amt > 0) {
          const key = u.toLowerCase();
          const prev = aggregated.get(key);
          if (!prev) {
            aggregated.set(key, {
              username: u,
              total_deposited: amt,
              tx_count: 1
            });
          } else {
            prev.total_deposited = Math.max(prev.total_deposited, amt);
          }
        }
      }
    } catch {}
  }

  return Array.from(aggregated.values())
    .sort((a, b) => b.total_deposited - a.total_deposited)
    .slice(0, safeLimit);
}

async function listAllUsersForAdmin(env, limit = 200) {
  const map = new Map();

  if (hasDb(env)) {
    try {
      await ensureAuthTables(env);
      await ensureUsersTotalDepositedColumn(env);
      const res = await env.DB.prepare(
        `SELECT id, username, email, balance, COALESCE(total_deposited, 0) AS total_deposited, created_at, updated_at
         FROM users ORDER BY id DESC LIMIT ?1`
      ).bind(Math.min(500, Math.max(1, Number(limit) || 200))).all();
      for (const r of (res.results || [])) {
        if (!r || !r.username) continue;
        map.set(String(r.username).toLowerCase(), {
          id: r.id,
          username: r.username,
          email: r.email || "",
          balance: Math.max(0, Math.round(Number(r.balance || 0))),
          total_deposited: Math.max(0, Math.round(Number(r.total_deposited || 0))),
          created_at: r.created_at || "",
          updated_at: r.updated_at || ""
        });
      }
    } catch {}
  }

  if (hasKv(env) && typeof env.KV.list === "function") {
    try {
      const listed = await env.KV.list({ prefix: "user:u:" });
      for (const k of (listed.keys || [])) {
        const rec = await env.KV.get(k.name, "json");
        if (rec && rec.username) {
          const key = String(rec.username).toLowerCase();
          if (!map.has(key)) {
            map.set(key, {
              id: rec.id || null,
              username: rec.username,
              email: rec.email || "",
              balance: Math.max(0, Math.round(Number(rec.balance || 0))),
              total_deposited: Math.max(0, Math.round(Number(rec.total_deposited || 0))),
              created_at: rec.created_at || "",
              updated_at: rec.updated_at || ""
            });
          }
        }
      }
    } catch {}
  }

  for (const [k, u] of getMemoryAuthStore().users.entries()) {
    if (!map.has(k) && u && u.username) {
      map.set(k, {
        id: u.id || null,
        username: u.username,
        email: u.email || "",
        balance: Math.max(0, Math.round(Number(u.balance || 0))),
        total_deposited: Math.max(0, Math.round(Number(u.total_deposited || 0))),
        created_at: u.created_at || "",
        updated_at: u.updated_at || ""
      });
    }
  }

  return Array.from(map.values()).slice(0, limit);
}

async function handleAuthRoutes(request, env, url, origin) {
  if (url.pathname === "/api/auth/register" && request.method === "POST") {
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);

    const username = String(body.username || "").trim();
    const email = String(body.email || body.gmail || "").trim().toLowerCase();
    const password = String(body.password || "");

    if (!username || username.length < 3 || !/^[a-zA-Z0-9_.-]+$/.test(username)) {
      return jsonRes({
        status: false,
        message: "Tên tài khoản phải từ 3 ký tự trở lên và chỉ gồm chữ, số, _, ., -"
      }, 400, origin);
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return jsonRes({ status: false, message: "Vui lòng nhập địa chỉ Gmail hợp lệ" }, 400, origin);
    }
    if (password.length < 6) {
      return jsonRes({ status: false, message: "Mật khẩu phải có ít nhất 6 ký tự" }, 400, origin);
    }

    const existingUser = await findUserByIdentifier(env, username);
    if (existingUser) {
      return jsonRes({ status: false, message: "Tên tài khoản đã tồn tại" }, 409, origin);
    }
    const existingEmail = await findUserByIdentifier(env, email);
    if (existingEmail) {
      return jsonRes({ status: false, message: "Gmail này đã được đăng ký tài khoản khác" }, 409, origin);
    }

    const now = new Date().toISOString();
    const { saltHex, hashHex } = await hashPasswordWithSalt(password);
    const newUser = {
      username,
      email,
      password_hash: hashHex,
      password_salt: saltHex,
      balance: 0,
      total_deposited: 0,
      created_at: now,
      updated_at: now
    };

    await saveUserRecord(env, newUser, false);
    const session = await createAndSaveSession(env, username, email);

    return jsonRes({
      status: true,
      message: "Đăng ký tài khoản thành công",
      data: {
        username,
        email,
        balance: 0,
        balance_text: "0 VNĐ",
        token: session.token
      }
    }, 201, origin);
  }

  if (url.pathname === "/api/auth/login" && request.method === "POST") {
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);

    const identifier = String(body.username || body.email || body.gmail || "").trim();
    const password = String(body.password || "");
    if (!identifier || !password) {
      return jsonRes({ status: false, message: "Vui lòng nhập tài khoản/Gmail và mật khẩu" }, 400, origin);
    }

    const user = await findUserByIdentifier(env, identifier);
    if (!user) {
      return jsonRes({ status: false, message: "Không tìm thấy tài khoản hoặc Gmail này" }, 401, origin);
    }

    const { hashHex } = await hashPasswordWithSalt(password, user.password_salt);
    if (hashHex !== user.password_hash) {
      return jsonRes({ status: false, message: "Mật khẩu không chính xác" }, 401, origin);
    }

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

  if (url.pathname === "/api/auth/logout" && request.method === "POST") {
    const token = extractBearerToken(request);
    await deleteSessionToken(env, token);
    return jsonRes({ status: true, message: "Đã đăng xuất" }, 200, origin);
  }

  if (url.pathname === "/api/auth/me" && request.method === "GET") {
    const token = extractBearerToken(request);
    const sess = await getSessionFromToken(env, token);
    if (!sess) {
      return jsonRes({ status: false, message: "Chưa đăng nhập hoặc phiên đã hết hạn" }, 401, origin);
    }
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

  if ((url.pathname === "/api/auth/forgot-password" || url.pathname === "/api/auth/reset-password") && request.method === "POST") {
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);

    const identifier = String(body.identifier || body.username || body.email || body.gmail || "").trim();
    const newPassword = String(body.new_password || body.password || "");

    if (!identifier) {
      return jsonRes({ status: false, message: "Vui lòng nhập tên tài khoản hoặc Gmail" }, 400, origin);
    }

    const user = await findUserByIdentifier(env, identifier);
    if (!user) {
      return jsonRes({ status: false, message: "Không tìm thấy tài khoản khớp với thông tin đã nhập" }, 404, origin);
    }

    if (newPassword) {
      if (newPassword.length < 6) {
        return jsonRes({ status: false, message: "Mật khẩu mới phải có ít nhất 6 ký tự" }, 400, origin);
      }
      const { saltHex, hashHex } = await hashPasswordWithSalt(newPassword);
      const updatedUser = {
        ...user,
        password_hash: hashHex,
        password_salt: saltHex,
        updated_at: new Date().toISOString()
      };
      await saveUserRecord(env, updatedUser, true);
      return jsonRes({
        status: true,
        message: `Đã đặt lại mật khẩu mới cho tài khoản @${user.username}. Bạn có thể đăng nhập ngay bây giờ.`
      }, 200, origin);
    }

    return jsonRes({
      status: true,
      message: `Đã tìm thấy tài khoản @${user.username} (${user.email || "chưa có Gmail"}). Nhập MẬT KHẨU MỚI và bấm nút để đặt lại mật khẩu ngay.`
    }, 200, origin);
  }

  return null;
}

async function handleRobloxRoutes(request, env, url, origin) {
  let username = (url.searchParams.get("username") || "").trim();
  let jsonBody = null;
  if (request.method === "POST" || request.method === "PUT") {
    jsonBody = await readJsonBody(request);
    if (!username && jsonBody && typeof jsonBody === "object") {
      username = String(jsonBody.username || "").trim();
    }
  }
  if (!username) {
    return jsonRes({ status: false, message: "Thiếu tham số username" }, 400, origin);
  }

  if (url.pathname === "/api/roblox/user" && request.method === "GET") {
    const r = await callShouldcare(env, `/roblox/user?username=${encodeURIComponent(username)}`);
    return jsonRes(r.data, r.status, origin);
  }

  if (url.pathname === "/api/roblox/gamepasses" && request.method === "GET") {
    const r = await callShouldcare(env, `/roblox/gamepasses?username=${encodeURIComponent(username)}`);
    return jsonRes(r.data, r.status, origin);
  }

  if (url.pathname === "/api/roblox/check-plus" && (request.method === "GET" || request.method === "POST")) {
    const r = await callShouldcare(env, "/roblox/check-plus", {
      method: "POST",
      body: { username }
    });
    return jsonRes(r.data, r.status, origin);
  }

  return null;
}

async function handleOrderRoutes(request, env, url, origin) {
  if (url.pathname === "/api/orders/robux-120h" && request.method === "POST") {
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);

    const gamepassId = Number(body.gamepass_id);
    const robuxAmount = Number(body.robux_amount);
    if (!Number.isInteger(gamepassId) || gamepassId <= 0) {
      return jsonRes({ status: false, message: "gamepass_id không hợp lệ" }, 400, origin);
    }
    if (!Number.isInteger(robuxAmount) || robuxAmount < MIN_120H_ROBUX) {
      return jsonRes({
        status: false,
        message: `Số lượng Robux 120H tối thiểu là ${MIN_120H_ROBUX} Robux`
      }, 400, origin);
    }

    const authUser = await getAuthenticatedUserForRequest(request, env);
    const webUsername = String(
      authUser?.username || body.web_username || body.account_username || body.customer_username || ""
    ).replace(/^@+/, "").trim() || null;

    const computedPrice = calcServerOrderPriceVnd("robux-120h", robuxAmount);

    const localCode = `120H_${Date.now().toString(36).toUpperCase()}`;
    const now = new Date().toISOString();

    let balanceAfterDeduct = null;
    if (webUsername) {
      const dedCheck = await deductUserBalanceForOrder(env, webUsername, computedPrice, localCode);
      if (!dedCheck.ok) {
        return jsonRes({ status: false, message: dedCheck.message }, 400, origin);
      }
      balanceAfterDeduct = dedCheck.balance;
    }

    const payload = {
      gamepass_id: gamepassId,
      robux_amount: robuxAmount
    };
    if (body.supplier) payload.supplier = String(body.supplier);
    if (body.username) payload.username = String(body.username).trim();
    if (body.place_id) payload.place_id = Number(body.place_id);
    if (body.rate_id) payload.rate_id = String(body.rate_id);
    if (body.webhook_url) payload.webhook_url = String(body.webhook_url);

    const idempotencyKey =
      request.headers.get("Idempotency-Key") ||
      request.headers.get("X-Idempotency-Key") ||
      body.idempotency_key ||
      crypto.randomUUID();

    const pendingPayload = { ...payload, idempotency_key: idempotencyKey };
    const initNote120 = `Đang chờ duyệt trên Discord & Admin (chưa gửi nhà cung cấp)`;

    await saveOrderToD1(env, {
      web_username: webUsername,
      local_order_code: localCode,
      partner_order_code: null,
      order_type: "robux-120h",
      username: payload.username || null,
      user_id: null,
      gamepass_id: gamepassId,
      place_id: payload.place_id || null,
      robux_amount: robuxAmount,
      price_vnd: computedPrice,
      supplier: payload.supplier || null,
      supplier_label: null,
      plus_mode: null,
      status: "pending",
      done_image: null,
      partner_note: initNote120,
      supplier_payload: JSON.stringify(pendingPayload),
      idempotency_key: idempotencyKey,
      raw_response: null,
      created_at: now,
      updated_at: now
    });

    const orderRec120 = {
      web_username: webUsername,
      local_order_code: localCode,
      partner_order_code: null,
      order_type: "robux-120h",
      username: payload.username || null,
      gamepass_id: gamepassId,
      robux_amount: robuxAmount,
      price_vnd: computedPrice,
      plus_mode: null,
      status: "pending",
      partner_note: initNote120,
      created_at: now,
      updated_at: now
    };
    if (request.ctx && typeof request.ctx.waitUntil === "function") {
      request.ctx.waitUntil(notifyDiscordNewOrderDirect(env, orderRec120));
    } else {
      await notifyDiscordNewOrderDirect(env, orderRec120);
    }

    const balText = typeof balanceAfterDeduct === "number"
      ? `${balanceAfterDeduct.toLocaleString("vi-VN")} VNĐ`
      : undefined;

    return jsonRes({
      status: true,
      success: true,
      pending_approval: true,
      order_code: localCode,
      local_order_code: localCode,
      order_status: "pending",
      ui_color: "yellow",
      accepted: false,
      refunded: false,
      refund_amount: 0,
      price_vnd: computedPrice,
      deducted_vnd: computedPrice,
      partner_note: initNote120,
      message: "Đã gửi yêu cầu đặt Robux 120h chờ duyệt",
      order: orderRec120,
      data: {
        order_code: localCode,
        local_order_code: localCode,
        status: "pending",
        order_type: "robux-120h",
        gamepass_id: gamepassId,
        robux_amount: robuxAmount,
        price_vnd: computedPrice,
        web_username: webUsername,
        username: payload.username || null
      },
      ...(typeof balanceAfterDeduct === "number"
        ? {
            balance: balanceAfterDeduct,
            balance_text: balText,
            wallet: {
              username: webUsername,
              deducted_vnd: computedPrice,
              refunded_vnd: 0,
              balance: balanceAfterDeduct,
              balance_text: balText
            }
          }
        : {})
    }, 200, origin);
  }

  if (url.pathname === "/api/orders/robux-plus" && request.method === "POST") {
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);

    const username = String(body.username || "").trim();
    const robuxAmount = Number(body.robux_amount);
    if (!username) {
      return jsonRes({ status: false, message: "Thiếu username Roblox" }, 400, origin);
    }
    if (!Number.isInteger(robuxAmount) || robuxAmount < MIN_PLUS_ROBUX || robuxAmount > 5000) {
      return jsonRes({
        status: false,
        message: `Robux Plus hỗ trợ từ ${MIN_PLUS_ROBUX} đến 5.000 Robux`
      }, 400, origin);
    }

    const authUser = await getAuthenticatedUserForRequest(request, env);
    const webUsername = String(
      authUser?.username || body.web_username || body.account_username || body.customer_username || ""
    ).replace(/^@+/, "").trim() || null;

    const computedPrice = calcServerOrderPriceVnd("robux-plus", robuxAmount, body.mode || "auto");

    const localCode = `ORD_${Date.now().toString(36).toUpperCase()}`;
    const now = new Date().toISOString();

    let balanceAfterDeduct = null;
    if (webUsername) {
      const dedCheck = await deductUserBalanceForOrder(env, webUsername, computedPrice, localCode);
      if (!dedCheck.ok) {
        return jsonRes({ status: false, message: dedCheck.message }, 400, origin);
      }
      balanceAfterDeduct = dedCheck.balance;
    }

    const payload = {
      username,
      robux_amount: robuxAmount
    };
    if (body.mode) payload.mode = String(body.mode);
    if (body.rate_id) payload.rate_id = String(body.rate_id);
    if (body.webhook_url) payload.webhook_url = String(body.webhook_url);
    if (body.note) payload.note = String(body.note);

    const idempotencyKey =
      request.headers.get("Idempotency-Key") ||
      request.headers.get("X-Idempotency-Key") ||
      body.idempotency_key ||
      crypto.randomUUID();

    const pendingPayload = { ...payload, idempotency_key: idempotencyKey };
    const initNotePlus = `Đang chờ duyệt trên Discord & Admin (chưa gửi nhà cung cấp)`;

    await saveOrderToD1(env, {
      web_username: webUsername,
      local_order_code: localCode,
      partner_order_code: null,
      order_type: "robux-plus",
      username,
      user_id: null,
      gamepass_id: null,
      place_id: null,
      robux_amount: robuxAmount,
      price_vnd: computedPrice,
      supplier: null,
      supplier_label: null,
      plus_mode: payload.mode || null,
      status: "pending",
      done_image: null,
      partner_note: initNotePlus,
      supplier_payload: JSON.stringify(pendingPayload),
      idempotency_key: idempotencyKey,
      raw_response: null,
      created_at: now,
      updated_at: now
    });

    const orderRecPlus = {
      web_username: webUsername,
      local_order_code: localCode,
      partner_order_code: null,
      order_type: "robux-plus",
      username,
      gamepass_id: null,
      robux_amount: robuxAmount,
      price_vnd: computedPrice,
      plus_mode: payload.mode || null,
      status: "pending",
      partner_note: initNotePlus,
      created_at: now,
      updated_at: now
    };
    if (request.ctx && typeof request.ctx.waitUntil === "function") {
      request.ctx.waitUntil(notifyDiscordNewOrderDirect(env, orderRecPlus));
    } else {
      await notifyDiscordNewOrderDirect(env, orderRecPlus);
    }

    const balText = typeof balanceAfterDeduct === "number"
      ? `${balanceAfterDeduct.toLocaleString("vi-VN")} VNĐ`
      : undefined;

    return jsonRes({
      status: true,
      success: true,
      pending_approval: true,
      order_code: localCode,
      local_order_code: localCode,
      order_status: "pending",
      ui_color: "yellow",
      accepted: false,
      refunded: false,
      refund_amount: 0,
      price_vnd: computedPrice,
      deducted_vnd: computedPrice,
      partner_note: initNotePlus,
      message: "Đã gửi yêu cầu đặt Robux chờ duyệt",
      order: orderRecPlus,
      data: {
        order_code: localCode,
        local_order_code: localCode,
        status: "pending",
        order_type: "robux-plus",
        username,
        robux_amount: robuxAmount,
        price_vnd: computedPrice,
        web_username: webUsername
      },
      ...(typeof balanceAfterDeduct === "number"
        ? {
            balance: balanceAfterDeduct,
            balance_text: balText,
            wallet: {
              username: webUsername,
              deducted_vnd: computedPrice,
              refunded_vnd: 0,
              balance: balanceAfterDeduct,
              balance_text: balText
            }
          }
        : {})
    }, 200, origin);
  }

  if (url.pathname === "/api/orders/status" && request.method === "GET") {
    const orderCode = (url.searchParams.get("order_code") || "").trim();
    if (!orderCode) {
      return jsonRes({ status: false, message: "Thiếu order_code" }, 400, origin);
    }
    const r = await callShouldcare(env, `/orders/status?order_code=${encodeURIComponent(orderCode)}`);
    const stData = r.data?.data || r.data || {};
    const imgUrl = extractDoneImageUrl(r.data);
    const noteText = extractPartnerNoteText(r.data);
    let refundRes = null;
    if (r.ok && (stData.status || imgUrl || noteText)) {
      await updateOrderStatusInD1(env, orderCode, stData.status || null, {
        done_image: imgUrl || null,
        partner_note: noteText || null
      });
      if (stData.status) {
        refundRes = await refundCancelledOrderIfNeeded(env, orderCode, stData.status);
      }
    }
    const mergedData = stData && typeof stData === "object"
      ? {
          ...stData,
          ...(imgUrl ? { done_image: imgUrl } : {}),
          ...(noteText ? { partner_note: noteText } : {}),
          ...(refundRes?.refunded ? { refunded_vnd: refundRes.refunded_vnd, balance: refundRes.balance } : {})
        }
      : stData;
    return jsonRes({
      ...r.data,
      data: mergedData,
      ...(imgUrl ? { done_image: imgUrl } : {}),
      ...(noteText ? { partner_note: noteText } : {}),
      ...(refundRes?.refunded ? { refunded: true, refunded_vnd: refundRes.refunded_vnd, balance: refundRes.balance, balance_text: refundRes.balance_text } : {})
    }, r.status, origin);
  }

  if (url.pathname === "/api/orders/check-status" && request.method === "POST") {
    const body = await readJsonBody(request);
    const orderCode = String(body?.order_code || url.searchParams.get("order_code") || "").trim();
    if (!orderCode) {
      return jsonRes({ status: false, message: "Thiếu order_code" }, 400, origin);
    }
    const r = await callShouldcare(env, "/orders/check-status", {
      method: "POST",
      body: { order_code: orderCode }
    });
    const stData = r.data?.data || r.data || {};
    const imgUrl = extractDoneImageUrl(r.data);
    const noteText = extractPartnerNoteText(r.data);
    let refundRes = null;
    if (r.ok && (stData.status || imgUrl || noteText)) {
      await updateOrderStatusInD1(env, orderCode, stData.status || null, {
        done_image: imgUrl || null,
        partner_note: noteText || null
      });
      if (stData.status) {
        refundRes = await refundCancelledOrderIfNeeded(env, orderCode, stData.status);
      }
    }
    const mergedData = stData && typeof stData === "object"
      ? {
          ...stData,
          ...(imgUrl ? { done_image: imgUrl } : {}),
          ...(noteText ? { partner_note: noteText } : {}),
          ...(refundRes?.refunded ? { refunded_vnd: refundRes.refunded_vnd, balance: refundRes.balance } : {})
        }
      : stData;
    return jsonRes({
      ...r.data,
      data: mergedData,
      ...(imgUrl ? { done_image: imgUrl } : {}),
      ...(noteText ? { partner_note: noteText } : {}),
      ...(refundRes?.refunded ? { refunded: true, refunded_vnd: refundRes.refunded_vnd, balance: refundRes.balance, balance_text: refundRes.balance_text } : {})
    }, r.status, origin);
  }

  if (url.pathname === "/api/orders/history" && request.method === "GET") {
    if (!hasDb(env)) {
      return jsonRes({ status: false, message: "Chưa gắn D1 binding DB" }, 400, origin);
    }
    await ensureOrdersTable(env);
    const authUser = await getAuthenticatedUserForRequest(request, env);
    const webAcctParam = (url.searchParams.get("web_username") || url.searchParams.get("account_username") || "").replace(/^@+/, "").trim();
    const effectiveWebAcct = String(authUser?.username || webAcctParam || "").trim().toLowerCase();
    const robloxUsername = (url.searchParams.get("username") || "").replace(/^@+/, "").trim();
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 20), 1), 100);

    let rows;
    if (effectiveWebAcct) {
      const res = await env.DB.prepare(
        "SELECT local_order_code, partner_order_code, order_type, username, web_username, gamepass_id, robux_amount, price_vnd, plus_mode, status, done_image, partner_note, created_at, updated_at FROM orders WHERE lower(COALESCE(web_username, '')) = ?1 ORDER BY id DESC LIMIT ?2"
      ).bind(effectiveWebAcct, limit).all();
      rows = res.results || [];
    } else if (robloxUsername) {
      const res = await env.DB.prepare(
        "SELECT local_order_code, partner_order_code, order_type, username, web_username, gamepass_id, robux_amount, price_vnd, plus_mode, status, done_image, partner_note, created_at, updated_at FROM orders WHERE lower(username) = ?1 ORDER BY id DESC LIMIT ?2"
      ).bind(robloxUsername.toLowerCase(), limit).all();
      rows = res.results || [];
    } else {
      const res = await env.DB.prepare(
        "SELECT local_order_code, partner_order_code, order_type, username, web_username, gamepass_id, robux_amount, price_vnd, plus_mode, status, done_image, partner_note, created_at, updated_at FROM orders ORDER BY id DESC LIMIT ?1"
      ).bind(limit).all();
      rows = res.results || [];
    }

    const autoSync = url.searchParams.get("sync") !== "0";
    const syncedRows = autoSync ? await syncPendingOrdersFromShouldcare(env, rows, 8) : rows;
    return jsonRes({ status: true, total: syncedRows.length, orders: syncedRows }, 200, origin);
  }

  return null;
}

async function handlePartnerRoutes(request, env, url, origin) {
  if (url.pathname === "/api/partner/me" && request.method === "GET") {
    const token = extractBearerToken(request);
    const sess = await getSessionFromToken(env, token);

    if (sess) {
      const user = await findUserByIdentifier(env, sess.username);
      const userBal = Math.max(0, Number(user?.balance || 0));
      return jsonRes({
        status: true,
        data: {
          logged_in: true,
          username: sess.username,
          email: user?.email || sess.email || "",
          balance: userBal,
          balance_text: `${userBal.toLocaleString("vi-VN")} VNĐ`,
          total_deposited: Number(user?.total_deposited || 0)
        }
      }, 200, origin);
    }

    return jsonRes({
      status: true,
      data: {
        logged_in: false,
        username: "",
        email: "",
        balance: 0,
        balance_text: "0 VNĐ"
      }
    }, 200, origin);
  }

  if (url.pathname === "/api/partner/rates") {
    if (request.method === "GET") {
      const r = await callShouldcare(env, "/partner/rates");
      return jsonRes(r.data, r.status, origin);
    }
    if (request.method === "POST" || request.method === "PUT") {
      const body = await readJsonBody(request);
      if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);
      const r = await callShouldcare(env, "/partner/rates", {
        method: request.method,
        body
      });
      return jsonRes(r.data, r.status, origin);
    }
  }

  if (url.pathname === "/api/partner/transactions" && request.method === "GET") {
    const page = url.searchParams.get("page") || "1";
    const limit = url.searchParams.get("limit") || "10";
    const r = await callShouldcare(
      env,
      `/partner/transactions?page=${encodeURIComponent(page)}&limit=${encodeURIComponent(limit)}`
    );
    return jsonRes(r.data, r.status, origin);
  }

  return null;
}

async function handleAdminRoutes(request, env, url, origin) {
  const p = url.pathname;
  const method = request.method.toUpperCase();

  // Duyet don tu Admin HTML (goi API nha cung cap khi duyet)
  const adminOrderDecisionMatch = p.match(/^\/api\/admin\/orders\/(approve|reject|cancel)$/);
  if (adminOrderDecisionMatch && method === "POST") {
    const body = (await readJsonBody(request)) || {};
    const rawCode = String(
      body.order_code || body.partner_order_code || body.local_order_code || body.id || body.code || ""
    ).trim();
    const rawAct = adminOrderDecisionMatch[1];
    const action = rawAct === "approve" ? "approve" : "cancel";
    const authUser = await getAuthenticatedUserForRequest(request, env);
    const adminTag = String(body.admin_tag || (authUser ? `@${authUser.username}` : "Admin Panel")).trim();

    const result = await executeDiscordOrderAction(env, {
      orderCode: rawCode,
      action,
      adminTag
    });
    const pl = result.payload || {};
    return jsonRes({
      ...pl,
      status: pl.status !== undefined ? pl.status : Boolean(pl.ok),
      success: pl.success !== undefined ? pl.success : Boolean(pl.ok)
    }, result.httpStatus, origin);
  }

  if (
    p === "/api/admin/overview" ||
    p === "/api/admin/dashboard" ||
    p === "/api/admin/stats" ||
    p === "/api/admin/summary"
  ) {
    const [users, orders, cards] = await Promise.all([
      listAllUsersForAdmin(env, 500),
      listOrders(env, 500),
      listCards(env, 500)
    ]);

    const totalWalletBalance = users.reduce((sum, u) => sum + Math.max(0, Number(u.balance || 0)), 0);
    const totalDeposited = users.reduce((sum, u) => sum + Math.max(0, Number(u.total_deposited || 0)), 0);
    const totalOrdersAmount = orders.reduce((sum, o) => sum + Math.max(0, Number(o.amount || 0)), 0);
    const pendingCardsCount = cards.filter((c) => String(c.status || "").toLowerCase() === "pending").length;

    return jsonRes({
      status: true,
      success: true,
      data: {
        users_count: users.length,
        total_users: users.length,
        total_wallet_balance: totalWalletBalance,
        total_balance: totalWalletBalance,
        total_deposited: totalDeposited,
        orders_count: orders.length,
        total_orders: orders.length,
        total_orders_amount: totalOrdersAmount,
        pending_cards_count: pendingCardsCount,
        cards_count: cards.length,
        users,
        orders,
        cards
      },
      users,
      orders,
      cards
    }, 200, origin);
  }

  if (p === "/api/admin/users" || p === "/api/admin/accounts" || p === "/api/users") {
    const users = await listAllUsersForAdmin(env, 500);
    return jsonRes({
      status: true,
      success: true,
      total: users.length,
      users,
      data: { users, total: users.length }
    }, 200, origin);
  }

  if (
    p === "/api/admin/wallet/adjust" ||
    p === "/api/admin/balance" ||
    p === "/api/admin/balance/add" ||
    p === "/api/wallet/adjust" ||
    p === "/api/wallet/credit"
  ) {
    if (method !== "POST") {
      return jsonRes({ status: false, message: "Phương thức không được hỗ trợ" }, 405, origin);
    }
    const body = (await readJsonBody(request)) || {};
    const targetId = String(body.username || body.user || body.account || body.email || body.identifier || "").replace(/^@+/, "").trim();
    const rawDelta = body.delta ?? body.adjust ?? body.change ?? body.amount;
    const rawSetBalance = body.balance ?? body.new_balance ?? body.set_balance;
    const note = String(body.note || body.reason || "Admin chỉnh số dư").trim();

    if (!targetId) {
      return jsonRes({ status: false, message: "Thiếu username hoặc tài khoản cần chỉnh số dư" }, 400, origin);
    }

    const user = await findUserByIdentifier(env, targetId);
    if (!user) {
      return jsonRes({ status: false, message: `Không tìm thấy tài khoản @${targetId}` }, 404, origin);
    }

    const prevBal = Math.max(0, Math.round(Number(user.balance || 0)));
    let nextBal = prevBal;
    let delta = 0;

    if (rawDelta !== undefined && rawDelta !== null && String(rawDelta).trim() !== "") {
      delta = Math.round(Number(rawDelta) || 0);
      nextBal = Math.max(0, prevBal + delta);
    } else if (rawSetBalance !== undefined && rawSetBalance !== null && String(rawSetBalance).trim() !== "") {
      nextBal = Math.max(0, Math.round(Number(rawSetBalance) || 0));
      delta = nextBal - prevBal;
    } else {
      return jsonRes({ status: false, message: "Thiếu giá trị delta hoặc balance" }, 400, origin);
    }

    const prevDep = Math.max(0, Math.round(Number(user.total_deposited || 0)));
    const nextDep = delta > 0 ? prevDep + delta : prevDep;
    const updated = {
      ...user,
      balance: nextBal,
      total_deposited: nextDep,
      updated_at: new Date().toISOString()
    };
    await saveUserRecord(env, updated, true);
    if (delta !== 0) {
      await logWalletTransaction(env, user.username, delta, nextBal, "admin_adjust", note, "");
    }

    return jsonRes({
      status: true,
      success: true,
      message: `Đã cập nhật số dư @${user.username}: ${nextBal.toLocaleString("vi-VN")} VNĐ`,
      username: user.username,
      balance: nextBal,
      balance_text: `${nextBal.toLocaleString("vi-VN")} VNĐ`,
      total_deposited: nextDep,
      delta,
      data: {
        username: user.username,
        balance: nextBal,
        balance_text: `${nextBal.toLocaleString("vi-VN")} VNĐ`
      }
    }, 200, origin);
  }

  if ((p === "/api/admin/wallet/history" || p === "/api/wallet/history") && method === "GET") {
    const targetU = String(url.searchParams.get("username") || "").replace(/^@+/, "").trim().toLowerCase();
    let txList = [];

    if (hasDb(env)) {
      try {
        await ensureAuthTables(env);
        const res = targetU
          ? await env.DB.prepare(
              "SELECT id, username, delta, balance_after, kind, note, ref_code, created_at FROM wallet_transactions WHERE lower(username) = ?1 ORDER BY id DESC LIMIT 100"
            ).bind(targetU).all()
          : await env.DB.prepare(
              "SELECT id, username, delta, balance_after, kind, note, ref_code, created_at FROM wallet_transactions ORDER BY id DESC LIMIT 100"
            ).all();
        txList = res.results || [];
      } catch {}
    }

    if (!txList.length && hasKv(env) && targetU) {
      try {
        const kvRows = (await env.KV.get(`wtx:${targetU}`, "json")) || [];
        if (Array.isArray(kvRows)) txList = kvRows;
      } catch {}
    }

    if (!txList.length && targetU && globalThis.__miyanoWalletTx) {
      txList = globalThis.__miyanoWalletTx.get(targetU) || [];
    }

    return jsonRes({
      status: true,
      username: targetU,
      total: txList.length,
      transactions: txList,
      data: { transactions: txList }
    }, 200, origin);
  }

  if (p === "/api/admin/orders" && method === "GET") {
    const limit = Number(url.searchParams.get("limit") || 500);
    const orders = await listOrders(env, limit);
    return jsonRes({
      status: true,
      success: true,
      orders,
      data: orders
    }, 200, origin);
  }

  if (p === "/api/cards" || p === "/api/admin/cards" || p === "/api/topup/card" || p === "/api/cards/submit") {
    if (method === "GET") {
      const limit = Number(url.searchParams.get("limit") || 500);
      const cards = await listCards(env, limit);
      return jsonRes({
        status: true,
        success: true,
        cards,
        data: cards
      }, 200, origin);
    }

    if (method === "POST") {
      const body = (await readJsonBody(request)) || {};
      const created = await createCardRecord(env, {
        username: body.username || body.web_username || "",
        telco: body.telco || body.network || body.provider || "",
        serial: body.serial || "",
        pin: body.pin || body.code || "",
        declared_amount: body.declared_amount ?? body.amount ?? body.value ?? 0,
        status: "pending",
        note: body.note || ""
      });
      return jsonRes({
        status: true,
        success: true,
        card_code: created.card_code,
        card: created,
        data: created
      }, 200, origin);
    }
  }

  const cardReviewMatch = p.match(/^\/api\/(?:admin\/)?cards\/([^/]+)\/(?:review|approve|reject)$/);
  if (cardReviewMatch && (method === "POST" || method === "PUT" || method === "PATCH")) {
    const code = decodeURIComponent(cardReviewMatch[1]);
    const body = (await readJsonBody(request)) || {};
    const action = body.action || (p.endsWith("/reject") ? "reject" : "approve");
    const overrideAmt = body.credited_amount ?? body.amount ?? null;
    const reviewed = await reviewCardRecord(env, code, action, overrideAmt, String(body.note || ""));
    if (!reviewed) {
      return jsonRes({ status: false, message: `Không tìm thấy thẻ cào ${code}` }, 404, origin);
    }
    return jsonRes({
      status: true,
      success: true,
      card: reviewed,
      data: reviewed,
      ...(reviewed.wallet_balance !== null ? { balance: reviewed.wallet_balance } : {})
    }, 200, origin);
  }

  return null;
}

const DEFAULT_DISCORD_BOT_TOKEN = "";
const DEFAULT_DISCORD_ORDER_CHANNEL_ID = "1582054697827831868";
const DEFAULT_DISCORD_ADMIN_KEY = "miyano_topup_secret_2026";

function getDiscordBotToken(env) {
  return String((env && (env.DISCORD_TOKEN || env.DISCORD_BOT_TOKEN)) || DEFAULT_DISCORD_BOT_TOKEN || "").trim();
}

function getDiscordOrderChannelId(env) {
  return String((env && (env.NEW_ORDER_CHANNEL_ID || env.DISCORD_ORDER_CHANNEL_ID)) || DEFAULT_DISCORD_ORDER_CHANNEL_ID || "").trim();
}

function getDiscordAdminKey(env) {
  return String((env && (env.ADMIN_TOPUP_KEY || env.BOT_ADMIN_KEY)) || DEFAULT_DISCORD_ADMIN_KEY || "").trim();
}

function verifyBotAdminRequest(request, env) {
  const expectedKey = getDiscordAdminKey(env);
  if (!expectedKey) return true;
  const headerKey = (
    request.headers.get("X-Admin-Key") ||
    request.headers.get("X-Bot-Key") ||
    request.headers.get("X-Api-Key") ||
    ""
  ).trim();
  const authHeader = (request.headers.get("Authorization") || "").trim();
  const bearerMatch = authHeader.match(/^(?:Bearer|Apikey|Token)\s+(.+)$/i);
  const bearerKey = bearerMatch ? bearerMatch[1].trim() : "";
  return headerKey === expectedKey || bearerKey === expectedKey;
}

async function ensureBotOrderColumns(env) {
  if (!hasDb(env)) return;
  try {
    await env.DB.prepare("ALTER TABLE orders ADD COLUMN bot_notified_at TEXT").run();
  } catch {}
  try {
    await env.DB.prepare("ALTER TABLE orders ADD COLUMN approved_by TEXT").run();
  } catch {}
  try {
    await env.DB.prepare("ALTER TABLE orders ADD COLUMN cancelled_by TEXT").run();
  } catch {}
  try {
    await env.DB.prepare("ALTER TABLE orders ADD COLUMN discord_message_id TEXT").run();
  } catch {}
}

function buildDiscordNewOrderPayload(orderRecord) {
  const code = String(orderRecord.partner_order_code || orderRecord.local_order_code || "N/A");
  const pkgType = String(orderRecord.order_type || "").toLowerCase();
  const packageLabel = pkgType.includes("120")
    ? "Robux 120h"
    : (String(orderRecord.plus_mode || "").toLowerCase() === "manual" ? "Robux 1s Thu cong" : "Robux 1s Auto");
  const webUser = orderRecord.web_username || "Khach web";
  const robloxUser = orderRecord.username || "N/A";
  const robux = Number(orderRecord.robux_amount || 0);
  const priceVnd = Number(orderRecord.price_vnd || 0);
  const note = orderRecord.partner_note || (orderRecord.gamepass_id ? `Gamepass ID: ${orderRecord.gamepass_id}` : "");

  const embed = {
    color: 0xf59e0b,
    author: { name: "SHOP MIYANO • QUẢN LÝ ĐƠN HÀNG" },
    title: "🛒 ĐƠN HÀNG MỚI CẦN DUYỆT",
    fields: [
      { name: "🔖 Mã đơn", value: `\`${code}\``, inline: true },
      { name: "👤 Khách web", value: `\`${webUser}\``, inline: true },
      { name: "📌 Trạng thái", value: "**⏳ Chờ duyệt**", inline: true },
      { name: "📦 Gói mua", value: packageLabel, inline: true },
      { name: "💎 Số lượng / Roblox", value: `${robux.toLocaleString("vi-VN")} R$ • \`${robloxUser}\``, inline: true },
      { name: "💰 Giá trị đơn", value: priceVnd > 0 ? `**${priceVnd.toLocaleString("vi-VN")}đ**` : "Theo gói", inline: true }
    ],
    footer: { text: "Shop Miyano • Bấm Duyệt hoặc Hủy bên dưới" },
    timestamp: new Date().toISOString()
  };

  if (note) {
    embed.fields.push({ name: "📝 Ghi chú / Thông tin thêm", value: String(note).slice(0, 1024), inline: false });
  }

  const safeCode = encodeURIComponent(code.slice(0, 80));
  return {
    embeds: [embed],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 3,
            label: "Duyệt",
            custom_id: `order_approve:${safeCode}`
          },
          {
            type: 2,
            style: 4,
            label: "Hủy",
            custom_id: `order_cancel:${safeCode}`
          }
        ]
      }
    ]
  };
}

function buildDiscordUpdatedOrderPayload(orderRecord, { action, adminTag, agencyCode, statusLabel, noteText }) {
  const isApprove = action === "approve";
  const finalDisplayCode = String(agencyCode || orderRecord.partner_order_code || orderRecord.local_order_code || "N/A");
  const pkgType = String(orderRecord.order_type || "").toLowerCase();
  const packageLabel = pkgType.includes("120")
    ? "Robux 120h"
    : (String(orderRecord.plus_mode || "").toLowerCase() === "manual" ? "Robux 1s Thu cong" : "Robux 1s Auto");
  const webUser = orderRecord.web_username || "Khach web";
  const robloxUser = orderRecord.username || "N/A";
  const robux = Number(orderRecord.robux_amount || 0);
  const priceVnd = Number(orderRecord.price_vnd || 0);
  const resolvedStatusText = statusLabel || (isApprove ? "🔄 Đang qua đại lý" : "❌ Đã hủy");
  const resolvedNote = noteText || orderRecord.partner_note || "";

  const embed = {
    color: isApprove ? 0x10b981 : 0xef4444,
    author: { name: "SHOP MIYANO • QUẢN LÝ ĐƠN HÀNG" },
    title: isApprove ? "🔄 ĐƠN HÀNG ĐANG QUA ĐẠI LÝ" : "❌ ĐƠN HÀNG ĐÃ HỦY",
    fields: [
      { name: "🔖 Mã đơn đại lý", value: `\`${finalDisplayCode}\``, inline: true },
      { name: "👤 Khách web", value: `\`${webUser}\``, inline: true },
      { name: "📌 Trạng thái", value: `**${resolvedStatusText}**`, inline: true },
      { name: "📦 Gói mua", value: packageLabel, inline: true },
      { name: "💎 Số lượng / Roblox", value: `${robux.toLocaleString("vi-VN")} R$ • \`${robloxUser}\``, inline: true },
      { name: "💰 Giá trị đơn", value: priceVnd > 0 ? `**${priceVnd.toLocaleString("vi-VN")}đ**` : "Theo gói", inline: true }
    ],
    footer: { text: `Shop Miyano • Xử lý bởi ${adminTag || "Admin Discord"}` },
    timestamp: new Date().toISOString()
  };

  if (resolvedNote) {
    embed.fields.push({ name: "📝 Ghi chú / Thông tin thêm", value: String(resolvedNote).slice(0, 1024), inline: false });
  }

  return {
    embeds: [embed],
    components: []
  };
}

async function editDiscordOrderMessageIfPossible(env, orderRow, payload) {
  const token = getDiscordBotToken(env);
  const channelId = getDiscordOrderChannelId(env);
  const messageId = orderRow && orderRow.discord_message_id ? String(orderRow.discord_message_id).trim() : "";
  if (!token || !channelId || !messageId || !payload) return false;

  try {
    const res = await fetch(
      `https://discord.com/api/v10/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`,
      {
        method: "PATCH",
        headers: {
          "Authorization": `Bot ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload)
      }
    );
    return res.ok;
  } catch {
    return false;
  }
}

async function notifyDiscordNewOrderDirect(env, orderRecord) {
  const token = getDiscordBotToken(env);
  const channelId = getDiscordOrderChannelId(env);
  if (!token || !channelId || !orderRecord) {
    if (!token) console.warn("Missing DISCORD_TOKEN / DISCORD_BOT_TOKEN in Worker environment");
    return null;
  }

  try {
    const payload = buildDiscordNewOrderPayload(orderRecord);
    const res = await fetch(`https://discord.com/api/v10/channels/${encodeURIComponent(channelId)}/messages`, {
      method: "POST",
      headers: {
        "Authorization": `Bot ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });
    if (!res.ok) return null;
    const msg = await res.json().catch(() => null);
    if (msg && msg.id && hasDb(env)) {
      await ensureOrdersTable(env);
      await ensureBotOrderColumns(env);
      const code = String(orderRecord.local_order_code || orderRecord.partner_order_code || "");
      if (code) {
        await env.DB.prepare(
          `UPDATE orders
           SET bot_notified_at = COALESCE(bot_notified_at, ?1),
               discord_message_id = COALESCE(discord_message_id, ?2)
           WHERE local_order_code = ?3 OR partner_order_code = ?3`
        ).bind(new Date().toISOString(), String(msg.id), code).run().catch(() => {});
      }
    }
    return msg;
  } catch {
    return null;
  }
}

async function executeDiscordOrderAction(env, { orderCode, action = "approve", adminTag = "Admin Discord" }) {
  const cleanCode = String(orderCode || "").trim();
  if (!cleanCode) {
    return { httpStatus: 400, payload: { ok: false, status: false, message: "Thiếu order_code" } };
  }

  const normalizedAction = String(action || "approve").toLowerCase().trim();
  const isApprove = ["approve", "approved", "duyet", "accept"].includes(normalizedAction);
  const isCancel = ["cancel", "cancelled", "canceled", "huy", "reject", "rejected"].includes(normalizedAction);
  if (!isApprove && !isCancel) {
    return { httpStatus: 400, payload: { ok: false, status: false, message: `Hành động không hợp lệ: ${action}` } };
  }

  const nowIso = new Date().toISOString();
  let orderRow = null;
  if (hasDb(env)) {
    await ensureOrdersTable(env);
    await ensureBotOrderColumns(env);
    orderRow = await env.DB.prepare(
      `SELECT * FROM orders WHERE local_order_code = ?1 OR partner_order_code = ?1 LIMIT 1`
    ).bind(cleanCode).first();
  }

  if (!orderRow) {
    return { httpStatus: 404, payload: { ok: false, status: false, message: `Không tìm thấy đơn ${cleanCode}` } };
  }

  if (isApprove) {
    const curStatus = String(orderRow.status || "").toLowerCase().trim();
    if (["cancelled", "canceled", "rejected", "refunded"].includes(curStatus)) {
      return { httpStatus: 400, payload: { ok: false, status: false, message: `Đơn ${cleanCode} đã bị hủy trước đó` } };
    }
    if (orderRow.partner_order_code || ["accepted", "agency_processing", "completed", "done", "success"].includes(curStatus)) {
      const existingAgencyCode = orderRow.partner_order_code || cleanCode;
      return {
        httpStatus: 200,
        payload: {
          ok: true,
          status: true,
          action: "approve",
          order_status: "Đang qua đại lý",
          status_text: "Đang qua đại lý",
          agency_order_code: existingAgencyCode,
          partner_order_code: existingAgencyCode,
          message: `Đơn đã qua đại lý trước đó (Mã đại lý: ${existingAgencyCode}).`,
          order: normalizeAnyOrderRow(orderRow, 0)
        }
      };
    }

    await updateOrderStatusInD1(env, cleanCode, "agency_processing", {
      partner_note: `Đang qua đại lý • Duyệt bởi ${adminTag}`
    });
    if (hasDb(env)) {
      await env.DB.prepare(
        `UPDATE orders SET approved_by = ?1, updated_at = ?2 WHERE local_order_code = ?3 OR partner_order_code = ?3`
      ).bind(adminTag, nowIso, cleanCode).run().catch(() => {});
    }

    const subRes = await submitOrderToSupplierNow(env, orderRow);
    const updatedRow = hasDb(env)
      ? await env.DB.prepare(`SELECT * FROM orders WHERE id = ?1 LIMIT 1`).bind(orderRow.id).first()
      : orderRow;

    const finalAgencyCode = subRes.partnerCode || (updatedRow && updatedRow.partner_order_code) || null;
    const statusLabel = subRes.refundInfo?.refunded
      ? "Đã hủy / Hoàn tiền"
      : (subRes.outcome?.decision === "rejected" ? "Đại lý từ chối" : "Đang qua đại lý");

    const noteCombined = subRes.refundInfo?.refunded
      ? `Đang qua đại lý nhưng bị từ chối • Đã hoàn ${Number(subRes.refundInfo.refunded_vnd || 0).toLocaleString("vi-VN")}đ về ví @${subRes.refundInfo.username}`
      : (finalAgencyCode
          ? `Đang qua đại lý • Mã đại lý: ${finalAgencyCode} • Duyệt bởi ${adminTag}`
          : `Đang qua đại lý • Duyệt bởi ${adminTag}${subRes.noteText ? ` • ${subRes.noteText}` : ""}`);

    if (hasDb(env)) {
      await env.DB.prepare(
        `UPDATE orders SET partner_note = ?1, updated_at = ?2 WHERE id = ?3`
      ).bind(noteCombined, new Date().toISOString(), orderRow.id).run().catch(() => {});
    }

    const latestRow = hasDb(env)
      ? await env.DB.prepare(`SELECT * FROM orders WHERE id = ?1 LIMIT 1`).bind(orderRow.id).first()
      : updatedRow;

    await editDiscordOrderMessageIfPossible(
      env,
      latestRow || orderRow,
      buildDiscordUpdatedOrderPayload(latestRow || orderRow, {
        action: "approve",
        adminTag,
        agencyCode: finalAgencyCode,
        statusLabel,
        noteText: noteCombined
      })
    );

    const msg = subRes.refundInfo?.refunded
      ? `Đang qua đại lý nhưng bị từ chối — đã hoàn ${Number(subRes.refundInfo.refunded_vnd || 0).toLocaleString("vi-VN")}đ về ví @${subRes.refundInfo.username}.`
      : (finalAgencyCode
          ? `Đang qua đại lý (Mã đơn đại lý: ${finalAgencyCode}) — duyệt bởi ${adminTag}.`
          : `Đang qua đại lý — duyệt bởi ${adminTag}.`);

    return {
      httpStatus: 200,
      payload: {
        ok: true,
        status: true,
        action: "approve",
        order_status: statusLabel,
        status_text: statusLabel,
        agency_order_code: finalAgencyCode,
        partner_order_code: finalAgencyCode,
        refunded: Boolean(subRes.refundInfo?.refunded),
        refund_amount: subRes.refundInfo?.refunded ? subRes.refundInfo.refunded_vnd : 0,
        message: msg,
        order: normalizeAnyOrderRow(latestRow || orderRow, 0)
      }
    };
  }

  // Huy don: KHONG goi API nha cung cap, hoan dung so tien cua don vao vi
  const refundInfo = await refundOrderByCode(
    env,
    orderRow.partner_order_code || orderRow.local_order_code || cleanCode,
    orderRow.web_username || null,
    Number(orderRow.price_vnd || 0)
  );

  const refundedAmt = Number(refundInfo?.refunded_vnd || 0);
  const cancelNote = refundInfo?.refunded
    ? `Đã hủy bởi ${adminTag} (không gọi đại lý) • Đã hoàn ${refundedAmt.toLocaleString("vi-VN")}đ về ví @${refundInfo.username}`
    : (refundInfo?.alreadyRefunded
        ? `Đã hủy bởi ${adminTag} (không gọi đại lý) • Đơn đã hoàn tiền trước đó`
        : `Đã hủy bởi ${adminTag} (không gọi đại lý)`);

  await updateOrderStatusInD1(env, cleanCode, "rejected", {
    partner_note: cancelNote
  });
  if (hasDb(env)) {
    await env.DB.prepare(
      `UPDATE orders SET cancelled_by = ?1, updated_at = ?2 WHERE local_order_code = ?3 OR partner_order_code = ?3`
    ).bind(adminTag, nowIso, cleanCode).run().catch(() => {});
  }

  const updatedRow = hasDb(env)
    ? await env.DB.prepare(`SELECT * FROM orders WHERE id = ?1 LIMIT 1`).bind(orderRow.id).first()
    : orderRow;

  await editDiscordOrderMessageIfPossible(
    env,
    updatedRow || orderRow,
    buildDiscordUpdatedOrderPayload(updatedRow || orderRow, {
      action: "cancel",
      adminTag,
      agencyCode: orderRow.partner_order_code || null,
      statusLabel: "Đã hủy",
      noteText: cancelNote
    })
  );

  const refundNote = refundInfo?.refunded
    ? `Đã hủy đơn (không gọi API nhà cung cấp) và hoàn ${refundedAmt.toLocaleString("vi-VN")}đ về ví @${refundInfo.username}.`
    : `Đã hủy đơn (không gọi API nhà cung cấp).`;

  return {
    httpStatus: 200,
    payload: {
      ok: true,
      status: true,
      action: "cancel",
      order_status: "Đã hủy",
      status_text: "Đã hủy",
      agency_order_code: orderRow.partner_order_code || null,
      partner_order_code: orderRow.partner_order_code || null,
      refunded: Boolean(refundInfo?.refunded),
      refund_amount: refundInfo?.refunded ? refundedAmt : 0,
      ...(typeof refundInfo?.balance === "number"
        ? { balance: refundInfo.balance, balance_text: refundInfo.balance_text }
        : {}),
      message: refundNote,
      order: normalizeAnyOrderRow(updatedRow || orderRow, 0)
    }
  };
}

async function handleDiscordActionEndpoint(request, env, url, origin) {
  const method = request.method.toUpperCase();
  if (method === "GET") {
    return jsonRes({
      ok: true,
      status: true,
      endpoint: "/api/discord/order-action",
      methods: ["POST"],
      message: "Endpoint xử lý duyệt/hủy đơn Discord sẵn sàng (gửi POST JSON với order_code và action: approve/cancel)"
    }, 200, origin);
  }
  if (method !== "POST") {
    return jsonRes({ ok: false, status: false, message: "Chỉ hỗ trợ phương thức POST" }, 405, origin);
  }

  if (!verifyBotAdminRequest(request, env)) {
    return jsonRes({ ok: false, status: false, message: "Unauthorized bot admin key" }, 401, origin);
  }

  const body = (await readJsonBody(request)) || {};
  const rawOrderCode = body.order_code || body.orderId || body.order_id || body.code || url.searchParams.get("order_code") || "";
  let decodedCode = String(rawOrderCode || "").trim();
  try {
    decodedCode = decodeURIComponent(decodedCode);
  } catch {}

  const action = body.action || body.decision || body.type || url.searchParams.get("action") || "approve";
  const adminTag = String(body.admin_tag || body.adminTag || body.admin_discord_id || body.user || "Admin Discord").trim();

  const result = await executeDiscordOrderAction(env, {
    orderCode: decodedCode,
    action,
    adminTag
  });
  return jsonRes(result.payload, result.httpStatus, origin);
}

async function handleBotOrderRoutes(request, env, url, origin) {
  const p = url.pathname;
  const method = request.method.toUpperCase();

  if (
    (p === "/api/bot/pending-orders" || p === "/api/bot/new-orders") &&
    method === "GET"
  ) {
    if (!verifyBotAdminRequest(request, env)) {
      return jsonRes({ ok: false, status: false, message: "Unauthorized bot admin key" }, 401, origin);
    }
    if (!hasDb(env)) {
      return jsonRes({ ok: true, status: true, orders: [] }, 200, origin);
    }
    await ensureOrdersTable(env);
    await ensureBotOrderColumns(env);

    const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") || 20)));
    const rowsRes = await env.DB.prepare(
      `SELECT *
       FROM orders
       WHERE bot_notified_at IS NULL
         AND lower(COALESCE(status, 'pending')) NOT IN ('approved', 'accepted', 'agency_processing', 'completed', 'done', 'success', 'cancelled', 'canceled', 'rejected', 'refunded')
       ORDER BY id ASC
       LIMIT ?1`
    ).bind(limit).all();

    const rows = rowsRes.results || [];
    const nowIso = new Date().toISOString();
    for (const r of rows) {
      await env.DB.prepare(
        `UPDATE orders SET bot_notified_at = ?1, updated_at = ?1 WHERE id = ?2`
      ).bind(nowIso, r.id).run().catch(() => {});
    }

    const orders = rows.map((r, i) => ({
      ...normalizeAnyOrderRow(r, i),
      order_code: String(r.local_order_code || r.partner_order_code || ""),
      local_order_code: r.local_order_code,
      partner_order_code: r.partner_order_code,
      gamepass_id: r.gamepass_id ?? null,
      price_vnd: Number(r.price_vnd || 0),
      robux_amount: Number(r.robux_amount || 0),
      web_username: r.web_username || "",
      username: r.username || ""
    }));

    return jsonRes({
      ok: true,
      status: true,
      total: orders.length,
      orders
    }, 200, origin);
  }

  const decisionMatch = p.match(/^\/api\/bot\/orders\/(approve|cancel)$/);
  if (decisionMatch && method === "POST") {
    if (!verifyBotAdminRequest(request, env)) {
      return jsonRes({ ok: false, status: false, message: "Unauthorized bot admin key" }, 401, origin);
    }
    const body = (await readJsonBody(request)) || {};
    const orderCode = String(body.order_code || body.code || "").trim();
    const adminTag = String(body.admin_tag || body.admin_discord_id || "Admin Discord").trim();
    const result = await executeDiscordOrderAction(env, {
      orderCode,
      action: decisionMatch[1],
      adminTag
    });
    return jsonRes(result.payload, result.httpStatus, origin);
  }

  return null;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "*";
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    try {
      const url = new URL(request.url);
      if (url.pathname === "/api/health") {
        return jsonRes({
          status: true,
          message: "Worker sẵn sàng",
          hasApiKey: Boolean(env.SHOULDCARE_API_KEY),
          hasWebhookSecret: Boolean(env.WEBHOOK_SECRET),
          hasSepayKey: Boolean(getSepayApiKey(env)),
          hasApibankToken: Boolean(getApibankToken(env)),
          apibankHistoryUrl: getApibankHistoryUrl(env),
          hasD1: hasDb(env)
        }, 200, origin);
      }

      if (
        url.pathname === "/api/discord/order-action" ||
        url.pathname === "/api/discord/orders/action" ||
        url.pathname === "/discord/order-action"
      ) {
        return await handleDiscordActionEndpoint(request, env, url, origin);
      }

      if (
        (url.pathname === "/api/webhook/apibank" ||
         url.pathname === "/api/webhooks/apibank" ||
         url.pathname === "/api/apibank/webhook" ||
         url.pathname === "/api/apibank/webhooks" ||
         url.pathname === "/api/apibank/topup" ||
         url.pathname === "/api/topup/apibank" ||
         url.pathname === "/webhooks/apibank" ||
         url.pathname === "/webhook/apibank") &&
        request.method === "POST"
      ) {
        return await handleApibankWebhook(request, env, origin);
      }

      if (
        (url.pathname === "/api/apibank/sync" || url.pathname === "/api/apibank/history") &&
        (request.method === "GET" || request.method === "POST")
      ) {
        let extra = "";
        if (url.search && url.search.length > 1) {
          extra = url.search.slice(1);
        } else if (request.method === "POST") {
          const b = await readJsonBody(request);
          if (b && typeof b === "object") {
            const qs = new URLSearchParams();
            for (const [k, v] of Object.entries(b)) {
              if (v !== undefined && v !== null && String(v).trim() !== "") {
                qs.set(k, String(v));
              }
            }
            extra = qs.toString();
          }
        }
        const syncRes = await syncApibankHistoryFromUpstream(env, extra);
        return jsonRes({
          status: syncRes.ok,
          provider: "apibank",
          ...syncRes
        }, syncRes.ok ? 200 : (syncRes.status || 502), origin);
      }

      if (
        (url.pathname === "/api/webhook/sepay" ||
         url.pathname === "/api/webhooks/sepay" ||
         url.pathname === "/api/sepay/webhook" ||
         url.pathname === "/api/sepay/webhooks" ||
         url.pathname === "/api/sepay/topup" ||
         url.pathname === "/api/topup/sepay" ||
         url.pathname === "/webhooks/sepay" ||
         url.pathname === "/webhook/sepay") &&
        request.method === "POST"
      ) {
        return await handleSepayWebhook(request, env, origin);
      }

      if (
        (url.pathname === "/api/topup/leaderboard" || url.pathname === "/api/sepay/leaderboard") &&
        request.method === "GET"
      ) {
        const limit = url.searchParams.get("limit") || "10";
        const topList = await buildTopDepositorsFromD1(env, limit);
        return jsonRes({
          status: true,
          total: topList.length,
          top_depositors: topList,
          leaderboard: topList,
          data: {
            top_depositors: topList,
            leaderboard: topList
          }
        }, 200, origin);
      }

      if (url.pathname === "/api/sepay/transactions" && request.method === "GET") {
        if (!hasDb(env)) {
          return jsonRes({ status: false, message: "Chưa gắn D1 binding DB" }, 400, origin);
        }
        await ensureSepayTables(env);
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 20), 1), 100);
        const rowsRes = await env.DB.prepare(
          "SELECT id, sepay_tx_id, reference_code, gateway, account_number, transfer_type, transfer_amount, content, matched_username, credited_amount, status, created_at FROM sepay_transactions ORDER BY id DESC LIMIT ?1"
        ).bind(limit).all();
        const rows = rowsRes.results || [];
        return jsonRes({ status: true, total: rows.length, transactions: rows }, 200, origin);
      }

      if (url.pathname === "/api/webhook/shouldcare" && request.method === "POST") {
        const rawBody = await request.text();
        const sigHeader =
          request.headers.get("X-Signature") ||
          request.headers.get("X-Hub-Signature-256") ||
          request.headers.get("Signature") ||
          "";

        let sigValid = false;
        if (env.WEBHOOK_SECRET && sigHeader) {
          sigValid = await verifyHmacSha256(env.WEBHOOK_SECRET, rawBody, sigHeader);
          if (!sigValid) {
            await logWebhookToD1(env, null, false, rawBody);
            return jsonRes({ status: false, message: "Chữ ký webhook không hợp lệ" }, 401, origin);
          }
        }

        let parsed = null;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          parsed = { raw: rawBody };
        }

        const orderCode =
          parsed?.order_code ||
          parsed?.data?.order_code ||
          null;
        const nextStatus =
          parsed?.status ||
          parsed?.data?.status ||
          null;
        const doneImage =
          extractDoneImageUrl(parsed) ||
          null;
        const partnerNote =
          extractPartnerNoteText(parsed) ||
          null;

        await logWebhookToD1(env, orderCode, sigValid, rawBody);
        let webhookRefund = null;
        if (orderCode && (nextStatus || doneImage || partnerNote)) {
          await updateOrderStatusInD1(env, String(orderCode), nextStatus ? String(nextStatus) : null, {
            done_image: doneImage,
            partner_note: partnerNote
          });
          if (nextStatus) {
            webhookRefund = await refundCancelledOrderIfNeeded(env, String(orderCode), String(nextStatus));
          }
        }

        return jsonRes({
          status: true,
          received: true,
          order_code: orderCode,
          status_updated: nextStatus || null,
          ...(partnerNote ? { partner_note: partnerNote } : {}),
          ...(webhookRefund?.refunded ? { refunded: true, refunded_vnd: webhookRefund.refunded_vnd, balance: webhookRefund.balance } : {})
        }, 200, origin);
      }

      if (url.pathname.startsWith("/api/auth/")) {
        const authRes = await handleAuthRoutes(request, env, url, origin);
        if (authRes) return authRes;
      }

      if (url.pathname === "/api/admin/users" && request.method === "GET") {
        const res = await handleAdminRoutes(request, env, url, origin);
        if (res) return res;
      }

      if (url.pathname.startsWith("/api/admin/") || url.pathname === "/api/wallet/credit" || url.pathname === "/api/wallet/adjust" || url.pathname === "/api/wallet/history" || url.pathname.startsWith("/api/cards")) {
        const res = await handleAdminRoutes(request, env, url, origin);
        if (res) return res;
      }

      if (!env.SHOULDCARE_API_KEY) {
        return jsonRes({ status: false, message: "Thiếu SHOULDCARE_API_KEY" }, 500, origin);
      }

      if (url.pathname.startsWith("/api/roblox/")) {
        const res = await handleRobloxRoutes(request, env, url, origin);
        if (res) return res;
      }

      if (url.pathname.startsWith("/api/bot/")) {
        const botRes = await handleBotOrderRoutes(request, env, url, origin);
        if (botRes) return botRes;
      }

      if (url.pathname.startsWith("/api/orders/")) {
        const res = await handleOrderRoutes(request, env, url, origin);
        if (res) return res;
      }

      if (url.pathname.startsWith("/api/partner/")) {
        const res = await handlePartnerRoutes(request, env, url, origin);
        if (res) return res;
      }

      return jsonRes({ status: false, message: "Route không tồn tại", path: url.pathname }, 404, origin);
    } catch (err) {
      return jsonRes({
        status: false,
        message: `Lỗi máy chủ Worker: ${err && err.message ? err.message : "Unknown error"}`
      }, 500, origin);
    }
  }
};
