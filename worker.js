// worker_refund_safe_v2_5.js — Fast webhook ACK (<6s), ctx.waitUntil background Discord/D1 log, masked /api/health URL
const API_BASE = "https://shopshouldcare.com/api/v1";

const MIN_120H_ROBUX = 70;
const MIN_PLUS_ROBUX = 55;

const DEFAULT_APIBANK_TOKEN = "v3_DOlrLEJWU7eN6pg43Z3n4dx0tU0iZB4BwAcxvZocLUc1bWjlW8gKV6wQGg63Fyyt";
const DEFAULT_APIBANK_HISTORY_URL = "https://apibank.com.vn/v3/mbbank/transhistory/v3_DOlrLEJWU7eN6pg43Z3n4dx0tU0iZB4BwAcxvZocLUc1bWjlW8gKV6wQGg63Fyyt";
const DEFAULT_SEPAY_API_KEY = "S268HCLGDTNUDMYIFVVXKQOO7YTQAHWPI0QKBK40JPEL9TIVGF3PANDHB3ZU1ZFW";

// Cache TTL (giây) để giảm tối đa số lượng query đọc D1
const CACHE_TTL_LEADERBOARD = 300; // 5 phút
const CACHE_TTL_ADMIN_USERS = 120; // 2 phút
const CACHE_TTL_ORDERS = 60;       // 1 phút (được cập nhật ngay khi có ghi mới)

function corsHeaders(origin = "*") {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Auth-Token, X-Token, X-Idempotency-Key, Idempotency-Key, X-Signature, X-Api-Key, X-Apibank-Token, X-Sepay-Api-Key",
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

function isD1QuotaOrReadBlockedError(err) {
  const msg = String((err && (err.message || err.cause?.message)) || err || "").toLowerCase();
  return (
    msg.includes("quota") ||
    msg.includes("limit") ||
    msg.includes("too many requests") ||
    msg.includes("rate limit") ||
    msg.includes("d1_error") ||
    msg.includes("read")
  );
}

function markD1TemporarilyBlocked(err) {
  if (isD1QuotaOrReadBlockedError(err)) {
    globalThis.__miyanoD1BlockedUntil = Date.now() + 10 * 60 * 1000;
  }
}

function isD1TemporarilyBlocked() {
  return Number(globalThis.__miyanoD1BlockedUntil || 0) > Date.now();
}

function canUseDb(env) {
  return hasDb(env) && !isD1TemporarilyBlocked();
}

async function kvGetJsonSafe(env, key, fallback = null) {
  if (!hasKv(env) || !key) return fallback;
  try {
    const val = await env.KV.get(key, "json");
    return val !== null && val !== undefined ? val : fallback;
  } catch {
    return fallback;
  }
}

async function kvPutJsonSafe(env, key, value, ttlSeconds = undefined) {
  if (!hasKv(env) || !key) return false;
  try {
    const payload = typeof value === "string" ? value : JSON.stringify(value);
    if (ttlSeconds && Number(ttlSeconds) > 0) {
      await env.KV.put(key, payload, { expirationTtl: Math.round(Number(ttlSeconds)) });
    } else {
      await env.KV.put(key, payload);
    }
    return true;
  } catch {
    return false;
  }
}

async function kvDeleteSafe(env, key) {
  if (!hasKv(env) || !key) return false;
  try {
    await env.KV.delete(key);
    return true;
  } catch {
    return false;
  }
}

function getMemoryCache() {
  if (!globalThis.__miyanoMemCache) {
    globalThis.__miyanoMemCache = new Map();
  }
  return globalThis.__miyanoMemCache;
}

function memCacheGet(key) {
  const entry = getMemoryCache().get(key);
  if (!entry) return null;
  if (entry.exp && Date.now() > entry.exp) {
    getMemoryCache().delete(key);
    return null;
  }
  return entry.val;
}

function memCacheSet(key, val, ttlSeconds = 60) {
  getMemoryCache().set(key, {
    val,
    exp: ttlSeconds > 0 ? Date.now() + ttlSeconds * 1000 : 0
  });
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

async function syncUserToCaches(env, userRec) {
  if (!userRec || !userRec.username) return;
  const lowerU = String(userRec.username).toLowerCase();
  const lowerE = userRec.email ? String(userRec.email).toLowerCase() : "";
  getMemoryAuthStore().users.set(lowerU, userRec);
  if (hasKv(env)) {
    await kvPutJsonSafe(env, `user:u:${lowerU}`, userRec);
    if (lowerE) {
      try { await env.KV.put(`user:e:${lowerE}`, userRec.username); } catch {}
    }
  }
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
    obj.cancel_image,
    obj.cancelImage,
    obj.reject_image,
    obj.rejectImage,
    obj.refund_image,
    obj.refundImage,
    obj.evidence_image,
    obj.evidenceImage,
    obj.proof,
    obj.evidence,
    obj.image,
    obj.image_url,
    obj.imageUrl,
    obj.screenshot,
    obj.screenshot_url,
    obj.data && obj.data.done_image,
    obj.data && obj.data.doneImage,
    obj.data && obj.data.proof_image,
    obj.data && obj.data.proofImage,
    obj.data && obj.data.cancel_image,
    obj.data && obj.data.reject_image,
    obj.data && obj.data.evidence_image,
    obj.data && obj.data.proof,
    obj.data && obj.data.evidence,
    obj.data && obj.data.image,
    obj.data && obj.data.image_url,
    obj.data && obj.data.imageUrl,
    obj.data && obj.data.screenshot,
    obj.data && obj.data.screenshot_url,
    obj.order && obj.order.done_image,
    obj.order && obj.order.proof_image,
    obj.order && obj.order.cancel_image,
    obj.order && obj.order.image,
    obj.order && obj.order.image_url,
    obj.data && obj.data.order && obj.data.order.done_image,
    obj.data && obj.data.order && obj.data.order.proof_image,
    obj.data && obj.data.order && obj.data.order.cancel_image,
    obj.data && obj.data.order && obj.data.order.image,
    obj.data && obj.data.order && obj.data.order.image_url
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) {
      const val = c.trim();
      if (/^https?:\/\//i.test(val) || val.startsWith("/") || val.startsWith("data:image/")) return val;
    } else if (c && typeof c === "object") {
      const nested = c.url || c.image_url || c.imageUrl || c.link || c.src;
      if (typeof nested === "string" && nested.trim()) {
        const val = nested.trim();
        if (/^https?:\/\//i.test(val) || val.startsWith("/") || val.startsWith("data:image/")) return val;
      }
    }
  }
  return null;
}

function extractPartnerNoteText(obj) {
  if (!obj || typeof obj !== "object") return null;
  const candidates = [
    obj.cancel_reason,
    obj.cancelReason,
    obj.cancellation_reason,
    obj.cancellationReason,
    obj.reject_reason,
    obj.rejectReason,
    obj.refund_reason,
    obj.refundReason,
    obj.reason,
    obj.partner_note,
    obj.partnerNote,
    obj.partner_content,
    obj.partnerContent,
    obj.partner_message,
    obj.agent_note,
    obj.agent_content,
    obj.agent_message,
    obj.status_note,
    obj.note,
    obj.content,
    obj.message,
    obj.data && obj.data.cancel_reason,
    obj.data && obj.data.cancelReason,
    obj.data && obj.data.cancellation_reason,
    obj.data && obj.data.reject_reason,
    obj.data && obj.data.refund_reason,
    obj.data && obj.data.reason,
    obj.data && obj.data.partner_note,
    obj.data && obj.data.partnerNote,
    obj.data && obj.data.partner_content,
    obj.data && obj.data.agent_note,
    obj.data && obj.data.agent_content,
    obj.data && obj.data.note,
    obj.data && obj.data.content,
    obj.data && obj.data.message,
    obj.data && obj.data.status_note,
    obj.order && obj.order.cancel_reason,
    obj.order && obj.order.reject_reason,
    obj.order && obj.order.reason,
    obj.order && obj.order.partner_note,
    obj.order && obj.order.partner_content,
    obj.order && obj.order.note,
    obj.order && obj.order.message,
    obj.data && obj.data.order && obj.data.order.cancel_reason,
    obj.data && obj.data.order && obj.data.order.reject_reason,
    obj.data && obj.data.order && obj.data.order.reason,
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

const __miyanoSchemaChecked = (globalThis.__miyanoSchemaChecked = globalThis.__miyanoSchemaChecked || new Set());
async function runSchemaOnce(key, fn) {
  if (__miyanoSchemaChecked.has(key)) return;
  await fn();
  __miyanoSchemaChecked.add(key);
}

async function ensureUsersTotalDepositedColumn(env) {
  if (!canUseDb(env)) return;
  await runSchemaOnce("users_total_deposited", async () => {
    try {
      await env.DB.prepare("ALTER TABLE users ADD COLUMN total_deposited INTEGER NOT NULL DEFAULT 0").run();
    } catch {}
  });
}

async function ensureAuthTables(env) {
  if (!canUseDb(env)) return;
  await runSchemaOnce("auth_tables", async () => {
    try {
      await env.DB.batch([
        env.DB.prepare(`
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
        `),
        env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS user_sessions (
            token TEXT PRIMARY KEY,
            username TEXT NOT NULL,
            email TEXT,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL
          )
        `),
        env.DB.prepare(`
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
        `),
        env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_wallet_tx_user_kind_ref ON wallet_transactions(username, kind, ref_code)`)
      ]);
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  });
}

async function ensureSepayTables(env) {
  if (!canUseDb(env)) return;
  await runSchemaOnce("sepay_tables", async () => {
    try {
      await env.DB.batch([
        env.DB.prepare(`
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
        `),
        env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_sepay_ref_code ON sepay_transactions(reference_code)`),
        env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_sepay_user_status ON sepay_transactions(matched_username, status)`)
      ]);
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  });
}

async function ensureOrdersWebUserColumn(env) {
  if (!canUseDb(env)) return;
  try {
    await env.DB.prepare("ALTER TABLE orders ADD COLUMN web_username TEXT").run();
  } catch {}
}

async function ensureOrdersRefundColumn(env) {
  if (!canUseDb(env)) return;
  try {
    await env.DB.prepare("ALTER TABLE orders ADD COLUMN refunded_at TEXT").run();
  } catch {}
}

async function ensureOrdersPartnerNoteColumn(env) {
  if (!canUseDb(env)) return;
  try {
    await env.DB.prepare("ALTER TABLE orders ADD COLUMN partner_note TEXT").run();
  } catch {}
}

async function ensureOrdersTable(env) {
  if (!canUseDb(env)) return;
  await runSchemaOnce("orders_table", async () => {
    try {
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
      await env.DB.batch([
        env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_orders_partner_code ON orders(partner_order_code)`),
        env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_orders_web_user ON orders(web_username)`),
        env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_orders_username ON orders(username)`),
        env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at)`)
      ]);
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  });
}

async function ensureCardsTable(env) {
  if (!canUseDb(env)) return;
  await runSchemaOnce("cards_table", async () => {
    try {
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
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  });
}

async function ensureWebhookLogsTable(env) {
  if (!canUseDb(env)) return;
  await runSchemaOnce("webhook_logs_table", async () => {
    try {
      await env.DB.prepare(`
        CREATE TABLE IF NOT EXISTS webhook_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          order_code TEXT,
          signature_valid INTEGER NOT NULL DEFAULT 0,
          payload TEXT,
          received_at TEXT NOT NULL
        )
      `).run();
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  });
}


function runInBackground(ctx, promiseFactory) {
  let task;
  try {
    task = Promise.resolve().then(promiseFactory).catch((err) => {
      console.error("background task error:", err);
    });
  } catch (err) {
    console.error("background task init error:", err);
    return;
  }
  if (ctx && typeof ctx.waitUntil === "function") {
    try {
      ctx.waitUntil(task);
    } catch {}
  }
}

async function safeLogWebhookToD1(env, orderCode, signatureValid, rawBody) {
  if (!canUseDb(env)) return;
  try {
    await Promise.race([
      logWebhookToD1(env, orderCode, signatureValid, rawBody),
      new Promise((resolve) => setTimeout(resolve, 1500))
    ]);
  } catch {}
}

async function logWebhookToD1(env, orderCode, signatureValid, rawBody) {
  if (!canUseDb(env)) return;
  try {
    await ensureWebhookLogsTable(env);
    await env.DB.prepare(`
      INSERT INTO webhook_logs (order_code, signature_valid, payload, received_at)
      VALUES (?1, ?2, ?3, ?4)
    `).bind(
      orderCode || null,
      signatureValid ? 1 : 0,
      String(rawBody ?? "").slice(0, 4000),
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
    // Ưu tiên kiểm tra KV trước để tiết kiệm D1 read
    if (hasKv(env)) {
      try {
        const k = `wtx:${cleanU.toLowerCase()}`;
        const existing = (await env.KV.get(k, "json")) || [];
        if (Array.isArray(existing) && existing.some((it) => it && it.kind === "refund" && String(it.ref_code || "").trim() === cleanRef)) {
          return;
        }
      } catch {}
    }
    if (canUseDb(env)) {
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
  }

  if (canUseDb(env)) {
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

// Tối ưu D1: Ưu tiên Memory -> KV -> D1 (và cache ngược lại vào Memory + KV)
async function findUserByIdentifier(env, identifier) {
  const clean = String(identifier || "").trim();
  if (!clean) return null;
  const lower = clean.toLowerCase();

  // 1. Memory cache
  const mem = getMemoryAuthStore().users;
  const directMem = mem.get(lower);
  if (directMem) return directMem;
  for (const u of mem.values()) {
    if (u.username.toLowerCase() === lower || (u.email && u.email.toLowerCase() === lower)) {
      return u;
    }
  }

  // 2. KV cache (tiết kiệm tối đa D1 read)
  if (hasKv(env)) {
    const byUser = await kvGetJsonSafe(env, `user:u:${lower}`);
    if (byUser) {
      mem.set(String(byUser.username).toLowerCase(), byUser);
      return byUser;
    }
    try {
      const mappedUser = await env.KV.get(`user:e:${lower}`);
      if (mappedUser) {
        const byEmailUser = await kvGetJsonSafe(env, `user:u:${String(mappedUser).toLowerCase()}`);
        if (byEmailUser) {
          mem.set(String(byEmailUser.username).toLowerCase(), byEmailUser);
          return byEmailUser;
        }
      }
    } catch {}
  }

  // 3. Fallback D1
  if (canUseDb(env)) {
    try {
      await ensureAuthTables(env);
      await ensureUsersTotalDepositedColumn(env);
      const row = await env.DB.prepare(
        "SELECT id, username, email, password_hash, password_salt, balance, COALESCE(total_deposited, 0) AS total_deposited, created_at, updated_at FROM users WHERE lower(username) = ?1 OR lower(email) = ?1 LIMIT 1"
      ).bind(lower).first();
      if (row) {
        await syncUserToCaches(env, row);
        return row;
      }
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  }

  return null;
}

async function saveUserRecord(env, userRec, isUpdate = false) {
  const lowerU = String(userRec.username).toLowerCase();

  if (canUseDb(env)) {
    try {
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
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  }

  await syncUserToCaches(env, userRec);
  await kvDeleteSafe(env, "cache:admin:users");
  getMemoryCache().delete("cache:admin:users");
}

async function createAndSaveSession(env, username, email) {
  const token = generateSessionToken();
  const now = new Date();
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const sessionObj = { token, username, email: email || "", created_at: createdAt, expires_at: expiresAt };

  if (canUseDb(env)) {
    try {
      await ensureAuthTables(env);
      await env.DB.prepare(
        "INSERT INTO user_sessions (token, username, email, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)"
      ).bind(token, username, email || null, createdAt, expiresAt).run();
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  }

  if (hasKv(env)) {
    await kvPutJsonSafe(env, `sess:${token}`, sessionObj, 7 * 24 * 3600);
  }

  getMemoryAuthStore().sessions.set(token, sessionObj);
  return sessionObj;
}

// Tối ưu D1: Kiểm tra Memory -> KV -> D1
async function getSessionFromToken(env, token) {
  if (!token) return null;

  const memSess = getMemoryAuthStore().sessions.get(token);
  if (memSess && new Date(memSess.expires_at).getTime() > Date.now()) {
    return memSess;
  }

  if (hasKv(env)) {
    const kvSess = await kvGetJsonSafe(env, `sess:${token}`);
    if (kvSess && new Date(kvSess.expires_at).getTime() > Date.now()) {
      getMemoryAuthStore().sessions.set(token, kvSess);
      return kvSess;
    }
  }

  if (canUseDb(env)) {
    try {
      await ensureAuthTables(env);
      const row = await env.DB.prepare(
        "SELECT token, username, email, created_at, expires_at FROM user_sessions WHERE token = ?1 LIMIT 1"
      ).bind(token).first();
      if (row && new Date(row.expires_at).getTime() > Date.now()) {
        getMemoryAuthStore().sessions.set(token, row);
        await kvPutJsonSafe(env, `sess:${token}`, row, 7 * 24 * 3600);
        return row;
      }
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  }

  return null;
}

async function deleteSessionToken(env, token) {
  if (!token) return;
  if (canUseDb(env)) {
    try {
      await ensureAuthTables(env);
      await env.DB.prepare("DELETE FROM user_sessions WHERE token = ?1").bind(token).run();
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  }
  await kvDeleteSafe(env, `sess:${token}`);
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

function calcServerOrderPriceVnd(orderType, robuxAmount) {
  const qty = Math.max(0, Number(robuxAmount) || 0);
  if (orderType === "robux-120h") {
    return Math.round((qty / 70) * 11000);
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

  if (globalThis.__miyanoWalletTx && globalThis.__miyanoWalletTx.has(cleanU)) {
    const memList = globalThis.__miyanoWalletTx.get(cleanU) || [];
    if (memList.some((it) => it && it.kind === "refund" && cleanCodes.includes(String(it.ref_code || "").trim()))) {
      return true;
    }
  }

  if (hasKv(env)) {
    try {
      const kvList = (await env.KV.get(`wtx:${cleanU}`, "json")) || [];
      if (Array.isArray(kvList) && kvList.some((it) => it && it.kind === "refund" && cleanCodes.includes(String(it.ref_code || "").trim()))) {
        return true;
      }
    } catch {}
  }

  if (canUseDb(env)) {
    try {
      await ensureAuthTables(env);
      const placeholders = cleanCodes.map(() => "?").join(", ");
      const found = await env.DB.prepare(
        `SELECT id FROM wallet_transactions
         WHERE lower(username) = ? AND kind = 'refund' AND ref_code IN (${placeholders})
         LIMIT 1`
      ).bind(cleanU, ...cleanCodes).first();
      if (found) return true;
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  }

  return false;
}

function getMemoryRefundedCodesSet() {
  if (!globalThis.__miyanoRefundedCodes) {
    globalThis.__miyanoRefundedCodes = new Set();
  }
  return globalThis.__miyanoRefundedCodes;
}

function getMemoryRefundInflightSet() {
  if (!globalThis.__miyanoRefundInflight) {
    globalThis.__miyanoRefundInflight = new Set();
  }
  return globalThis.__miyanoRefundInflight;
}

async function isCodeAlreadyRefundedInKv(env, codeSet = []) {
  if (!hasKv(env) || !codeSet.length) return false;
  for (const c of codeSet) {
    const norm = String(c || "").trim().toUpperCase();
    if (!norm) continue;
    try {
      const lockVal = await env.KV.get(`refund:lock:${norm}`);
      if (lockVal) return true;
    } catch {}
  }
  return false;
}

async function markCodeRefundedInKvAndMem(env, codeSet = [], meta = {}) {
  const payload = JSON.stringify({
    refunded_at: meta.refunded_at || new Date().toISOString(),
    username: meta.username || "",
    amount: Math.max(0, Math.round(Number(meta.amount || 0)))
  });
  const memSet = getMemoryRefundedCodesSet();
  for (const c of codeSet) {
    const norm = String(c || "").trim().toUpperCase();
    if (!norm) continue;
    memSet.add(norm);
    if (hasKv(env)) {
      try {
        await env.KV.put(`refund:lock:${norm}`, payload);
      } catch {}
    }
  }
}

async function updateOrderRefundedAtInKvAndMem(env, codeSet = [], nowIso = "") {
  const ts = nowIso || new Date().toISOString();
  const lowerSet = new Set((codeSet || []).map((c) => String(c || "").trim().toLowerCase()).filter(Boolean));
  if (!lowerSet.size) return;

  if (hasKv(env)) {
    try {
      const existing = (await env.KV.get("orders:list", "json")) || [];
      if (Array.isArray(existing) && existing.length) {
        let changed = false;
        for (const item of existing) {
          const pCode = String(item?.partner_order_code || "").trim().toLowerCase();
          const lCode = String(item?.local_order_code || "").trim().toLowerCase();
          if ((pCode && lowerSet.has(pCode)) || (lCode && lowerSet.has(lCode))) {
            item.refunded_at = item.refunded_at || ts;
            item.updated_at = ts;
            changed = true;
          }
        }
        if (changed) {
          await kvPutJsonSafe(env, "orders:list", existing);
        }
      }
    } catch {}
  }

  const mem = getMemoryOrdersStore();
  for (const item of mem) {
    const pCode = String(item?.partner_order_code || "").trim().toLowerCase();
    const lCode = String(item?.local_order_code || "").trim().toLowerCase();
    if ((pCode && lowerSet.has(pCode)) || (lCode && lowerSet.has(lCode))) {
      item.refunded_at = item.refunded_at || ts;
      item.updated_at = ts;
    }
  }
}

async function findOrderPriceFromCaches(env, codeSet = []) {
  const lowerSet = new Set((codeSet || []).map((c) => String(c || "").trim().toLowerCase()).filter(Boolean));
  if (!lowerSet.size) return null;

  for (const item of getMemoryOrdersStore()) {
    const pCode = String(item?.partner_order_code || "").trim().toLowerCase();
    const lCode = String(item?.local_order_code || "").trim().toLowerCase();
    if ((pCode && lowerSet.has(pCode)) || (lCode && lowerSet.has(lCode))) {
      return item;
    }
  }

  if (hasKv(env)) {
    try {
      const kvList = (await env.KV.get("orders:list", "json")) || [];
      if (Array.isArray(kvList)) {
        for (const item of kvList) {
          const pCode = String(item?.partner_order_code || "").trim().toLowerCase();
          const lCode = String(item?.local_order_code || "").trim().toLowerCase();
          if ((pCode && lowerSet.has(pCode)) || (lCode && lowerSet.has(lCode))) {
            return item;
          }
        }
      }
    } catch {}
  }
  return null;
}

async function refundOrderByCode(env, orderCode, fallbackUser = null, fallbackAmount = null) {
  const codeTrim = String(orderCode || "").trim();
  if (!codeTrim) {
    return { refunded: false, reason: "missing_order_code" };
  }

  // Khóa chống chạy song song (in-flight lock) trên cùng isolate
  const inflight = getMemoryRefundInflightSet();
  const lockKey = codeTrim.toUpperCase();
  if (inflight.has(lockKey)) {
    return {
      refunded: false,
      alreadyRefunded: true,
      reason: "refund_in_progress"
    };
  }
  inflight.add(lockKey);

  try {
    let row = null;
    if (canUseDb(env)) {
      try {
        await ensureOrdersTable(env);
        row = await env.DB.prepare(
          `SELECT local_order_code, partner_order_code, web_username, order_type, robux_amount, price_vnd, plus_mode, refunded_at
           FROM orders
           WHERE partner_order_code = ? OR local_order_code = ?
           LIMIT 1`
        ).bind(codeTrim, codeTrim).first();
      } catch (err) {
        markD1TemporarilyBlocked(err);
      }
    }

    const cachedRow = row || (await findOrderPriceFromCaches(env, [codeTrim]));
    const targetWebUser = String(
      cachedRow?.web_username || fallbackUser || ""
    ).replace(/^@+/, "").trim();
    if (!targetWebUser) return { refunded: false, reason: "missing_web_username" };

    const agencyCode = String(cachedRow?.partner_order_code || "").trim();
    const localCode = String(cachedRow?.local_order_code || "").trim();
    const codeSet = [...new Set([agencyCode, localCode, codeTrim].map((c) => String(c || "").trim()).filter(Boolean))];
    const normUpperSet = codeSet.map((c) => c.toUpperCase());

    // 1) Kiểm tra lớp khóa Memory
    const memRefunded = getMemoryRefundedCodesSet();
    if (normUpperSet.some((c) => memRefunded.has(c))) {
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

    // 2) Kiểm tra lớp khóa KV (chống hoàn trùng kể cả khi D1 lỗi/đang nghẽn)
    if (await isCodeAlreadyRefundedInKv(env, codeSet)) {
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

    // 3) Kiểm tra cột refunded_at & lịch sử wallet_transactions (kind = 'refund')
    const alreadyTx = await hasExistingRefundTx(env, targetWebUser, codeSet);
    if ((cachedRow && cachedRow.refunded_at) || alreadyTx) {
      await markCodeRefundedInKvAndMem(env, codeSet, {
        refunded_at: cachedRow?.refunded_at || new Date().toISOString(),
        username: targetWebUser,
        amount: 0
      });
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

    // 4) Tính chính xác số tiền hoàn:
    // Ưu tiên số tiền đã lưu trên đơn hàng (row.price_vnd), sau đó mới tới fallbackAmount,
    // cuối cùng mới tính lại bằng calcServerOrderPriceVnd.
    const storedPrice = Number(cachedRow?.price_vnd);
    const fbAmt = Number(fallbackAmount);
    const refundAmount = Number.isFinite(storedPrice) && storedPrice > 0
      ? Math.round(storedPrice)
      : (Number.isFinite(fbAmt) && fbAmt > 0
        ? Math.round(fbAmt)
        : calcServerOrderPriceVnd(cachedRow?.order_type, cachedRow?.robux_amount));

    if (!Number.isFinite(refundAmount) || refundAmount <= 0) {
      return { refunded: false, reason: "zero_amount" };
    }

    const nowIso = new Date().toISOString();
    const refCodeFinal = agencyCode || localCode || codeTrim;

    // 5) Khóa nguyên tử (Atomic Claim) trên D1 trước khi cộng tiền ví
    if (canUseDb(env) && codeSet.length) {
      try {
        await ensureOrdersTable(env);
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
          await markCodeRefundedInKvAndMem(env, codeSet, {
            refunded_at: nowIso,
            username: targetWebUser,
            amount: 0
          });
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
      } catch (err) {
        markD1TemporarilyBlocked(err);
      }
    }

    // 6) Đánh dấu khóa KV + Memory NGAY trước khi cộng tiền để chặn race condition giữa 2 request
    await markCodeRefundedInKvAndMem(env, codeSet, {
      refunded_at: nowIso,
      username: targetWebUser,
      amount: refundAmount
    });
    await updateOrderRefundedAtInKvAndMem(env, codeSet, nowIso);

    const user = await findUserByIdentifier(env, targetWebUser);
    if (!user) return { refunded: false, reason: "user_not_found" };

    // 7) Cộng tiền nguyên tử trên D1 (nếu khả dụng) để tránh ghi đè số dư cũ
    let nextBal = Math.max(0, Math.round(Number(user.balance || 0))) + refundAmount;
    if (canUseDb(env)) {
      try {
        await ensureAuthTables(env);
        const upd = await env.DB.prepare(
          `UPDATE users
           SET balance = balance + ?1, updated_at = ?2
           WHERE lower(username) = ?3
           RETURNING id, username, email, password_hash, password_salt, balance, COALESCE(total_deposited, 0) AS total_deposited, created_at, updated_at`
        ).bind(refundAmount, nowIso, String(user.username).toLowerCase()).first();
        if (upd) {
          nextBal = Math.max(0, Math.round(Number(upd.balance || 0)));
          await syncUserToCaches(env, upd);
          await kvDeleteSafe(env, "cache:admin:users");
          getMemoryCache().delete("cache:admin:users");
        } else {
          await saveUserRecord(env, { ...user, balance: nextBal, updated_at: nowIso }, true);
        }
      } catch (err) {
        markD1TemporarilyBlocked(err);
        await saveUserRecord(env, { ...user, balance: nextBal, updated_at: nowIso }, true);
      }
    } else {
      await saveUserRecord(env, { ...user, balance: nextBal, updated_at: nowIso }, true);
    }

    await logWalletTransaction(
      env,
      user.username,
      refundAmount,
      nextBal,
      "refund",
      `Hoàn tiền đơn đại lý không nhận/hủy (${refCodeFinal})`,
      refCodeFinal
    );

    return {
      refunded: true,
      username: user.username,
      refunded_vnd: refundAmount,
      balance: nextBal,
      balance_text: `${nextBal.toLocaleString("vi-VN")} VNĐ`
    };
  } finally {
    inflight.delete(lockKey);
  }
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

async function updateOrderStatusInD1(env, orderCode, nextStatus, extra = {}) {
  if (!orderCode) return;
  const now = new Date().toISOString();

  if (canUseDb(env)) {
    try {
      await ensureOrdersTable(env);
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
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  }

  // Đồng bộ nhanh trong KV orders:list để không phải đọc lại D1
  if (hasKv(env)) {
    try {
      const existing = (await env.KV.get("orders:list", "json")) || [];
      if (Array.isArray(existing) && existing.length) {
        let changed = false;
        const codeLower = String(orderCode).toLowerCase();
        for (const item of existing) {
          const pCode = String(item?.partner_order_code || "").toLowerCase();
          const lCode = String(item?.local_order_code || "").toLowerCase();
          if (pCode === codeLower || lCode === codeLower) {
            if (nextStatus) item.status = nextStatus;
            if (extra.done_image) item.done_image = extra.done_image;
            if (extra.partner_note) item.partner_note = extra.partner_note;
            item.updated_at = now;
            changed = true;
          }
        }
        if (changed) {
          await kvPutJsonSafe(env, "orders:list", existing);
        }
      }
    } catch {}
  }

  const mem = getMemoryOrdersStore();
  const codeLower = String(orderCode).toLowerCase();
  for (const item of mem) {
    const pCode = String(item?.partner_order_code || "").toLowerCase();
    const lCode = String(item?.local_order_code || "").toLowerCase();
    if (pCode === codeLower || lCode === codeLower) {
      if (nextStatus) item.status = nextStatus;
      if (extra.done_image) item.done_image = extra.done_image;
      if (extra.partner_note) item.partner_note = extra.partner_note;
      item.updated_at = now;
    }
  }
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
      let parsedRaw = null;
      try {
        if (row.raw_response && typeof row.raw_response === "string") {
          parsedRaw = JSON.parse(row.raw_response);
        }
      } catch {}
      const nextStatus = String(inner.status || respData.status || row.status || "").trim();
      const imgUrl = extractDoneImageUrl(respData) || extractDoneImageUrl(inner) || extractDoneImageUrl(parsedRaw) || row.done_image || null;
      const noteText = extractPartnerNoteText(respData) || extractPartnerNoteText(inner) || extractPartnerNoteText(parsedRaw) || row.partner_note || null;
      const mappedStatus = isCancelledLikeStatus(nextStatus) ? "rejected" : (nextStatus || row.status);
      const mappedColor = mappedStatus === "rejected"
        ? "red"
        : (["accepted", "completed", "done", "success"].includes(String(mappedStatus || "").toLowerCase()) ? "green" : "yellow");

      const statusChanged = mappedStatus !== row.status;
      const imgChanged = Boolean(imgUrl && imgUrl !== row.done_image);
      const noteChanged = Boolean(noteText && noteText !== row.partner_note);

      if (statusChanged || imgChanged || noteChanged) {
        updatedList[i] = {
          ...row,
          status: mappedStatus,
          status_color: mappedColor,
          done_image: imgUrl || row.done_image || null,
          partner_note: noteText || row.partner_note || null,
          updated_at: new Date().toISOString()
        };
        if (canUseDb(env)) {
          await updateOrderStatusInD1(env, code, mappedStatus || null, {
            done_image: imgUrl || null,
            partner_note: noteText || null
          });
          if (nextStatus) {
            await refundCancelledOrderIfNeeded(env, code, nextStatus);
            if (isCompletedOrderStatusValue(nextStatus)) {
              await dispatchCompletedOrderDiscordWebhook(env, code, {
                ...row,
                status: mappedStatus,
                done_image: imgUrl || row.done_image || null,
                partner_note: noteText || row.partner_note || null
              });
            }
          }
        }
      }
    } catch {}
  }

  return updatedList;
}

// Tối ưu D1: Loại bỏ lệnh UPDATE dư thừa sau khi trừ tiền nguyên tử
async function deductUserBalanceForOrder(env, username, amountVnd, refCode = "") {
  const cleanU = String(username || "").trim();
  const cost = Math.max(0, Math.round(Number(amountVnd) || 0));
  if (!cleanU || cost <= 0) {
    const u = await findUserByIdentifier(env, cleanU);
    const bal = Math.max(0, Math.round(Number(u?.balance || 0)));
    return { ok: true, balance: bal, deducted: 0 };
  }

  if (canUseDb(env)) {
    try {
      await ensureAuthTables(env);
      const nowIso = new Date().toISOString();
      const upd = await env.DB.prepare(
        `UPDATE users
         SET balance = balance - ?1, updated_at = ?2
         WHERE lower(username) = ?3 AND balance >= ?1
         RETURNING id, username, email, password_hash, password_salt, balance, COALESCE(total_deposited, 0) AS total_deposited, created_at, updated_at`
      ).bind(cost, nowIso, cleanU.toLowerCase()).first();

      if (!upd) {
        const latest = await findUserByIdentifier(env, cleanU);
        const curBal = Math.max(0, Math.round(Number(latest?.balance || 0)));
        return {
          ok: false,
          message: `Số dư không đủ (${curBal.toLocaleString("vi-VN")} VNĐ < ${cost.toLocaleString("vi-VN")} VNĐ). Vui lòng nạp thêm tiền.`
        };
      }

      const nextBal = Math.max(0, Math.round(Number(upd.balance || 0)));
      // Chỉ đồng bộ vào cache KV + Memory (KHÔNG UPDATE ngược lại D1 nữa!)
      await syncUserToCaches(env, upd);
      await kvDeleteSafe(env, "cache:admin:users");
      getMemoryCache().delete("cache:admin:users");
      await logWalletTransaction(
        env,
        upd.username,
        -cost,
        nextBal,
        "order",
        `Trừ tiền đơn hàng (${cost.toLocaleString("vi-VN")} VNĐ)`,
        refCode
      );
      return { ok: true, balance: nextBal, deducted: cost };
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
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
  const partnerCode = String(
    r.partner_order_code || r.trans_id || r.order_code || r.code || ""
  ).trim();
  const isLocalOnly = /^LOC(120|PLS|VSP)_/i.test(partnerCode);
  const agencyCode = isLocalOnly ? "" : partnerCode;
  const storageKey = String(r.local_order_code || agencyCode || r.id || ("ORD_" + (idx + 1))).trim();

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
    local_order_code: storageKey,
    partner_order_code: agencyCode || null,
    order_code: agencyCode || "",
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
    refunded_at: r.refunded_at || null,
    done_image: r.done_image || null,
    partner_note: r.partner_note || null,
    note,
    created_at: createdAt,
    updated_at: updatedAt
  };
}

async function saveOrderToD1(env, record) {
  const cleanPartnerCode = String(record.partner_order_code || "").trim();
  const dbKey = cleanPartnerCode || String(record.local_order_code || `ERR_${Date.now().toString(36).toUpperCase()}`).trim();
  const normalizedRecord = {
    ...record,
    local_order_code: dbKey,
    partner_order_code: cleanPartnerCode || null,
    order_code: cleanPartnerCode || ""
  };

  if (canUseDb(env)) {
    try {
      await ensureOrdersTable(env);
      await env.DB.prepare(`
        INSERT INTO orders (
          local_order_code, partner_order_code, order_type, username, user_id,
          gamepass_id, place_id, robux_amount, price_vnd, supplier, supplier_label,
          plus_mode, status, done_image, partner_note, idempotency_key, raw_response, created_at, updated_at, web_username
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)
        ON CONFLICT(local_order_code) DO UPDATE SET
          partner_order_code = COALESCE(excluded.partner_order_code, orders.partner_order_code),
          price_vnd = COALESCE(excluded.price_vnd, orders.price_vnd),
          supplier = COALESCE(excluded.supplier, orders.supplier),
          supplier_label = COALESCE(excluded.supplier_label, orders.supplier_label),
          plus_mode = COALESCE(excluded.plus_mode, orders.plus_mode),
          status = COALESCE(excluded.status, orders.status),
          done_image = COALESCE(excluded.done_image, orders.done_image),
          partner_note = COALESCE(excluded.partner_note, orders.partner_note),
          raw_response = excluded.raw_response,
          updated_at = excluded.updated_at,
          web_username = COALESCE(excluded.web_username, orders.web_username)
      `).bind(
        normalizedRecord.local_order_code,
        normalizedRecord.partner_order_code,
        normalizedRecord.order_type,
        normalizedRecord.username ?? null,
        normalizedRecord.user_id ?? null,
        normalizedRecord.gamepass_id ?? null,
        normalizedRecord.place_id ?? null,
        normalizedRecord.robux_amount,
        normalizedRecord.price_vnd ?? null,
        normalizedRecord.supplier ?? null,
        normalizedRecord.supplier_label ?? null,
        normalizedRecord.plus_mode ?? null,
        normalizedRecord.status || "pending",
        normalizedRecord.done_image ?? null,
        normalizedRecord.partner_note ?? null,
        normalizedRecord.idempotency_key ?? null,
        normalizedRecord.raw_response ?? null,
        normalizedRecord.created_at,
        normalizedRecord.updated_at,
        normalizedRecord.web_username ?? null
      ).run();
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  }

  if (hasKv(env)) {
    try {
      const existing = (await env.KV.get("orders:list", "json")) || [];
      const filtered = Array.isArray(existing)
        ? existing.filter((x) => String(x?.local_order_code || x?.partner_order_code || "").toLowerCase() !== dbKey.toLowerCase())
        : [];
      filtered.unshift(normalizedRecord);
      await kvPutJsonSafe(env, "orders:list", filtered.slice(0, 500));
    } catch {}
  }

  const mem = getMemoryOrdersStore();
  const idx = mem.findIndex((x) => String(x?.local_order_code || x?.partner_order_code || "").toLowerCase() === dbKey.toLowerCase());
  if (idx >= 0) mem[idx] = { ...mem[idx], ...normalizedRecord };
  else mem.unshift(normalizedRecord);
  if (mem.length > 500) mem.length = 500;
}

// Tối ưu D1: Ưu tiên đọc KV ("orders:list"), chỉ query D1 khi KV rỗng
async function listOrders(env, limit = 500) {
  const maxItems = Math.min(1000, Math.max(1, Number(limit) || 500));
  const byKey = new Map();

  const addOrder = (raw, idx) => {
    if (isOrderOlderThanOneWeek(raw)) return;
    const norm = normalizeAnyOrderRow(raw, idx);
    if (!norm || isOrderOlderThanOneWeek(norm)) return;
    const key = String(norm.partner_order_code || norm.local_order_code || norm.id).toLowerCase();
    if (!byKey.has(key)) {
      byKey.set(key, norm);
    } else {
      const existing = byKey.get(key);
      byKey.set(key, {
        ...existing,
        partner_order_code: existing.partner_order_code || norm.partner_order_code,
        order_code: existing.order_code || norm.order_code,
        web_username: existing.web_username || norm.web_username,
        roblox_username: existing.roblox_username || norm.roblox_username,
        robux_amount: existing.robux_amount || norm.robux_amount,
        amount: existing.amount || norm.amount,
        status: norm.status || existing.status,
        refunded_at: existing.refunded_at || norm.refunded_at,
        done_image: existing.done_image || norm.done_image,
        partner_note: existing.partner_note || norm.partner_note,
        created_at: existing.created_at || norm.created_at
      });
    }
  };

  let loadedFromKv = false;
  if (hasKv(env)) {
    const kvVal = await kvGetJsonSafe(env, "orders:list");
    if (Array.isArray(kvVal) && kvVal.length > 0) {
      kvVal.forEach((r, i) => addOrder(r, i));
      loadedFromKv = true;
    }
  }

  if (!loadedFromKv && canUseDb(env)) {
    try {
      await ensureOrdersTable(env);
      const res = await env.DB.prepare(
        `SELECT id, local_order_code, partner_order_code, order_type, username, web_username,
                gamepass_id, robux_amount, price_vnd, plus_mode, status, refunded_at,
                done_image, partner_note, created_at, updated_at
         FROM orders ORDER BY id DESC LIMIT ?1`
      ).bind(Math.min(200, maxItems)).all();
      const rows = res.results || [];
      rows.forEach((r, i) => addOrder(r, i));
      if (rows.length && hasKv(env)) {
        await kvPutJsonSafe(env, "orders:list", rows.slice(0, 500), CACHE_TTL_ORDERS);
      }
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  }

  getMemoryOrdersStore().forEach((r, i) => addOrder(r, i));
  return Array.from(byKey.values())
    .sort((a, b) => (new Date(b.created_at || 0).getTime() || 0) - (new Date(a.created_at || 0).getTime() || 0))
    .slice(0, maxItems);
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

  if (canUseDb(env)) {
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
      await kvPutJsonSafe(env, "cards:list", list.slice(0, 300));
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

  let cardsFromKv = false;
  if (hasKv(env)) {
    try {
      const kvList = await env.KV.get("cards:list", "json");
      if (Array.isArray(kvList) && kvList.length > 0) {
        for (const r of kvList) {
          if (r && r.card_code && !byCode.has(String(r.card_code))) {
            byCode.set(String(r.card_code), r);
          }
        }
        cardsFromKv = true;
      }
    } catch {}
  }

  if (!cardsFromKv && canUseDb(env)) {
    try {
      await ensureCardsTable(env);
      const res = await env.DB.prepare(
        `SELECT * FROM card_topups ORDER BY id DESC LIMIT ?1`
      ).bind(Math.min(200, maxItems)).all();
      const rows = res.results || [];
      for (const r of rows) {
        if (r && r.card_code) byCode.set(String(r.card_code), r);
      }
      if (rows.length && hasKv(env)) {
        await kvPutJsonSafe(env, "cards:list", rows.slice(0, 300));
      }
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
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
  await kvDeleteSafe(env, "cache:leaderboard");
  getMemoryCache().delete("cache:leaderboard");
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

  if (canUseDb(env)) {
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
      await kvPutJsonSafe(env, "cards:list", list);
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

  // Fallback: dùng danh sách user đã cache thay vì quét bảng D1 trực tiếp mỗi lần
  if (fullContent) {
    const cachedUsers = await listAllUsersForAdmin(env, 100);
    const lowerContent = fullContent.toLowerCase();
    for (const u of cachedUsers) {
      if (u.username && u.username.length >= 3 && lowerContent.includes(String(u.username).toLowerCase())) {
        return await findUserByIdentifier(env, u.username);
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

  if (canUseDb(env)) {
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
    if (canUseDb(env)) {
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
    if (canUseDb(env)) {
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
  if (canUseDb(env)) {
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

  if (canUseDb(env)) {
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
    if (canUseDb(env)) {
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
    if (canUseDb(env)) {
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

  if (canUseDb(env)) {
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

// Tối ưu D1: Cache leaderboard trong Memory + KV 5 phút (thay vì quét 3 bảng mỗi lượt load trang)
async function buildTopDepositorsFromD1(env, limit = 10) {
  const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 50);

  const memHit = memCacheGet("cache:leaderboard");
  if (Array.isArray(memHit) && memHit.length > 0) {
    return memHit.slice(0, safeLimit);
  }

  if (hasKv(env)) {
    const kvHit = await kvGetJsonSafe(env, "cache:leaderboard");
    if (Array.isArray(kvHit) && kvHit.length > 0) {
      memCacheSet("cache:leaderboard", kvHit, CACHE_TTL_LEADERBOARD);
      return kvHit.slice(0, safeLimit);
    }
  }

  const aggregated = new Map();

  if (canUseDb(env)) {
    try {
      await ensureAuthTables(env);
      await ensureUsersTotalDepositedColumn(env);
      const uRes = await env.DB.prepare(`
        SELECT username, COALESCE(total_deposited, 0) AS total_deposited
        FROM users
        WHERE COALESCE(total_deposited, 0) > 0
        ORDER BY total_deposited DESC
        LIMIT 50
      `).all();

      for (const r of (uRes.results || [])) {
        const u = String(r.username || "").replace(/^@+/, "").trim();
        const amt = Math.max(0, Math.round(Number(r.total_deposited || 0)));
        if (u && amt > 0) {
          aggregated.set(u.toLowerCase(), {
            username: u,
            total_deposited: amt,
            tx_count: 1
          });
        }
      }
    } catch {}
  }

  const result = Array.from(aggregated.values())
    .sort((a, b) => b.total_deposited - a.total_deposited)
    .slice(0, 50);

  memCacheSet("cache:leaderboard", result, CACHE_TTL_LEADERBOARD);
  if (hasKv(env)) {
    await kvPutJsonSafe(env, "cache:leaderboard", result, CACHE_TTL_LEADERBOARD);
  }

  return result.slice(0, safeLimit);
}

// Tối ưu D1: Cache danh sách user cho Admin 2 phút
async function listAllUsersForAdmin(env, limit = 200) {
  const safeLimit = Math.min(500, Math.max(1, Number(limit) || 200));

  const memHit = memCacheGet("cache:admin:users");
  if (Array.isArray(memHit) && memHit.length > 0) {
    return memHit.slice(0, safeLimit);
  }

  if (hasKv(env)) {
    const kvHit = await kvGetJsonSafe(env, "cache:admin:users");
    if (Array.isArray(kvHit) && kvHit.length > 0) {
      memCacheSet("cache:admin:users", kvHit, CACHE_TTL_ADMIN_USERS);
      return kvHit.slice(0, safeLimit);
    }
  }

  const map = new Map();

  if (canUseDb(env)) {
    try {
      await ensureAuthTables(env);
      await ensureUsersTotalDepositedColumn(env);
      const res = await env.DB.prepare(
        `SELECT id, username, email, balance, COALESCE(total_deposited, 0) AS total_deposited, created_at, updated_at
         FROM users ORDER BY id DESC LIMIT ?1`
      ).bind(Math.max(100, safeLimit)).all();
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

  if (!map.size && hasKv(env) && typeof env.KV.list === "function") {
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

  const out = Array.from(map.values());
  memCacheSet("cache:admin:users", out, CACHE_TTL_ADMIN_USERS);
  if (hasKv(env) && out.length > 0) {
    await kvPutJsonSafe(env, "cache:admin:users", out, CACHE_TTL_ADMIN_USERS);
  }
  return out.slice(0, safeLimit);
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
    if (password.length < 4) {
      return jsonRes({ status: false, message: "Mật khẩu phải có ít nhất 4 ký tự" }, 400, origin);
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

const DEFAULT_COMPLETED_ORDER_WEBHOOK_URL = "https://discord.com/api/webhooks/1579849444986454017/PQG0OzBXYa2NMHpZcSEQcY0h8gfcIFpkpFEknQlJ8H3f54kQQFoB0N99NszXkHCEsff2";

function getCompletedOrderWebhookUrl(env) {
  const fromEnv = String((env && (env.COMPLETED_ORDER_WEBHOOK_URL || env.DISCORD_COMPLETED_WEBHOOK_URL)) || "").trim();
  return fromEnv || DEFAULT_COMPLETED_ORDER_WEBHOOK_URL;
}

function isCompletedOrderStatusValue(statusStr) {
  const s = String(statusStr || "").toLowerCase().trim();
  if (!s) return false;
  return [
    "completed",
    "complete",
    "done",
    "success",
    "delivered",
    "completed_order",
    "hoan tat",
    "hoàn tất",
    "hoan thanh",
    "hoàn thành",
    "thanh cong",
    "thành công"
  ].some((k) => s === k || s.includes(k));
}

async function ensureNotifiedOrdersTable(env) {
  if (!canUseDb(env)) return;
  await runSchemaOnce("notified_completed_orders_table", async () => {
    try {
      await env.DB.prepare(`
        CREATE TABLE IF NOT EXISTS notified_completed_orders (
          order_code TEXT PRIMARY KEY,
          sent_at TEXT NOT NULL
        )
      `).run();
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  });
}

function getMemoryNotifiedOrdersSet() {
  if (!globalThis.__miyanoNotifiedOrders) {
    globalThis.__miyanoNotifiedOrders = new Set();
  }
  return globalThis.__miyanoNotifiedOrders;
}

// Tối ưu D1: Ưu tiên đọc Memory -> KV, chỉ fallback D1 khi cả 2 rỗng
async function getNotifiedOrderCodes(env, limit = 1000) {
  const safeLimit = Math.min(2000, Math.max(1, Number(limit) || 1000));
  const memSet = getMemoryNotifiedOrdersSet();
  if (memSet.size > 0) {
    return Array.from(memSet).slice(0, safeLimit);
  }

  if (hasKv(env)) {
    const kvArr = await kvGetJsonSafe(env, "orders:notified_completed");
    if (Array.isArray(kvArr) && kvArr.length > 0) {
      for (const c of kvArr) {
        const clean = String(c || "").replace(/^#+/, "").trim().toUpperCase();
        if (clean) memSet.add(clean);
      }
      return Array.from(memSet).slice(0, safeLimit);
    }
  }

  if (canUseDb(env)) {
    try {
      await ensureNotifiedOrdersTable(env);
      const res = await env.DB.prepare(
        "SELECT order_code FROM notified_completed_orders ORDER BY rowid DESC LIMIT ?1"
      ).bind(safeLimit).all();
      const loaded = [];
      for (const r of (res.results || [])) {
        const c = String(r?.order_code || "").replace(/^#+/, "").trim().toUpperCase();
        if (c) {
          memSet.add(c);
          loaded.push(c);
        }
      }
      if (loaded.length && hasKv(env)) {
        await kvPutJsonSafe(env, "orders:notified_completed", loaded.slice(-1500));
      }
    } catch {}
  }

  return Array.from(memSet).slice(0, safeLimit);
}

async function markNotifiedOrderCodes(env, codes = [], sentAt = "") {
  const cleanCodes = Array.from(
    new Set(
      (codes || [])
        .map((c) => String(c || "").replace(/^#+/, "").trim().toUpperCase())
        .filter(Boolean)
    )
  );
  if (!cleanCodes.length) return [];

  const ts = String(sentAt || new Date().toISOString());

  if (canUseDb(env)) {
    try {
      await ensureNotifiedOrdersTable(env);
      const stmts = cleanCodes.map((c) =>
        env.DB.prepare("INSERT OR IGNORE INTO notified_completed_orders (order_code, sent_at) VALUES (?1, ?2)").bind(c, ts)
      );
      await env.DB.batch(stmts);
    } catch {}
  }

  const memSet = getMemoryNotifiedOrdersSet();
  for (const c of cleanCodes) memSet.add(c);

  if (hasKv(env)) {
    try {
      const existing = (await env.KV.get("orders:notified_completed", "json")) || [];
      const setObj = new Set(Array.isArray(existing) ? existing.map((x) => String(x).toUpperCase()) : []);
      for (const c of cleanCodes) setObj.add(c);
      await kvPutJsonSafe(env, "orders:notified_completed", Array.from(setObj).slice(-1500));
    } catch {}
  }

  return cleanCodes;
}

async function findOrderContextForDiscord(env, orderCode, fallbackObj = {}) {
  if (fallbackObj && fallbackObj.web_username && fallbackObj.robux_amount) {
    return fallbackObj;
  }
  const cleanCode = String(orderCode || "").replace(/^#+/, "").trim();
  let row = null;
  if (canUseDb(env) && cleanCode) {
    try {
      await ensureOrdersTable(env);
      row = await env.DB.prepare(
        `SELECT local_order_code, partner_order_code, order_type, username, web_username,
                robux_amount, price_vnd, plus_mode, status, done_image, partner_note
         FROM orders
         WHERE partner_order_code = ?1 OR local_order_code = ?1
         LIMIT 1`
      ).bind(cleanCode).first();
    } catch {}
  }
  return Object.assign({}, row || {}, fallbackObj || {});
}

async function dispatchCompletedOrderDiscordWebhook(env, orderCode, fallbackObj = {}) {
  const webhookUrl = getCompletedOrderWebhookUrl(env);
  if (!webhookUrl) return { sent: false, reason: "missing_webhook_url" };

  const ord = await findOrderContextForDiscord(env, orderCode, fallbackObj);
  const candidateCodes = Array.from(
    new Set(
      [
        orderCode,
        ord.partner_order_code,
        ord.order_code,
        ord.local_order_code
      ]
        .filter(Boolean)
        .map((c) => String(c).replace(/^#+/, "").trim().toUpperCase())
    )
  );
  if (!candidateCodes.length) return { sent: false, reason: "missing_order_code" };

  const existingNotified = new Set(await getNotifiedOrderCodes(env, 1500));
  if (candidateCodes.some((c) => existingNotified.has(c))) {
    return { sent: false, duplicate: true, codes: candidateCodes };
  }

  const primaryCode = String(ord.partner_order_code || ord.order_code || ord.local_order_code || orderCode || "—")
    .replace(/^#+/, "")
    .trim();
  const webUser = String(ord.web_username || ord.account_username || ord.customer_username || "Khách")
    .replace(/^@+/, "")
    .trim() || "Khách";
  const rbxUser = String(ord.username || ord.roblox_username || "—")
    .replace(/^@+/, "")
    .trim() || "—";
  const is120h = String(ord.order_type || ord.package_type || "").toLowerCase().includes("120");
  const pkgLabel = is120h
    ? "Robux 120h (Gamepass)"
    : (ord.plus_mode === "manual" ? "Robux 1s (Thủ công)" : "Robux 1s (Auto)");
  const robux = Math.max(0, Math.round(Number(ord.robux_amount || ord.robux || 0)));
  const netRobux = is120h ? Math.max(0, Math.floor(robux * 0.7)) : robux;
  const rawPrice = Number(ord.price_vnd ?? ord.amount ?? 0);
  const priceVnd = rawPrice > 0
    ? Math.round(rawPrice)
    : calcServerOrderPriceVnd(is120h ? "robux-120h" : "robux-plus", robux);
  const noteText = String(ord.partner_note || extractPartnerNoteText(ord) || "").trim();
  const proofImgUrl = extractDoneImageUrl(ord);

  const fields = [
    { name: "🧾 Mã đơn", value: `\`#${primaryCode}\``, inline: true },
    { name: "👤 Tài khoản web", value: `\`@${webUser}\``, inline: true },
    { name: "🎮 Roblox", value: `\`@${rbxUser}\``, inline: true },
    { name: "📦 Gói mua", value: `**${pkgLabel}**`, inline: true },
    { name: "💎 Robux sẽ nhận", value: `**${netRobux.toLocaleString("vi-VN")} R$**`, inline: true },
    { name: "💰 Số tiền đã thanh toán", value: `**${priceVnd.toLocaleString("vi-VN")}đ**`, inline: true },
    { name: "✅ Trạng thái", value: "**Hoàn tất**", inline: true }
  ];

  if (noteText) {
    fields.push({ name: "💬 Ghi chú", value: noteText.slice(0, 1000), inline: false });
  }

  const embed = {
    title: "✅ ĐƠN HÀNG ĐÃ HOÀN TẤT — SHOP MIYANO",
    color: 0x22c55e,
    fields,
    timestamp: new Date().toISOString()
  };

  if (proofImgUrl && /^https?:\/\//i.test(proofImgUrl)) {
    embed.image = { url: proofImgUrl };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "Miyano Order Bot",
        embeds: [embed]
      }),
      signal: controller.signal
    });
    if (!res.ok) {
      return { sent: false, reason: `discord_http_${res.status}` };
    }
    await markNotifiedOrderCodes(env, candidateCodes, new Date().toISOString());
    return { sent: true, codes: candidateCodes };
  } catch (err) {
    return { sent: false, reason: err && err.message ? err.message : "webhook_error" };
  } finally {
    clearTimeout(timer);
  }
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

    const clientQuotedPrice = Number(body.estimated_price_vnd ?? body.price_vnd);
    const computedPrice = Number.isFinite(clientQuotedPrice) && clientQuotedPrice > 0
      ? Math.round(clientQuotedPrice)
      : calcServerOrderPriceVnd("robux-120h", robuxAmount);

    const localCode = `LOC120_${Date.now().toString(36).toUpperCase()}`;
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

    const r = await callShouldcare(env, "/orders/robux-120h", {
      method: "POST",
      body: payload,
      idempotencyKey
    });

    const outcome = evaluateAgencyOrderOutcome(r);
    const apiData = r.data?.data || {};
    const partnerCode = apiData.order_code || null;
    const initNote120 = extractPartnerNoteText(r.data) || extractPartnerNoteText(apiData) || null;

    await saveOrderToD1(env, {
      web_username: webUsername,
      partner_order_code: partnerCode,
      order_type: "robux-120h",
      username: payload.username || apiData.username || null,
      user_id: apiData.user_id || null,
      gamepass_id: gamepassId,
      place_id: payload.place_id || apiData.place_id || null,
      robux_amount: robuxAmount,
      price_vnd: computedPrice,
      supplier: apiData.supplier || payload.supplier || null,
      supplier_label: apiData.supplier_label || null,
      plus_mode: null,
      status: outcome.ui_status,
      done_image: extractDoneImageUrl(r.data) || apiData.done_image || null,
      partner_note: initNote120,
      idempotency_key: idempotencyKey,
      raw_response: JSON.stringify(r.data),
      created_at: now,
      updated_at: now
    });

    let refundInfo = null;
    let finalBalance = balanceAfterDeduct;
    if (outcome.should_refund && webUsername) {
      refundInfo = await refundOrderByCode(env, partnerCode || localCode, webUsername, computedPrice);
      if (typeof refundInfo.balance === "number") {
        finalBalance = refundInfo.balance;
      }
    }

    const finalBalText = typeof finalBalance === "number"
      ? `${finalBalance.toLocaleString("vi-VN")} VNĐ`
      : undefined;

    return jsonRes({
      ...(r.data && typeof r.data === "object" ? r.data : {}),
      status: outcome.ui_status === "rejected" ? false : true,
      order_status: outcome.ui_status,
      ui_color: outcome.ui_color,
      accepted: outcome.decision === "accepted",
      refunded: Boolean(refundInfo?.refunded),
      refund_amount: refundInfo?.refunded ? refundInfo.refunded_vnd : 0,
      order_code: partnerCode || "",
      partner_order_code: partnerCode || "",
      price_vnd: computedPrice,
      deducted_vnd: computedPrice,
      ...(initNote120 ? { partner_note: initNote120 } : {}),
      ...(typeof finalBalance === "number"
        ? {
            balance: finalBalance,
            balance_text: finalBalText,
            wallet: {
              username: webUsername,
              deducted_vnd: computedPrice,
              refunded_vnd: refundInfo?.refunded ? refundInfo.refunded_vnd : 0,
              balance: finalBalance,
              balance_text: finalBalText
            }
          }
        : {})
    }, outcome.ui_status === "rejected" ? 400 : 200, origin);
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

    const clientQuotedPrice = Number(body.estimated_price_vnd ?? body.price_vnd);
    const computedPrice = Number.isFinite(clientQuotedPrice) && clientQuotedPrice > 0
      ? Math.round(clientQuotedPrice)
      : calcServerOrderPriceVnd("robux-plus", robuxAmount);

    const localCode = `LOCPLS_${Date.now().toString(36).toUpperCase()}`;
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
      robux_amount: robuxAmount,
      mode: "auto"
    };
    if (body.rate_id) payload.rate_id = String(body.rate_id);
    if (body.webhook_url) payload.webhook_url = String(body.webhook_url);
    if (body.note) payload.note = String(body.note);

    const idempotencyKey =
      request.headers.get("Idempotency-Key") ||
      request.headers.get("X-Idempotency-Key") ||
      body.idempotency_key ||
      crypto.randomUUID();

    const r = await callShouldcare(env, "/orders/robux-plus", {
      method: "POST",
      body: payload,
      idempotencyKey
    });

    const outcome = evaluateAgencyOrderOutcome(r);
    const apiData = r.data?.data || {};
    const partnerCode = apiData.order_code || null;
    const initNotePlus = extractPartnerNoteText(r.data) || extractPartnerNoteText(apiData) || null;

    await saveOrderToD1(env, {
      web_username: webUsername,
      partner_order_code: partnerCode,
      order_type: "robux-plus",
      username,
      user_id: apiData.user_id || null,
      gamepass_id: null,
      place_id: null,
      robux_amount: robuxAmount,
      price_vnd: computedPrice,
      supplier: apiData.supplier || null,
      supplier_label: apiData.supplier_label || null,
      plus_mode: "auto",
      status: outcome.ui_status,
      done_image: extractDoneImageUrl(r.data) || apiData.done_image || null,
      partner_note: initNotePlus,
      idempotency_key: idempotencyKey,
      raw_response: JSON.stringify(r.data),
      created_at: now,
      updated_at: now
    });

    let refundInfo = null;
    let finalBalance = balanceAfterDeduct;
    if (outcome.should_refund && webUsername) {
      refundInfo = await refundOrderByCode(env, partnerCode || localCode, webUsername, computedPrice);
      if (typeof refundInfo.balance === "number") {
        finalBalance = refundInfo.balance;
      }
    }

    const finalBalText = typeof finalBalance === "number"
      ? `${finalBalance.toLocaleString("vi-VN")} VNĐ`
      : undefined;

    return jsonRes({
      ...(r.data && typeof r.data === "object" ? r.data : {}),
      status: outcome.ui_status === "rejected" ? false : true,
      order_status: outcome.ui_status,
      ui_color: outcome.ui_color,
      accepted: outcome.decision === "accepted",
      refunded: Boolean(refundInfo?.refunded),
      refund_amount: refundInfo?.refunded ? refundInfo.refunded_vnd : 0,
      order_code: partnerCode || "",
      partner_order_code: partnerCode || "",
      price_vnd: computedPrice,
      deducted_vnd: computedPrice,
      ...(initNotePlus ? { partner_note: initNotePlus } : {}),
      ...(typeof finalBalance === "number"
        ? {
            balance: finalBalance,
            balance_text: finalBalText,
            wallet: {
              username: webUsername,
              deducted_vnd: computedPrice,
              refunded_vnd: refundInfo?.refunded ? refundInfo.refunded_vnd : 0,
              balance: finalBalance,
              balance_text: finalBalText
            }
          }
        : {})
    }, outcome.ui_status === "rejected" ? 400 : 200, origin);
  }

  if (url.pathname === "/api/orders/status" && request.method === "GET") {
    const orderCode = (url.searchParams.get("order_code") || "").trim();
    if (!orderCode) {
      return jsonRes({ status: false, message: "Thiếu order_code" }, 400, origin);
    }
    if (/^TAPHOACLOUD/i.test(orderCode)) {
      const rVsp = await callTaphoacloud(env, "/orders/status", {
        method: "GET",
        query: { trans_id: orderCode }
      });
      const vspCodes = extractTaphoacloudCodesArray(rVsp.data);
      const vspDelivery = vspCodes.length
        ? vspCodes.join("\n")
        : (() => {
            const dt = extractTaphoacloudDeliveryContent(rVsp.data);
            return dt && !isTaphoacloudErrorText(dt) ? dt : "";
          })();
      if (rVsp.ok && vspDelivery) {
        await updateOrderStatusInD1(env, orderCode, null, { partner_note: vspDelivery });
      }
      return jsonRes({
        ...(rVsp.data && typeof rVsp.data === "object" ? rVsp.data : {}),
        ...(vspDelivery ? { delivery_content: vspDelivery, partner_note: vspDelivery } : {}),
        ...(vspCodes.length ? { vsphone_codes: vspCodes } : {})
      }, rVsp.status, origin);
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
        if (isCompletedOrderStatusValue(stData.status)) {
          await dispatchCompletedOrderDiscordWebhook(env, orderCode, {
            status: stData.status,
            done_image: imgUrl || null,
            partner_note: noteText || null,
            data: stData
          });
        }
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
        if (isCompletedOrderStatusValue(stData.status)) {
          await dispatchCompletedOrderDiscordWebhook(env, orderCode, {
            status: stData.status,
            done_image: imgUrl || null,
            partner_note: noteText || null,
            data: stData
          });
        }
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

  if (url.pathname === "/api/orders/notified-codes" && request.method === "GET") {
    const limit = Number(url.searchParams.get("limit") || 1000);
    const codes = await getNotifiedOrderCodes(env, limit);
    return jsonRes({
      status: true,
      success: true,
      total: codes.length,
      codes,
      data: { codes, total: codes.length }
    }, 200, origin);
  }

  if (url.pathname === "/api/orders/notified-code" && request.method === "POST") {
    const body = (await readJsonBody(request)) || {};
    const listFromBody = Array.isArray(body.codes) ? body.codes : [];
    const singleCandidates = [body.code, body.order_code, body.primary_code].filter(Boolean);
    const saved = await markNotifiedOrderCodes(env, [...listFromBody, ...singleCandidates], body.sent_at);
    return jsonRes({
      status: true,
      success: true,
      saved_count: saved.length,
      codes: saved,
      data: { saved_count: saved.length, codes: saved }
    }, 200, origin);
  }

  if (url.pathname === "/api/orders/history" && request.method === "GET") {
    // Không chạy DELETE dọn rác trên luồng GET của user nữa (scheduled cron sẽ lo)
    const authUser = await getAuthenticatedUserForRequest(request, env);
    const webAcctParam = (url.searchParams.get("web_username") || url.searchParams.get("account_username") || "").replace(/^@+/, "").trim();
    const effectiveWebAcct = String(authUser?.username || webAcctParam || "").trim().toLowerCase();
    const robloxUsername = (url.searchParams.get("username") || "").replace(/^@+/, "").trim().toLowerCase();
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 20), 1), 100);

    // Ưu tiên lấy từ KV cache để tiết kiệm D1 read
    let rows = [];
    if (hasKv(env)) {
      const kvAll = await kvGetJsonSafe(env, "orders:list");
      if (Array.isArray(kvAll) && kvAll.length > 0) {
        if (effectiveWebAcct) {
          rows = kvAll.filter((r) => String(r?.web_username || "").toLowerCase() === effectiveWebAcct).slice(0, limit);
        } else if (robloxUsername) {
          rows = kvAll.filter((r) => String(r?.username || "").toLowerCase() === robloxUsername).slice(0, limit);
        } else {
          rows = kvAll.slice(0, limit);
        }
      }
    }

    if (!rows.length && canUseDb(env)) {
      await ensureOrdersTable(env);
      if (effectiveWebAcct) {
        const res = await env.DB.prepare(
          "SELECT local_order_code, partner_order_code, order_type, username, web_username, gamepass_id, robux_amount, price_vnd, plus_mode, status, done_image, partner_note, created_at, updated_at FROM orders WHERE lower(COALESCE(web_username, '')) = ?1 ORDER BY id DESC LIMIT ?2"
        ).bind(effectiveWebAcct, limit).all();
        rows = res.results || [];
      } else if (robloxUsername) {
        const res = await env.DB.prepare(
          "SELECT local_order_code, partner_order_code, order_type, username, web_username, gamepass_id, robux_amount, price_vnd, plus_mode, status, done_image, partner_note, created_at, updated_at FROM orders WHERE lower(username) = ?1 ORDER BY id DESC LIMIT ?2"
        ).bind(robloxUsername, limit).all();
        rows = res.results || [];
      } else {
        const res = await env.DB.prepare(
          "SELECT local_order_code, partner_order_code, order_type, username, web_username, gamepass_id, robux_amount, price_vnd, plus_mode, status, done_image, partner_note, created_at, updated_at FROM orders ORDER BY id DESC LIMIT ?1"
        ).bind(limit).all();
        rows = res.results || [];
      }
    }

    const activeRows = (rows || []).filter((r) => !isOrderOlderThanOneWeek(r));
    const autoSync = url.searchParams.get("sync") !== "0";
    const syncedRows = autoSync ? await syncPendingOrdersFromShouldcare(env, activeRows, 5) : activeRows;
    return jsonRes({ status: true, total: syncedRows.length, orders: syncedRows }, 200, origin);
  }

  return null;
}

const DEFAULT_TAPHOACLOUD_BASE_URL = "https://taphoacloud.vn/api/v1";

function getTaphoacloudConfig(env) {
  const baseUrl = String((env && (env.TAPHOACLOUD_BASE_URL || env.TAPHOACLOUD_API_BASE)) || DEFAULT_TAPHOACLOUD_BASE_URL)
    .trim()
    .replace(/\/+$/, "");
  const apiKey = String((env && (env.TAPHOACLOUD_API_KEY || env.TAPHOACLOUD_KEY)) || "").trim();
  const apiSecret = String((env && (env.TAPHOACLOUD_API_SECRET || env.TAPHOACLOUD_SECRET)) || "").trim();
  return { baseUrl, apiKey, apiSecret };
}

async function callTaphoacloud(env, path, { method = "GET", body = null, query = null } = {}) {
  const cfg = getTaphoacloudConfig(env);
  if (!cfg.apiKey || !cfg.apiSecret) {
    return {
      ok: false,
      status: 500,
      data: {
        status: false,
        success: false,
        message: "Thiếu cấu hình TAPHOACLOUD_API_KEY hoặc TAPHOACLOUD_API_SECRET trên Worker"
      }
    };
  }

  let fullUrl = `${cfg.baseUrl}${path.startsWith("/") ? path : "/" + path}`;
  if (query && typeof query === "object") {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && String(v).trim() !== "") {
        sp.set(k, String(v));
      }
    }
    const qs = sp.toString();
    if (qs) fullUrl += (fullUrl.includes("?") ? "&" : "?") + qs;
  }

  const headers = {
    "Accept": "application/json",
    "X-API-Key": cfg.apiKey,
    "X-API-Secret": cfg.apiSecret
  };
  if (body !== null) {
    headers["Content-Type"] = "application/json";
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(fullUrl, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
    const text = await res.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { success: res.ok, status: res.ok, message: text || "Phản hồi không phải JSON", raw: text };
    }
    return { ok: res.ok, status: res.status, data: parsed };
  } catch (err) {
    const isTimeout = err && err.name === "AbortError";
    return {
      ok: false,
      status: isTimeout ? 504 : 502,
      timeout: isTimeout,
      data: {
        status: false,
        success: false,
        timeout: isTimeout,
        message: isTimeout
          ? "TaphoaCloud phản hồi chậm (timeout)"
          : `Không kết nối được tới TaphoaCloud (${err && err.message ? err.message : "network error"})`
      }
    };
  } finally {
    clearTimeout(timer);
  }
}

function evaluateTaphoacloudOrderOutcome(r) {
  const top = r && r.data && typeof r.data === "object" ? r.data : {};
  const inner = top.data && typeof top.data === "object" ? top.data : {};
  const errCode = String(inner.error_code || top.error_code || "").toUpperCase().trim();
  const rawStatus = String(inner.status || top.status || "").toLowerCase().trim();

  const explicitlyRejected =
    top.success === false ||
    inner.success === false ||
    top.status === false ||
    inner.status === false ||
    ["INVALID_API_KEY", "INVALID_API_SECRET", "DISABLED_API_KEY", "IP_NOT_ALLOWED", "PERMISSION_DENIED", "INSUFFICIENT_BALANCE", "PRODUCT_NOT_FOUND", "OUT_OF_STOCK"].includes(errCode) ||
    ["rejected", "reject", "declined", "cancelled", "canceled", "failed", "fail", "error", "refunded"].includes(rawStatus);

  const explicitlyAccepted =
    !explicitlyRejected &&
    r &&
    r.ok &&
    (top.success === true ||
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

function extractTaphoacloudTransId(payload) {
  if (!payload || typeof payload !== "object") return null;
  const d = payload.data && typeof payload.data === "object" ? payload.data : {};
  const firstItem = Array.isArray(d.items) && d.items[0] && typeof d.items[0] === "object"
    ? d.items[0]
    : (Array.isArray(d.orders) && d.orders[0] && typeof d.orders[0] === "object" ? d.orders[0] : {});
  const cand =
    d.trans_id ||
    d.transaction_id ||
    d.order_code ||
    d.code ||
    firstItem.trans_id ||
    firstItem.transaction_id ||
    firstItem.order_code ||
    payload.trans_id ||
    payload.order_code ||
    null;
  return cand ? String(cand).trim() : null;
}

function isTaphoacloudErrorText(text) {
  const s = String(text || "").toLowerCase().trim();
  if (!s) return false;
  return [
    "không tìm thấy đơn hàng",
    "khong tim thay don hang",
    "không thuộc về tài khoản đại lý",
    "khong thuoc ve tai khoan dai ly",
    "invalid api key",
    "insufficient balance",
    "out of stock",
    "hết hàng"
  ].some((k) => s.includes(k));
}

function extractTaphoacloudCodesArray(payload) {
  if (!payload || typeof payload !== "object") return [];
  const d = payload.data && typeof payload.data === "object" ? payload.data : {};
  const o = d.order && typeof d.order === "object" ? d.order : (payload.order && typeof payload.order === "object" ? payload.order : {});
  const buckets = [
    d.codes, d.keys, d.accounts, d.serials, d.vouchers, d.mscode, d.ms_codes, d.list_code, d.items, d.orders, d.delivery_content, d.delivery,
    o.codes, o.keys, o.accounts, o.serials, o.items, o.delivery_content, o.delivery,
    payload.codes, payload.keys, payload.accounts, payload.delivery_content, payload.delivery
  ];
  const out = [];
  const pushVal = (v) => {
    if (v === null || v === undefined) return;
    if (Array.isArray(v)) {
      for (const sub of v) pushVal(sub);
      return;
    }
    if (typeof v === "object") {
      if (Array.isArray(v.codes) || Array.isArray(v.keys) || Array.isArray(v.accounts) || Array.isArray(v.items)) {
        pushVal(v.codes || v.keys || v.accounts || v.items);
      }
      const picked = v.code || v.key || v.ms_code || v.mscode || v.account || v.serial || v.value || v.content || v.delivery_content || v.delivery;
      if (picked !== undefined && picked !== null && String(picked).trim()) {
        pushVal(picked);
      }
      return;
    }
    const parts = String(v).split(/[\r\n,;]+/).map((s) => s.trim()).filter(Boolean);
    for (const p of parts) {
      if (!isTaphoacloudErrorText(p)) {
        out.push(p);
      }
    }
  };
  for (const b of buckets) {
    if (b !== undefined && b !== null) pushVal(b);
  }
  return [...new Set(out)];
}

function extractTaphoacloudDeliveryContent(payload) {
  if (!payload || typeof payload !== "object") return null;
  const arrCodes = extractTaphoacloudCodesArray(payload);
  if (arrCodes.length) {
    return arrCodes.join("\n");
  }
  const d = payload.data && typeof payload.data === "object" ? payload.data : {};
  const candidates = [
    d.delivery_content,
    d.delivery,
    d.codes,
    d.keys,
    d.accounts,
    d.note,
    d.message,
    payload.delivery_content,
    payload.delivery
  ];
  for (const c of candidates) {
    if (Array.isArray(c) && c.length) {
      return c.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n");
    }
    if (typeof c === "string" && c.trim()) {
      return c.trim();
    }
  }
  return null;
}

async function handleVsphoneRoutes(request, env, url, origin) {
  const p = url.pathname;
  const method = request.method.toUpperCase();

  if (p === "/api/vsphone/categories" && method === "GET") {
    const r = await callTaphoacloud(env, "/categories/list", {
      method: "GET",
      query: {
        parent_id: url.searchParams.get("parent_id") || "",
        include_children: url.searchParams.get("include_children") || "",
        include_products: url.searchParams.get("include_products") || ""
      }
    });
    return jsonRes(r.data, r.status, origin);
  }

  if (p === "/api/vsphone/products" && method === "GET") {
    const r = await callTaphoacloud(env, "/products/list", {
      method: "GET",
      query: {
        page: url.searchParams.get("page") || "1",
        limit: url.searchParams.get("limit") || "20",
        category_id: url.searchParams.get("category_id") || "",
        search: url.searchParams.get("search") || "",
        sort: url.searchParams.get("sort") || ""
      }
    });
    return jsonRes(r.data, r.status, origin);
  }

  if (p === "/api/vsphone/orders" && method === "GET") {
    const r = await callTaphoacloud(env, "/orders/list", {
      method: "GET",
      query: {
        page: url.searchParams.get("page") || "1",
        limit: url.searchParams.get("limit") || "20",
        status: url.searchParams.get("status") || ""
      }
    });
    return jsonRes(r.data, r.status, origin);
  }

  if (p === "/api/vsphone/status" && method === "GET") {
    const transId = String(
      url.searchParams.get("trans_id") ||
      url.searchParams.get("order_code") ||
      ""
    ).trim();
    if (!transId) {
      return jsonRes({ status: false, success: false, message: "Thiếu trans_id" }, 400, origin);
    }
    const r = await callTaphoacloud(env, "/orders/status", {
      method: "GET",
      query: { trans_id: transId }
    });
    const stData = r.data && typeof r.data === "object" ? (r.data.data || r.data) : {};
    const rawNextStatus = String(stData.status || r.data?.status || "").trim();
    const vsphoneCodesArr = extractTaphoacloudCodesArray(r.data);
    const deliveryText = vsphoneCodesArr.length
      ? vsphoneCodesArr.join("\n")
      : (() => {
          const dt = extractTaphoacloudDeliveryContent(r.data);
          return dt && !isTaphoacloudErrorText(dt) ? dt : "";
        })();
    const effectiveNextStatus = deliveryText && (!rawNextStatus || rawNextStatus.toLowerCase() === "true" || rawNextStatus.toLowerCase() === "pending" || rawNextStatus.toLowerCase() === "processing")
      ? "completed"
      : (rawNextStatus && rawNextStatus.toLowerCase() !== "true" ? rawNextStatus : "");
    let refundRes = null;
    if (r.ok && (effectiveNextStatus || deliveryText)) {
      await updateOrderStatusInD1(env, transId, effectiveNextStatus || null, {
        ...(deliveryText ? { partner_note: deliveryText } : {})
      });
      if (effectiveNextStatus && isCancelledLikeStatus(effectiveNextStatus)) {
        refundRes = await refundOrderByCode(env, transId);
      }
    }
    return jsonRes({
      ...(r.data && typeof r.data === "object" ? r.data : {}),
      ...(effectiveNextStatus ? { status: effectiveNextStatus } : {}),
      ...(deliveryText ? { delivery_content: deliveryText } : {}),
      ...(vsphoneCodesArr.length ? { vsphone_codes: vsphoneCodesArr } : {}),
      ...(refundRes?.refunded
        ? {
            refunded: true,
            refunded_vnd: refundRes.refunded_vnd,
            balance: refundRes.balance,
            balance_text: refundRes.balance_text
          }
        : {})
    }, r.status, origin);
  }

  if ((p === "/api/orders/vsphone" || p === "/api/vsphone/buy") && method === "POST") {
    const body = await readJsonBody(request);
    if (!body) {
      return jsonRes({ status: false, success: false, message: "Body JSON không hợp lệ" }, 400, origin);
    }

    const qtyRaw = Number(body.quantity ?? 1);
    const quantity = Number.isInteger(qtyRaw) && qtyRaw >= 1 && qtyRaw <= 50 ? qtyRaw : 1;
    if (!Number.isInteger(qtyRaw) || qtyRaw < 1 || qtyRaw > 50) {
      return jsonRes({ status: false, success: false, message: "Số lượng mã phải từ 1 đến 50" }, 400, origin);
    }

    const planIdRaw = body.plan_id ?? body.package_id ?? body.product_plan_id ?? null;
    const planId = planIdRaw !== null && String(planIdRaw).trim() !== "" ? Number(planIdRaw) : null;
    if (planId !== null && (!Number.isInteger(planId) || planId <= 0)) {
      return jsonRes({ status: false, success: false, message: "plan_id không hợp lệ" }, 400, origin);
    }

    const authUser = await getAuthenticatedUserForRequest(request, env);
    const webUsername = String(
      authUser?.username || body.web_username || body.account_username || body.customer_username || ""
    ).replace(/^@+/, "").trim() || null;

    const planLabel = String(body.plan_label || body.package_name || "MS Code VSPhone").trim();
    const unitPriceRaw = Number(body.unit_price ?? body.price_vnd ?? 0);
    const totalPriceRaw = Number(body.total_price_vnd ?? body.estimated_price_vnd ?? 0);
    const computedPrice = Number.isFinite(totalPriceRaw) && totalPriceRaw > 0
      ? Math.round(totalPriceRaw)
      : (Number.isFinite(unitPriceRaw) && unitPriceRaw > 0 ? Math.round(unitPriceRaw * quantity) : 0);

    if (webUsername && computedPrice <= 0) {
      return jsonRes({ status: false, success: false, message: "Giá đơn hàng VSPhone không hợp lệ" }, 400, origin);
    }

    const localCode = `LOCVSP_${Date.now().toString(36).toUpperCase()}`;
    const now = new Date().toISOString();

    let balanceAfterDeduct = null;
    if (webUsername) {
      const dedCheck = await deductUserBalanceForOrder(env, webUsername, computedPrice, localCode);
      if (!dedCheck.ok) {
        return jsonRes({ status: false, success: false, message: dedCheck.message }, 400, origin);
      }
      balanceAfterDeduct = dedCheck.balance;
    }

    if (planId === null) {
      let refundInfo = null;
      let finalBalance = balanceAfterDeduct;
      if (webUsername) {
        refundInfo = await refundOrderByCode(env, localCode, webUsername, computedPrice);
        if (typeof refundInfo.balance === "number") {
          finalBalance = refundInfo.balance;
        }
      }
      const finalBalText = typeof finalBalance === "number"
        ? `${finalBalance.toLocaleString("vi-VN")} VNĐ`
        : undefined;
      return jsonRes({
        status: false,
        success: false,
        order_status: "rejected",
        ui_color: "red",
        accepted: false,
        refunded: Boolean(refundInfo?.refunded),
        refund_amount: refundInfo?.refunded ? refundInfo.refunded_vnd : 0,
        price_vnd: computedPrice,
        deducted_vnd: computedPrice,
        message: "Chưa cấu hình plan_id gói VSPhone trên TaphoaCloud. Đã tự động hoàn tiền lại ví.",
        ...(typeof finalBalance === "number"
          ? {
              balance: finalBalance,
              balance_text: finalBalText,
              wallet: {
                username: webUsername,
                deducted_vnd: computedPrice,
                refunded_vnd: refundInfo?.refunded ? refundInfo.refunded_vnd : 0,
                balance: finalBalance,
                balance_text: finalBalText
              }
            }
          : {})
      }, 400, origin);
    }

    const extraFields = body.fields && typeof body.fields === "object" ? body.fields : {};
    const taphoacloudPayload = {
      items: [
        {
          plan_id: planId,
          quantity,
          ...(Object.keys(extraFields).length ? { fields: extraFields } : {})
        }
      ],
      coupon_code: String(body.coupon_code || "").trim()
    };

    const r = await callTaphoacloud(env, "/orders/create", {
      method: "POST",
      body: taphoacloudPayload
    });

    const outcome = evaluateTaphoacloudOrderOutcome(r);
    const transId = extractTaphoacloudTransId(r.data);
    const createdVsphoneCodes = extractTaphoacloudCodesArray(r.data);
    const rawDeliveryText = extractTaphoacloudDeliveryContent(r.data);
    const cleanDeliveryText = createdVsphoneCodes.length
      ? createdVsphoneCodes.join("\n")
      : (rawDeliveryText && !isTaphoacloudErrorText(rawDeliveryText) ? rawDeliveryText : "");
    const resolvedUiStatus = outcome.ui_status === "rejected"
      ? "rejected"
      : (createdVsphoneCodes.length || cleanDeliveryText ? "completed" : outcome.ui_status);
    const deliveryNote = cleanDeliveryText || planLabel;

    await saveOrderToD1(env, {
      web_username: webUsername,
      partner_order_code: transId,
      order_type: "vsphone_mscode",
      username: webUsername,
      user_id: null,
      gamepass_id: null,
      place_id: null,
      robux_amount: quantity,
      price_vnd: computedPrice,
      supplier: "taphoacloud",
      supplier_label: `TaphoaCloud (${planLabel})`,
      plus_mode: null,
      status: resolvedUiStatus,
      done_image: null,
      partner_note: deliveryNote,
      idempotency_key: body.idempotency_key || null,
      raw_response: JSON.stringify(r.data),
      created_at: now,
      updated_at: now
    });

    let refundInfo = null;
    let finalBalance = balanceAfterDeduct;
    if (outcome.should_refund && webUsername) {
      refundInfo = await refundOrderByCode(env, transId || localCode, webUsername, computedPrice);
      if (typeof refundInfo.balance === "number") {
        finalBalance = refundInfo.balance;
      }
    }

    const finalBalText = typeof finalBalance === "number"
      ? `${finalBalance.toLocaleString("vi-VN")} VNĐ`
      : undefined;

    const rawMsg = String(r.data?.message || r.data?.data?.message || "").trim();
    const finalMsg = outcome.ui_status === "rejected"
      ? `${rawMsg || "Mua MS Code VSPhone không thành công"} — Đã hoàn ${computedPrice.toLocaleString("vi-VN")} VNĐ về ví.`
      : (rawMsg || `Đặt mua ${quantity} mã ${planLabel} thành công.`);

    const resolvedDeliveryText = cleanDeliveryText || (createdVsphoneCodes.length ? createdVsphoneCodes.join("\n") : "");
    return jsonRes({
      ...(r.data && typeof r.data === "object" ? r.data : {}),
      status: outcome.ui_status === "rejected" ? false : true,
      success: outcome.ui_status === "rejected" ? false : true,
      message: finalMsg,
      order_status: resolvedUiStatus,
      ui_color: resolvedUiStatus === "completed" ? "green" : outcome.ui_color,
      accepted: outcome.decision === "accepted",
      refunded: Boolean(refundInfo?.refunded),
      refund_amount: refundInfo?.refunded ? refundInfo.refunded_vnd : 0,
      trans_id: transId || "",
      order_code: transId || "",
      partner_order_code: transId || "",
      price_vnd: computedPrice,
      ...(resolvedDeliveryText ? { delivery_content: resolvedDeliveryText, partner_note: resolvedDeliveryText } : {}),
      ...(createdVsphoneCodes.length ? { vsphone_codes: createdVsphoneCodes, codes: createdVsphoneCodes } : {}),
      deducted_vnd: computedPrice,
      ...(typeof finalBalance === "number"
        ? {
            balance: finalBalance,
            balance_text: finalBalText,
            wallet: {
              username: webUsername,
              deducted_vnd: computedPrice,
              refunded_vnd: refundInfo?.refunded ? refundInfo.refunded_vnd : 0,
              balance: finalBalance,
              balance_text: finalBalText
            }
          }
        : {})
    }, outcome.ui_status === "rejected" ? 400 : 200, origin);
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
    if (delta > 0) {
      await kvDeleteSafe(env, "cache:leaderboard");
      getMemoryCache().delete("cache:leaderboard");
    }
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

    // Ưu tiên đọc từ KV trước
    if (hasKv(env) && targetU) {
      try {
        const kvRows = (await env.KV.get(`wtx:${targetU}`, "json")) || [];
        if (Array.isArray(kvRows) && kvRows.length) txList = kvRows;
      } catch {}
    }

    if (!txList.length && canUseDb(env)) {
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
    const shouldSync = url.searchParams.get("sync") === "1";
    let orders = await listOrders(env, limit);

    if (shouldSync && orders.length) {
      const scRows = orders.filter((o) => o.partner_order_code && !/^TAPHOACLOUD/i.test(o.partner_order_code));
      if (scRows.length) {
        const syncedSc = await syncPendingOrdersFromShouldcare(env, scRows, 15);
        const scMap = new Map(syncedSc.map((x) => [String(x.partner_order_code || "").toUpperCase(), x]));
        orders = orders.map((o) => scMap.get(String(o.partner_order_code || "").toUpperCase()) || o);
      }

      const vspRows = orders.filter((o) => o.partner_order_code && /^TAPHOACLOUD/i.test(o.partner_order_code) && !["completed", "done", "rejected", "refunded"].includes(String(o.status || "").toLowerCase())).slice(0, 8);
      for (const vo of vspRows) {
        try {
          const rVsp = await callTaphoacloud(env, "/orders/status", { method: "GET", query: { trans_id: vo.partner_order_code } });
          const vspCodes = extractTaphoacloudCodesArray(rVsp.data);
          const vspDelivery = vspCodes.length ? vspCodes.join("\n") : (extractTaphoacloudDeliveryContent(rVsp.data) || "");
          if (rVsp.ok && vspDelivery && !isTaphoacloudErrorText(vspDelivery)) {
            await updateOrderStatusInD1(env, vo.partner_order_code, "completed", { partner_note: vspDelivery });
            vo.status = "completed";
            vo.partner_note = vspDelivery;
          }
        } catch {}
      }
    }

    return jsonRes({
      status: true,
      success: true,
      orders,
      data: orders
    }, 200, origin);
  }

  if ((p === "/api/admin/orders/refund" || p === "/api/admin/orders/resolve") && method === "POST") {
    const body = (await readJsonBody(request)) || {};
    const code = String(body.order_code || body.partner_order_code || body.local_order_code || "").trim();
    const action = String(body.action || "refund").toLowerCase();
    if (!code) {
      return jsonRes({ status: false, message: "Thiếu mã đơn cần xử lý" }, 400, origin);
    }

    if (action === "refund") {
      const refRes = await refundOrderByCode(env, code, body.web_username || null, body.amount || null);
      await updateOrderStatusInD1(env, code, "refunded", {
        partner_note: String(body.note || "Admin đã xử lý hoàn tiền đơn lỗi").trim()
      });
      return jsonRes({
        status: true,
        success: true,
        message: refRes.refunded
          ? `Đã hoàn ${refRes.refunded_vnd.toLocaleString("vi-VN")} VNĐ về ví @${refRes.username}`
          : (refRes.alreadyRefunded ? "Đơn này đã được hoàn tiền trước đó" : "Đã cập nhật trạng thái hoàn tiền cho đơn"),
        refund: refRes
      }, 200, origin);
    }

    const nextSt = String(body.status || "completed").trim();
    await updateOrderStatusInD1(env, code, nextSt, {
      partner_note: String(body.note || "").trim() || null
    });
    return jsonRes({
      status: true,
      success: true,
      message: `Đã cập nhật trạng thái đơn #${code} thành ${nextSt}`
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

  const isCancelPremiumRoute =
    p === "/api/admin/premium/cancel" ||
    p === "/api/admin/premium/revoke" ||
    p === "/api/admin/premium/expire" ||
    p === "/api/admin/premium/disable" ||
    p === "/api/admin/premium/delete" ||
    p === "/api/admin/premium/remove" ||
    p === "/api/admin/subscriptions/cancel" ||
    p === "/api/admin/subscriptions/revoke";

  if (isCancelPremiumRoute && (method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE")) {
    const body = (await readJsonBody(request)) || {};
    const targetUsername = String(
      body.username ||
      body.web_username ||
      body.account_username ||
      body.user ||
      body.account ||
      url.searchParams.get("username") ||
      url.searchParams.get("web_username") ||
      url.searchParams.get("user") ||
      ""
    ).replace(/^@+/, "").trim();

    const orderCode = String(
      body.order_code ||
      body.code ||
      url.searchParams.get("order_code") ||
      ""
    ).trim();

    if (!targetUsername && !orderCode) {
      return jsonRes({
        status: false,
        success: false,
        message: "Thiếu username hoặc order_code cần hủy hiệu lực Premium"
      }, 400, origin);
    }

    const reason = String(body.reason || body.note || "Admin đã hủy hiệu lực gói Premium").trim();
    const revoked = await revokeUserPremiumSubscription(env, {
      username: targetUsername,
      orderCode,
      reason
    });

    if (!revoked.found) {
      return jsonRes({
        status: false,
        success: false,
        message: `Không tìm thấy gói Premium nào cho ${targetUsername ? "@" + targetUsername : orderCode}`
      }, 404, origin);
    }

    return jsonRes({
      status: true,
      success: true,
      active: false,
      is_premium: false,
      expired: true,
      revoked: true,
      message: `Đã hủy hiệu lực gói Premium của @${revoked.username}. Gói đã hết hạn và không còn sử dụng được.`,
      username: revoked.username,
      subscription: revoked.subscription,
      data: {
        username: revoked.username,
        active: false,
        is_premium: false,
        expired: true,
        revoked: true,
        subscription: revoked.subscription
      }
    }, 200, origin);
  }

  if ((p === "/api/admin/premium" || p === "/api/admin/premium/list" || p === "/api/admin/premium/subscriptions") && method === "GET") {
    const subs = await listAllPremiumSubscriptionsForAdmin(env, 300);
    const orders = await listUserPremiumOrders(env, "", 300);
    return jsonRes({
      status: true,
      success: true,
      subscriptions: subs,
      orders,
      data: { subscriptions: subs, orders }
    }, 200, origin);
  }

  return null;
}

async function revokeUserPremiumSubscription(env, { username = "", orderCode = "", reason = "Admin đã hủy hiệu lực gói Premium" } = {}) {
  const cleanCode = String(orderCode || "").trim();
  let targetU = String(username || "").replace(/^@+/, "").trim();
  const nowIso = new Date().toISOString();
  const expiredIso = new Date(Date.now() - 60 * 1000).toISOString();

  if (!targetU && cleanCode) {
    if (canUseDb(env)) {
      try {
        await ensurePremiumTables(env);
        const row = await env.DB.prepare(
          "SELECT username FROM premium_orders WHERE order_code = ?1 LIMIT 1"
        ).bind(cleanCode).first();
        if (row && row.username) targetU = String(row.username).trim();
      } catch {}
    }
    if (!targetU) {
      const memOrd = getMemoryPremiumStore().orders.find((o) => o && String(o.order_code || "").trim() === cleanCode);
      if (memOrd && memOrd.username) targetU = String(memOrd.username).trim();
    }
  }

  const lowerU = targetU.toLowerCase();
  let foundSub = null;

  if (lowerU && hasKv(env)) {
    foundSub = await kvGetJsonSafe(env, `prem:sub:${lowerU}`);
  }
  if (lowerU && !foundSub) {
    foundSub = getMemoryPremiumStore().subs.get(lowerU) || null;
  }
  if (lowerU && !foundSub && canUseDb(env)) {
    try {
      await ensurePremiumTables(env);
      const row = await env.DB.prepare(
        "SELECT username, plan_id, plan_name, days, expires_at, updated_at FROM premium_subscriptions WHERE lower(username) = ?1 LIMIT 1"
      ).bind(lowerU).first();
      if (row) foundSub = row;
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  }

  let foundOrder = null;
  if (cleanCode && canUseDb(env)) {
    try {
      await ensurePremiumTables(env);
      const oRow = await env.DB.prepare(
        "SELECT order_code, username, plan_id, plan_name, days, price_vnd, status, expires_at, created_at FROM premium_orders WHERE order_code = ?1 LIMIT 1"
      ).bind(cleanCode).first();
      if (oRow) {
        foundOrder = oRow;
        if (!targetU && oRow.username) targetU = String(oRow.username).trim();
      }
    } catch {}
  }

  if (!targetU && !foundSub && !foundOrder) {
    return { found: false };
  }

  const finalUser = targetU || foundSub?.username || foundOrder?.username || "";
  const finalLower = finalUser.toLowerCase();

  const expiredSubRecord = {
    username: finalUser,
    plan_id: foundSub?.plan_id || foundOrder?.plan_id || "premium_revoked",
    plan_name: foundSub?.plan_name || foundOrder?.plan_name || "Gói Premium",
    days: Number(foundSub?.days || foundOrder?.days || 0),
    status: "expired",
    revoked_at: nowIso,
    revoke_reason: reason,
    expires_at: expiredIso,
    updated_at: nowIso
  };

  if (canUseDb(env)) {
    try {
      await ensurePremiumTables(env);
      const stmts = [];
      if (finalUser) {
        stmts.push(
          env.DB.prepare(`
            INSERT INTO premium_subscriptions (username, plan_id, plan_name, days, expires_at, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6)
            ON CONFLICT(username) DO UPDATE SET
              expires_at = excluded.expires_at,
              updated_at = excluded.updated_at
          `).bind(
            expiredSubRecord.username,
            expiredSubRecord.plan_id,
            expiredSubRecord.plan_name,
            expiredSubRecord.days,
            expiredSubRecord.expires_at,
            expiredSubRecord.updated_at
          )
        );
        stmts.push(
          env.DB.prepare(
            `UPDATE premium_orders
             SET status = 'expired', expires_at = ?1
             WHERE lower(username) = ?2 AND (expires_at > ?3 OR lower(status) IN ('active', 'completed', 'pending'))`
          ).bind(expiredIso, finalLower, nowIso)
        );
      }
      if (cleanCode) {
        stmts.push(
          env.DB.prepare(
            `UPDATE premium_orders SET status = 'expired', expires_at = ?1 WHERE order_code = ?2`
          ).bind(expiredIso, cleanCode)
        );
      }
      if (stmts.length) await env.DB.batch(stmts);
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  }

  if (hasKv(env) && finalLower) {
    try {
      await kvPutJsonSafe(env, `prem:sub:${finalLower}`, expiredSubRecord);
      const list = (await env.KV.get(`prem:orders:${finalLower}`, "json")) || [];
      if (Array.isArray(list) && list.length) {
        const updatedList = list.map((item) => {
          if (!item || typeof item !== "object") return item;
          const matchCode = cleanCode && String(item.order_code || "").trim() === cleanCode;
          const stillValid = new Date(item.expires_at || 0).getTime() > Date.now() || ["active", "completed", "pending"].includes(String(item.status || "").toLowerCase());
          if (matchCode || stillValid) {
            return {
              ...item,
              status: "expired",
              revoked_at: nowIso,
              revoke_reason: reason,
              expires_at: expiredIso
            };
          }
          return item;
        });
        await kvPutJsonSafe(env, `prem:orders:${finalLower}`, updatedList);
      }
    } catch {}
  }

  if (finalLower) {
    const mem = getMemoryPremiumStore();
    mem.subs.set(finalLower, expiredSubRecord);
    for (let i = 0; i < mem.orders.length; i++) {
      const item = mem.orders[i];
      if (!item || typeof item !== "object") continue;
      const sameUser = String(item.username || "").toLowerCase() === finalLower;
      const matchCode = cleanCode && String(item.order_code || "").trim() === cleanCode;
      if (sameUser || matchCode) {
        mem.orders[i] = {
          ...item,
          status: "expired",
          revoked_at: nowIso,
          revoke_reason: reason,
          expires_at: expiredIso
        };
      }
    }
  }

  const evaluatedSub = await getUserPremiumSubscription(env, finalUser);

  return {
    found: true,
    username: finalUser,
    subscription: evaluatedSub || {
      ...expiredSubRecord,
      active: false,
      expired: true,
      remaining_days: 0,
      remaining_ms: 0
    }
  };
}

async function listAllPremiumSubscriptionsForAdmin(env, limit = 300) {
  const map = new Map();
  const nowMs = Date.now();

  const normalizeEntry = (row) => {
    if (!row || !row.username) return;
    const u = String(row.username).replace(/^@+/, "").trim();
    const key = u.toLowerCase();
    const expMs = new Date(row.expires_at || 0).getTime();
    const isActive = Number.isFinite(expMs) && expMs > nowMs && String(row.status || "").toLowerCase() !== "expired";
    map.set(key, {
      username: u,
      plan_id: row.plan_id || "",
      plan_name: row.plan_name || "Gói Premium",
      days: Number(row.days || 0),
      expires_at: row.expires_at || "",
      updated_at: row.updated_at || "",
      active: isActive,
      is_premium: isActive,
      expired: !isActive,
      status: isActive ? "active" : "expired",
      remaining_days: isActive ? Math.max(1, Math.ceil((expMs - nowMs) / (24 * 60 * 60 * 1000))) : 0
    });
  };

  if (canUseDb(env)) {
    try {
      await ensurePremiumTables(env);
      const res = await env.DB.prepare(
        "SELECT username, plan_id, plan_name, days, expires_at, updated_at FROM premium_subscriptions ORDER BY updated_at DESC LIMIT ?1"
      ).bind(Math.min(500, Math.max(1, Number(limit) || 300))).all();
      for (const r of (res.results || [])) normalizeEntry(r);
    } catch {}
  }

  if (!map.size && hasKv(env) && typeof env.KV.list === "function") {
    try {
      const listed = await env.KV.list({ prefix: "prem:sub:" });
      for (const k of (listed.keys || [])) {
        const rec = await env.KV.get(k.name, "json");
        if (rec && !map.has(String(rec.username || "").toLowerCase())) {
          normalizeEntry(rec);
        }
      }
    } catch {}
  }

  for (const [k, v] of getMemoryPremiumStore().subs.entries()) {
    if (!map.has(k)) normalizeEntry(v);
  }

  return Array.from(map.values()).slice(0, limit);
}

const DEFAULT_PREMIUM_PLANS = [
  {
    id: "premium_7d",
    code: "7d",
    days: 7,
    name: "Premium Robux 7 ngày",
    price_vnd: 30000,
    description: "Gói tài khoản Premium Robux thời hạn 7 ngày."
  },
  {
    id: "premium_14d",
    code: "14d",
    days: 14,
    name: "Premium Robux 14 ngày",
    price_vnd: 45000,
    description: "Gói tài khoản Premium Robux thời hạn 14 ngày."
  }
];

function getPremiumPlans(env) {
  try {
    const raw = env && (env.PREMIUM_PLANS_JSON || env.PREMIUM_PACKAGES_JSON);
    if (raw && typeof raw === "string") {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length) {
        return parsed.map((p, idx) => ({
          id: String(p.id || `premium_${idx + 1}`).trim(),
          code: String(p.code || p.days || idx + 1).trim(),
          days: Math.max(1, Math.round(Number(p.days || 7))),
          name: String(p.name || p.title || `Premium ${p.days || 7} ngày`).trim(),
          price_vnd: Math.max(0, Math.round(Number(p.price_vnd ?? p.price ?? 0))),
          description: String(p.description || "").trim()
        }));
      }
    }
  } catch {}
  return DEFAULT_PREMIUM_PLANS;
}

function resolvePremiumPlan(env, input) {
  const plans = getPremiumPlans(env);
  if (!input) return plans[0] || null;
  const raw = String(typeof input === "object" ? (input.plan_id || input.package_id || input.plan || input.code || input.days || "") : input)
    .trim()
    .toLowerCase();
  if (!raw) return plans[0] || null;

  for (const p of plans) {
    if (
      String(p.id).toLowerCase() === raw ||
      String(p.code).toLowerCase() === raw ||
      String(p.days) === raw ||
      raw.includes(String(p.days) + "d") ||
      raw.includes(String(p.days) + " ngày") ||
      raw.includes(String(p.days) + " ngay")
    ) {
      return p;
    }
  }
  return null;
}

function getMemoryPremiumStore() {
  if (!globalThis.__miyanoMemoryPremiumSubs) {
    globalThis.__miyanoMemoryPremiumSubs = new Map();
  }
  if (!globalThis.__miyanoMemoryPremiumOrders) {
    globalThis.__miyanoMemoryPremiumOrders = [];
  }
  return {
    subs: globalThis.__miyanoMemoryPremiumSubs,
    orders: globalThis.__miyanoMemoryPremiumOrders
  };
}

async function ensurePremiumTables(env) {
  if (!canUseDb(env)) return;
  await runSchemaOnce("premium_tables", async () => {
    try {
      await env.DB.batch([
        env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS premium_subscriptions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL UNIQUE,
            plan_id TEXT NOT NULL,
            plan_name TEXT NOT NULL,
            days INTEGER NOT NULL DEFAULT 7,
            expires_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )
        `),
        env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS premium_orders (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            order_code TEXT NOT NULL UNIQUE,
            username TEXT NOT NULL,
            plan_id TEXT NOT NULL,
            plan_name TEXT NOT NULL,
            days INTEGER NOT NULL DEFAULT 7,
            price_vnd INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'active',
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL
          )
        `),
        env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_premium_orders_user ON premium_orders(username)`)
      ]);
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  });
}

// Tối ưu D1: Ưu tiên đọc Memory -> KV -> D1
async function getUserPremiumSubscription(env, username) {
  const cleanU = String(username || "").replace(/^@+/, "").trim();
  if (!cleanU) return null;
  const lowerU = cleanU.toLowerCase();
  const nowMs = Date.now();

  let sub = getMemoryPremiumStore().subs.get(lowerU) || null;

  if (!sub && hasKv(env)) {
    const kvSub = await kvGetJsonSafe(env, `prem:sub:${lowerU}`);
    if (kvSub && kvSub.expires_at) {
      sub = kvSub;
      getMemoryPremiumStore().subs.set(lowerU, kvSub);
    }
  }

  if (!sub && canUseDb(env)) {
    try {
      await ensurePremiumTables(env);
      const row = await env.DB.prepare(
        `SELECT username, plan_id, plan_name, days, expires_at, updated_at
         FROM premium_subscriptions
         WHERE lower(username) = ?1
         LIMIT 1`
      ).bind(lowerU).first();
      if (row) {
        sub = row;
        getMemoryPremiumStore().subs.set(lowerU, row);
        await kvPutJsonSafe(env, `prem:sub:${lowerU}`, row);
      }
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  }

  if (!sub || !sub.expires_at) return null;
  const expMs = new Date(sub.expires_at).getTime();
  const isMarkedExpired = String(sub.status || "").toLowerCase() === "expired" || Boolean(sub.revoked_at);
  const active = !isMarkedExpired && Number.isFinite(expMs) && expMs > nowMs;
  const remainingMs = active ? Math.max(0, expMs - nowMs) : 0;
  const remainingDays = active ? Math.max(1, Math.ceil(remainingMs / (24 * 60 * 60 * 1000))) : 0;

  return {
    username: sub.username || cleanU,
    plan_id: sub.plan_id,
    plan_name: sub.plan_name,
    days: Number(sub.days || 0),
    expires_at: sub.expires_at,
    status: active ? "active" : "expired",
    active,
    is_premium: active,
    expired: !active,
    remaining_days: remainingDays,
    remaining_ms: remainingMs
  };
}

async function saveUserPremiumSubscriptionAndOrder(env, username, plan, priceVnd, orderCode, nowIso, expiresIso) {
  const cleanU = String(username || "").replace(/^@+/, "").trim();
  const lowerU = cleanU.toLowerCase();

  const subRecord = {
    username: cleanU,
    plan_id: plan.id,
    plan_name: plan.name,
    days: Number(plan.days || 7),
    expires_at: expiresIso,
    updated_at: nowIso
  };

  const orderRecord = {
    order_code: orderCode,
    username: cleanU,
    plan_id: plan.id,
    plan_name: plan.name,
    days: Number(plan.days || 7),
    price_vnd: Math.max(0, Math.round(Number(priceVnd || 0))),
    status: "completed",
    expires_at: expiresIso,
    created_at: nowIso
  };

  if (canUseDb(env)) {
    try {
      await ensurePremiumTables(env);
      await env.DB.batch([
        env.DB.prepare(`
          INSERT INTO premium_subscriptions (username, plan_id, plan_name, days, expires_at, updated_at)
          VALUES (?1, ?2, ?3, ?4, ?5, ?6)
          ON CONFLICT(username) DO UPDATE SET
            plan_id = excluded.plan_id,
            plan_name = excluded.plan_name,
            days = excluded.days,
            expires_at = excluded.expires_at,
            updated_at = excluded.updated_at
        `).bind(
          subRecord.username,
          subRecord.plan_id,
          subRecord.plan_name,
          subRecord.days,
          subRecord.expires_at,
          subRecord.updated_at
        ),
        env.DB.prepare(`
          INSERT INTO premium_orders (order_code, username, plan_id, plan_name, days, price_vnd, status, expires_at, created_at)
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
        `).bind(
          orderRecord.order_code,
          orderRecord.username,
          orderRecord.plan_id,
          orderRecord.plan_name,
          orderRecord.days,
          orderRecord.price_vnd,
          orderRecord.status,
          orderRecord.expires_at,
          orderRecord.created_at
        )
      ]);
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  }

  if (hasKv(env)) {
    try {
      await kvPutJsonSafe(env, `prem:sub:${lowerU}`, subRecord);
      const list = (await env.KV.get(`prem:orders:${lowerU}`, "json")) || [];
      list.unshift(orderRecord);
      await kvPutJsonSafe(env, `prem:orders:${lowerU}`, list.slice(0, 100));
    } catch {}
  }

  const mem = getMemoryPremiumStore();
  mem.subs.set(lowerU, subRecord);
  mem.orders.unshift(orderRecord);
  if (mem.orders.length > 200) mem.orders.length = 200;

  return { subRecord, orderRecord };
}

async function listUserPremiumOrders(env, username = "", limit = 30) {
  const cleanU = String(username || "").replace(/^@+/, "").trim().toLowerCase();
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 30));
  const out = [];

  if (hasKv(env) && cleanU) {
    const kvList = await kvGetJsonSafe(env, `prem:orders:${cleanU}`);
    if (Array.isArray(kvList) && kvList.length) {
      return kvList.slice(0, safeLimit);
    }
  }

  if (canUseDb(env)) {
    try {
      await ensurePremiumTables(env);
      const res = cleanU
        ? await env.DB.prepare(
            `SELECT order_code, username, plan_id, plan_name, days, price_vnd, status, expires_at, created_at
             FROM premium_orders
             WHERE lower(username) = ?1
             ORDER BY id DESC
             LIMIT ?2`
          ).bind(cleanU, safeLimit).all()
        : await env.DB.prepare(
            `SELECT order_code, username, plan_id, plan_name, days, price_vnd, status, expires_at, created_at
             FROM premium_orders
             ORDER BY id DESC
             LIMIT ?1`
          ).bind(safeLimit).all();
      for (const r of (res.results || [])) out.push(r);
      if (cleanU && out.length && hasKv(env)) {
        await kvPutJsonSafe(env, `prem:orders:${cleanU}`, out);
      }
    } catch {}
  }

  if (!out.length) {
    const memList = getMemoryPremiumStore().orders;
    for (const r of memList) {
      if (!cleanU || String(r.username || "").toLowerCase() === cleanU) {
        out.push(r);
        if (out.length >= safeLimit) break;
      }
    }
  }

  return out;
}

async function handlePremiumRoutes(request, env, url, origin) {
  const p = url.pathname;
  const method = request.method.toUpperCase();

  if ((p === "/api/premium/plans" || p === "/api/premium/packages") && method === "GET") {
    const plans = getPremiumPlans(env);
    return jsonRes({
      status: true,
      success: true,
      plans,
      packages: plans,
      data: { plans, packages: plans }
    }, 200, origin);
  }

  if ((p === "/api/premium/me" || p === "/api/premium/status") && method === "GET") {
    const authUser = await getAuthenticatedUserForRequest(request, env);
    const queryUser = String(url.searchParams.get("username") || url.searchParams.get("web_username") || "").replace(/^@+/, "").trim();
    const targetUser = authUser?.username || queryUser || "";
    const plans = getPremiumPlans(env);
    const sub = targetUser ? await getUserPremiumSubscription(env, targetUser) : null;
    const isActive = Boolean(sub && sub.active);
    const isExpired = Boolean(sub && !sub.active);

    return jsonRes({
      status: true,
      success: true,
      active: isActive,
      is_premium: isActive,
      expired: isExpired,
      subscription: isActive ? sub : null,
      plans,
      data: {
        active: isActive,
        is_premium: isActive,
        expired: isExpired,
        subscription: isActive ? sub : null,
        plans
      }
    }, 200, origin);
  }

  if (p === "/api/premium/orders" && method === "GET") {
    const authUser = await getAuthenticatedUserForRequest(request, env);
    const queryUser = String(url.searchParams.get("username") || url.searchParams.get("web_username") || "").replace(/^@+/, "").trim();
    const targetUser = authUser?.username || queryUser || "";
    const limit = Number(url.searchParams.get("limit") || 30);
    const orders = await listUserPremiumOrders(env, targetUser, limit);
    return jsonRes({
      status: true,
      success: true,
      total: orders.length,
      orders,
      data: { orders, total: orders.length }
    }, 200, origin);
  }

  if (
    (p === "/api/premium/buy" ||
     p === "/api/premium/purchase" ||
     p === "/api/premium/subscribe" ||
     p === "/api/orders/premium") &&
    method === "POST"
  ) {
    const body = (await readJsonBody(request)) || {};
    const authUser = await getAuthenticatedUserForRequest(request, env);
    const bodyUser = String(
      body.username || body.web_username || body.account_username || body.customer_username || ""
    ).replace(/^@+/, "").trim();
    const effectiveUsername = String(authUser?.username || bodyUser || "").trim();

    if (!effectiveUsername) {
      return jsonRes({
        status: false,
        success: false,
        message: "Vui lòng đăng nhập tài khoản trước khi mua gói Premium"
      }, 401, origin);
    }

    const plan = resolvePremiumPlan(env, body);
    if (!plan) {
      return jsonRes({
        status: false,
        success: false,
        message: "Gói tài khoản Premium không hợp lệ. Chỉ hỗ trợ gói 7 ngày (30.000đ) hoặc 14 ngày (45.000đ)."
      }, 400, origin);
    }

    const priceVnd = Math.max(0, Math.round(Number(plan.price_vnd || 0)));
    const orderCode = `PRM_${Date.now().toString(36).toUpperCase()}_${Math.floor(10 + Math.random() * 89)}`;

    const dedCheck = await deductUserBalanceForOrder(env, effectiveUsername, priceVnd, orderCode);
    if (!dedCheck.ok) {
      return jsonRes({
        status: false,
        success: false,
        message: dedCheck.message
      }, 400, origin);
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const currentSub = await getUserPremiumSubscription(env, effectiveUsername);
    const baseStartMs = currentSub && currentSub.active && new Date(currentSub.expires_at).getTime() > nowMs
      ? new Date(currentSub.expires_at).getTime()
      : nowMs;
    const daysToAdd = Math.max(1, Math.round(Number(plan.days || 7)));
    const expiresIso = new Date(baseStartMs + daysToAdd * 24 * 60 * 60 * 1000).toISOString();

    const { subRecord, orderRecord } = await saveUserPremiumSubscriptionAndOrder(
      env,
      effectiveUsername,
      plan,
      priceVnd,
      orderCode,
      nowIso,
      expiresIso
    );

    const activeSub = await getUserPremiumSubscription(env, effectiveUsername);
    const balText = `${Number(dedCheck.balance || 0).toLocaleString("vi-VN")} VNĐ`;

    return jsonRes({
      status: true,
      success: true,
      message: `Đã kích hoạt ${plan.name} cho tài khoản @${effectiveUsername}.`,
      order_code: orderCode,
      order: orderRecord,
      subscription: activeSub || { ...subRecord, active: true },
      balance: dedCheck.balance,
      balance_text: balText,
      data: {
        order_code: orderCode,
        order: orderRecord,
        subscription: activeSub || { ...subRecord, active: true },
        balance: dedCheck.balance,
        balance_text: balText
      }
    }, 200, origin);
  }

  return null;
}

const ORDER_RETENTION_DAYS = 7;
const ORDER_RETENTION_MS = ORDER_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const ORDER_CLEANUP_THROTTLE_MS = 6 * 60 * 60 * 1000; // 6 giờ

function parseOrderTimestampMs(row) {
  if (!row || typeof row !== "object") return NaN;
  const candidates = [row.created_at, row.createdAt, row.time, row.date, row.updated_at, row.updatedAt];
  for (const c of candidates) {
    if (!c) continue;
    const ms = new Date(String(c)).getTime();
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return NaN;
}

function isOrderOlderThanOneWeek(row, nowMs = Date.now()) {
  const createdMs = parseOrderTimestampMs(row);
  if (!Number.isFinite(createdMs) || createdMs <= 0) return false;
  return (nowMs - createdMs) >= ORDER_RETENTION_MS;
}

function getCutoffIsoOneWeekAgo(nowMs = Date.now()) {
  return new Date(nowMs - ORDER_RETENTION_MS).toISOString();
}

async function purgeExpiredOrders(env, { force = false } = {}) {
  const nowMs = Date.now();
  const lastRunMs = Number(globalThis.__miyanoLastOrderCleanupMs || 0);
  if (!force && (nowMs - lastRunMs) < ORDER_CLEANUP_THROTTLE_MS) {
    return { purged: false, throttled: true };
  }
  globalThis.__miyanoLastOrderCleanupMs = nowMs;

  const cutoffIso = getCutoffIsoOneWeekAgo(nowMs);
  let d1Deleted = 0;
  let kvRemoved = 0;
  let memRemoved = 0;

  if (canUseDb(env)) {
    try {
      await ensureOrdersTable(env);
      const delRes = await env.DB.prepare(
        `DELETE FROM orders
         WHERE created_at IS NOT NULL
           AND TRIM(created_at) != ''
           AND created_at <= ?1`
      ).bind(cutoffIso).run();
      d1Deleted = Number(delRes?.meta?.changes || 0);
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  }

  if (hasKv(env)) {
    try {
      const kvVal = await env.KV.get("orders:list", "json");
      if (Array.isArray(kvVal)) {
        const beforeLen = kvVal.length;
        const kept = kvVal.filter((item) => !isOrderOlderThanOneWeek(item, nowMs));
        kvRemoved = beforeLen - kept.length;
        if (kvRemoved > 0) {
          await kvPutJsonSafe(env, "orders:list", kept.slice(0, 500));
        }
      }
    } catch {}
  }

  const mem = getMemoryOrdersStore();
  if (Array.isArray(mem) && mem.length) {
    const beforeLen = mem.length;
    const keptMem = mem.filter((item) => !isOrderOlderThanOneWeek(item, nowMs));
    memRemoved = beforeLen - keptMem.length;
    if (memRemoved > 0) {
      mem.length = 0;
      mem.push(...keptMem);
    }
  }

  return {
    purged: true,
    cutoff_iso: cutoffIso,
    d1_deleted: d1Deleted,
    kv_removed: kvRemoved,
    mem_removed: memRemoved,
    total_removed: d1Deleted + kvRemoved + memRemoved
  };
}

function extractWebhookOrderCode(payload) {
  if (!payload || typeof payload !== "object") return "";
  const d = payload.data && typeof payload.data === "object" ? payload.data : {};
  const o = payload.order && typeof payload.order === "object" ? payload.order : (d.order && typeof d.order === "object" ? d.order : {});
  const cands = [
    payload.order_code, payload.partner_order_code, payload.code, payload.trans_id,
    d.order_code, d.partner_order_code, d.code, d.trans_id,
    o.order_code, o.partner_order_code, o.code, o.trans_id
  ];
  for (const c of cands) {
    if (c !== null && c !== undefined && String(c).trim()) {
      return String(c).replace(/^#+/, "").trim();
    }
  }
  return "";
}

function extractWebhookOrderStatus(payload) {
  if (!payload || typeof payload !== "object") return "";
  const d = payload.data && typeof payload.data === "object" ? payload.data : {};
  const o = payload.order && typeof payload.order === "object" ? payload.order : (d.order && typeof d.order === "object" ? d.order : {});
  const cands = [
    payload.status, payload.order_status, payload.state,
    d.status, d.order_status, d.state,
    o.status, o.order_status, o.state
  ];
  for (const c of cands) {
    if (c !== null && c !== undefined && String(c).trim() !== "" && typeof c !== "boolean") {
      return String(c).trim();
    }
  }
  return "";
}

async function handleShouldcareWebhookStrict(request, env, ctx, origin) {
  const rawBody = await request.text();
  const sigHeader =
    request.headers.get("X-Signature") ||
    request.headers.get("X-Hub-Signature-256") ||
    request.headers.get("Signature") ||
    "";

  let sigValid = false;
  if (env.WEBHOOK_SECRET) {
    if (!sigHeader) {
      runInBackground(ctx, () => safeLogWebhookToD1(env, null, false, rawBody));
      return jsonRes({ status: false, message: "Thiếu chữ ký webhook" }, 401, origin);
    }
    sigValid = await verifyHmacSha256(env.WEBHOOK_SECRET, rawBody, sigHeader);
    if (!sigValid) {
      runInBackground(ctx, () => safeLogWebhookToD1(env, null, false, rawBody));
      return jsonRes({ status: false, message: "Chữ ký webhook không hợp lệ" }, 401, origin);
    }
  }

  let payload = null;
  try {
    payload = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    payload = null;
  }

  if (!payload || typeof payload !== "object") {
    runInBackground(ctx, () => safeLogWebhookToD1(env, null, sigValid, rawBody));
    return jsonRes({ status: true, received: true, ignored: "non_json_or_ping" }, 200, origin);
  }

  const orderCode = extractWebhookOrderCode(payload);
  const rawStatus = extractWebhookOrderStatus(payload);
  const imgUrl = extractDoneImageUrl(payload);
  const noteText = extractPartnerNoteText(payload);

  runInBackground(ctx, () => safeLogWebhookToD1(env, orderCode || null, sigValid, rawBody));

  if (!orderCode) {
    return jsonRes({ status: true, received: true, ignored: "missing_order_code" }, 200, origin);
  }

  const isCompleted = isCompletedOrderStatusValue(rawStatus);
  const isCancelled = isCancelledLikeStatus(rawStatus);

  // Chỉ xử lý khi trạng thái rõ ràng là hoàn tất hoặc hủy/không hoàn thành
  if (!isCompleted && !isCancelled) {
    if (imgUrl || noteText) {
      await updateOrderStatusInD1(env, orderCode, null, {
        done_image: imgUrl || null,
        partner_note: noteText || null
      });
    }
    return jsonRes({
      status: true,
      received: true,
      order_code: orderCode,
      action: "ignored_non_terminal_status",
      raw_status: rawStatus || "unknown"
    }, 200, origin);
  }

  if (isCompleted) {
    const mappedStatus = "completed";
    await updateOrderStatusInD1(env, orderCode, mappedStatus, {
      done_image: imgUrl || null,
      partner_note: noteText || null
    });
    runInBackground(ctx, () =>
      dispatchCompletedOrderDiscordWebhook(env, orderCode, {
        status: mappedStatus,
        done_image: imgUrl || null,
        partner_note: noteText || null,
        data: payload
      })
    );
    return jsonRes({
      status: true,
      received: true,
      order_code: orderCode,
      action: "completed_notified",
      refunded: false
    }, 200, origin);
  }

  // Trạng thái hủy / thất bại / không hoàn thành -> hoàn tiền nghiêm ngặt chống trùng lặp
  const mappedCancelStatus = "rejected";
  await updateOrderStatusInD1(env, orderCode, mappedCancelStatus, {
    done_image: imgUrl || null,
    partner_note: noteText || null
  });

  // Kiểm tra đơn có tồn tại & không phải completed trước khi hoàn
  let existingOrder = null;
  if (canUseDb(env)) {
    try {
      await ensureOrdersTable(env);
      existingOrder = await env.DB.prepare(
        `SELECT local_order_code, partner_order_code, web_username, price_vnd, status, refunded_at
         FROM orders
         WHERE partner_order_code = ?1 OR local_order_code = ?1
         LIMIT 1`
      ).bind(orderCode, orderCode).first();
    } catch (err) {
      markD1TemporarilyBlocked(err);
    }
  }
  if (!existingOrder) {
    existingOrder = await findOrderPriceFromCaches(env, [orderCode]);
  }

  if (existingOrder && isCompletedOrderStatusValue(existingOrder.status)) {
    return jsonRes({
      status: true,
      received: true,
      order_code: orderCode,
      action: "blocked_already_completed",
      refunded: false
    }, 200, origin);
  }

  const refundRes = await refundOrderByCode(env, orderCode);
  return jsonRes({
    status: true,
    received: true,
    order_code: orderCode,
    action: refundRes.refunded ? "refunded" : (refundRes.alreadyRefunded ? "already_refunded" : "refund_skipped"),
    refunded: Boolean(refundRes.refunded),
    already_refunded: Boolean(refundRes.alreadyRefunded),
    refund_reason: refundRes.reason || null,
    refunded_vnd: refundRes.refunded ? refundRes.refunded_vnd : 0
  }, 200, origin);
}

export default {
  async scheduled(event, env, ctx) {
    try {
      await purgeExpiredOrders(env, { force: true });
      if (!env || !env.SHOULDCARE_API_KEY || !canUseDb(env)) return;
      await ensureOrdersTable(env);

      // Gộp 2 câu SELECT thành 1 câu duy nhất (LIMIT 25) để tiết kiệm D1 read
      const res = await env.DB.prepare(
        `SELECT local_order_code, partner_order_code, order_type, username, web_username,
                robux_amount, price_vnd, plus_mode, status, done_image, partner_note, updated_at
         FROM orders
         ORDER BY id DESC
         LIMIT 25`
      ).all();
      const rows = res.results || [];
      if (!rows.length) return;

      const pendingRows = rows.filter((r) => {
        const st = String(r.status || "").toLowerCase();
        const isTerminal = ["completed", "done", "success", "cancelled", "canceled", "refunded", "rejected", "failed"].includes(st);
        return !isTerminal || !r.done_image || !String(r.done_image).trim();
      });

      if (pendingRows.length) {
        await syncPendingOrdersFromShouldcare(env, pendingRows, 10);
      }

      for (const r of rows) {
        if (isCompletedOrderStatusValue(r.status)) {
          const code = r.partner_order_code || r.order_code || r.local_order_code;
          if (code) runInBackground(ctx, () => dispatchCompletedOrderDiscordWebhook(env, code, r));
        }
      }
    } catch (err) {
      console.error("scheduled error:", err);
    }
  },

  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "*";
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    try {
      const url = new URL(request.url);
      if (url.pathname === "/api/health") {
        return jsonRes({
          status: true,
          message: "Worker sẵn sàng (D1 Optimized)",
          hasApiKey: Boolean(env.SHOULDCARE_API_KEY),
          hasWebhookSecret: Boolean(env.WEBHOOK_SECRET),
          hasSepayKey: Boolean(getSepayApiKey(env)),
          hasApibankToken: Boolean(getApibankToken(env)),
          apibankHistoryUrl: getApibankHistoryUrl(env).replace(/\/[^/?#]+(?=([?#]|$))/, "/***"),
          hasD1: hasDb(env),
          hasKv: hasKv(env),
          hasTaphoacloudKey: Boolean(getTaphoacloudConfig(env).apiKey && getTaphoacloudConfig(env).apiSecret),
          taphoacloudBaseUrl: getTaphoacloudConfig(env).baseUrl
        }, 200, origin);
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
        return await handleShouldcareWebhookStrict(request, env, ctx, origin);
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

      if (url.pathname.startsWith("/api/premium/") || url.pathname === "/api/orders/premium") {
        const premRes = await handlePremiumRoutes(request, env, url, origin);
        if (premRes) return premRes;
      }

      if (url.pathname.startsWith("/api/vsphone/") || url.pathname === "/api/orders/vsphone") {
        const vspRes = await handleVsphoneRoutes(request, env, url, origin);
        if (vspRes) return vspRes;
      }

      if (!env.SHOULDCARE_API_KEY) {
        return jsonRes({ status: false, message: "Thiếu SHOULDCARE_API_KEY" }, 500, origin);
      }

      if (url.pathname.startsWith("/api/roblox/")) {
        const res = await handleRobloxRoutes(request, env, url, origin);
        if (res) return res;
      }

      if (url.pathname === "/api/orders" || url.pathname.startsWith("/api/orders/")) {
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
