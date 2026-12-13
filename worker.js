const SOURCE1_BASE_URL = "https://atlantiscmnt.com/api/robux/v1";
const DEFAULT_SOURCE1_API_KEY = "atls_gzHlOVTORkL8DkLY70JVdcLcczbSPDP9nvNhHfbI";

const SOURCE2_BASE_URL = "https://shopshouldcare.com/api/v1";
const DEFAULT_SOURCE2_API_KEY = "shouldcare_pmrhv9ZZV7t38VcuzB2br6DtH0lVzNH0TtpD";
const API_BASE = SOURCE2_BASE_URL;

const MIN_INSTANT_ROBUX = 65;
const MIN_120H_ROBUX = 70;
const MIN_PLUS_ROBUX = MIN_INSTANT_ROBUX;

const DEFAULT_APIBANK_TOKEN = "v3_DOlrLEJWU7eN6pg43Z3n4dx0tU0iZB4BwAcxvZocLUc1bWjlW8gKV6wQGg63Fyyt";
const DEFAULT_APIBANK_HISTORY_URL = "https://apibank.com.vn/v3/mbbank/transhistory/v3_DOlrLEJWU7eN6pg43Z3n4dx0tU0iZB4BwAcxvZocLUc1bWjlW8gKV6wQGg63Fyyt";
const DEFAULT_SEPAY_API_KEY = "S268HCLGDTNUDMYIFVVXKQOO7YTQAHWPI0QKBK40JPEL9TIVGF3PANDHB3ZU1ZFW";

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

function getSource1ApiKey(env) {
  return String(
    (env && (env.ATLANTIS_API_KEY || env.SOURCE1_API_KEY || env.SOURCE_1_API_KEY)) ||
    DEFAULT_SOURCE1_API_KEY ||
    ""
  ).trim();
}

function getSource1BaseUrl(env) {
  return String(
    (env && (env.ATLANTIS_BASE_URL || env.SOURCE1_BASE_URL)) ||
    SOURCE1_BASE_URL
  ).trim().replace(/\/+$/, "");
}

function getSource2ApiKey(env) {
  return String(
    (env && (env.SHOULDCARE_API_KEY || env.SOURCE2_API_KEY || env.SOURCE_2_API_KEY)) ||
    DEFAULT_SOURCE2_API_KEY ||
    ""
  ).trim();
}

function getSource2BaseUrl(env) {
  return String(
    (env && (env.SHOULDCARE_BASE_URL || env.SOURCE2_BASE_URL)) ||
    SOURCE2_BASE_URL
  ).trim().replace(/\/+$/, "");
}

function resolveRequestedSource(bodyOrUrl) {
  const raw = String(
    (bodyOrUrl && typeof bodyOrUrl === "object"
      ? (bodyOrUrl.source || bodyOrUrl.provider || bodyOrUrl.supplier || bodyOrUrl.api_source || "")
      : bodyOrUrl) || ""
  ).toLowerCase().trim();

  if (["2", "source2", "source_2", "shouldcare", "shopshouldcare"].includes(raw)) {
    return "source2";
  }
  if (["1", "source1", "source_1", "atlantis", "atlantiscmnt"].includes(raw)) {
    return "source1";
  }
  return "auto";
}

async function callUpstreamHttp(baseUrl, apiKey, path, { method = "GET", body = null, idempotencyKey = null, sourceLabel = "upstream" } = {}) {
  try {
    const headers = {
      "Authorization": `Bearer ${apiKey}`,
      "Accept": "application/json"
    };
    if (body !== null) {
      headers["Content-Type"] = "application/json";
    }
    if (idempotencyKey) {
      headers["Idempotency-Key"] = String(idempotencyKey);
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);

    let res;
    try {
      res = await fetch(`${baseUrl}/${String(path || "").replace(/^\/+/, "")}`, {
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
      return { ok: res.ok, status: res.status, source: sourceLabel, data: JSON.parse(text) };
    } catch {
      return {
        ok: res.ok,
        status: res.status,
        source: sourceLabel,
        data: { status: res.ok, message: text || "Phản hồi không phải JSON", raw: text }
      };
    }
  } catch (err) {
    const isTimeout = err && err.name === "AbortError";
    return {
      ok: false,
      status: isTimeout ? 504 : 502,
      timeout: isTimeout,
      source: sourceLabel,
      data: {
        status: false,
        timeout: isTimeout,
        message: isTimeout
          ? `[${sourceLabel}] Nhà cung cấp phản hồi chậm (timeout)`
          : `[${sourceLabel}] Không kết nối được tới nhà cung cấp (${err && err.message ? err.message : "network error"})`
      }
    };
  }
}

async function callSource1(env, path, opts = {}) {
  const key = getSource1ApiKey(env);
  if (!key) {
    return { ok: false, status: 500, source: "source1", data: { status: false, message: "Thiếu API key nguồn 1 (Atlantis)" } };
  }
  return await callUpstreamHttp(getSource1BaseUrl(env), key, path, { ...opts, sourceLabel: "source1" });
}

async function callSource2(env, path, opts = {}) {
  const key = getSource2ApiKey(env);
  if (!key) {
    return { ok: false, status: 500, source: "source2", data: { status: false, message: "Thiếu SHOULDCARE_API_KEY nguồn 2" } };
  }
  return await callUpstreamHttp(getSource2BaseUrl(env), key, path, { ...opts, sourceLabel: "source2" });
}

function isUpstreamOrderAccepted(resObj) {
  if (!resObj || !resObj.ok) return false;
  const d = resObj.data && typeof resObj.data === "object" ? resObj.data : {};
  const inner = d.data && typeof d.data === "object" ? d.data : {};
  if (d.accepted === false || inner.accepted === false || d.success === false || inner.success === false || d.status === false || inner.status === false) {
    return false;
  }
  const st = String(inner.status || d.status || "").toLowerCase().trim();
  if (["rejected", "reject", "declined", "cancelled", "canceled", "failed", "fail", "error", "refunded"].includes(st)) {
    return false;
  }
  return Boolean(
    d.accepted === true ||
    inner.accepted === true ||
    d.success === true ||
    inner.success === true ||
    d.status === true ||
    inner.status === true ||
    d.order_code ||
    d.orderId ||
    d.id ||
    inner.order_code ||
    inner.orderId ||
    inner.id ||
    ["accepted", "accept", "completed", "done", "success", "processing", "pending", "in_progress", "queued"].includes(st)
  );
}

async function extractAtlantisDefaultRate(env, pkgType = "plus") {
  try {
    const r = await callSource1(env, "/rates");
    if (!r.ok || !r.data) return 0;
    const d = r.data.data && typeof r.data.data === "object" ? r.data.data : r.data;
    const candidates = pkgType === "120h"
      ? [d.gamepass_rate, d.rate_120h, d.rate120h, d.robux_120h_rate, d.rate, d.default_rate]
      : [d.plus_rate, d.rate_plus, d.instant_rate, d.gamepass_rate, d.rate, d.default_rate];
    for (const c of candidates) {
      const n = Number(c);
      if (Number.isFinite(n) && n > 0) return n;
    }
  } catch {}
  return 0;
}

async function pickAvailablePlusRate(env, robuxAmount = 0, explicitRate = 0) {
  const reqRobux = Math.max(0, Math.round(Number(robuxAmount || 0)));
  const expRate = Number(explicitRate || 0);

  const extractRatesFromPayload = (payload) => {
    const out = [];
    const root = payload && typeof payload === "object" ? payload : {};
    const d = root.data && typeof root.data === "object" ? root.data : root;
    const listCandidates = [
      d.rates, d.rate_list, d.rateList, d.tiers, d.packages, d.stocks, d.stock_list, d.items, d.list,
      root.rates, root.rate_list, root.rateList, root.tiers, root.packages, root.stocks, root.items,
      Array.isArray(d) ? d : null
    ];

    for (const cand of listCandidates) {
      if (!Array.isArray(cand)) continue;
      for (const item of cand) {
        if (!item || typeof item !== "object") continue;
        const rVal = Number(item.rate ?? item.plus_rate ?? item.rate_plus ?? item.price_rate ?? item.value ?? 0);
        const stockVal = Number(
          item.stock ?? item.robux_stock ?? item.robuxStock ?? item.available ??
          item.available_robux ?? item.remaining ?? item.quantity ?? item.qty ?? 1
        );
        const enabled = item.available === false || item.enabled === false || item.active === false ? false : true;
        if (enabled && Number.isFinite(rVal) && rVal > 0 && Number.isFinite(stockVal) && stockVal > 0) {
          out.push({ rate: rVal, stock: stockVal });
        }
      }
    }

    if (!out.length && d && typeof d === "object") {
      for (const [k, v] of Object.entries(d)) {
        const numKey = Number(k);
        if (Number.isFinite(numKey) && numKey > 0) {
          if (typeof v === "number" && v > 0) {
            out.push({ rate: numKey, stock: v });
          } else if (v && typeof v === "object") {
            const st = Number(v.stock ?? v.robux ?? v.available ?? v.quantity ?? 1);
            const rSub = Number(v.rate ?? numKey);
            if (rSub > 0 && st > 0) out.push({ rate: rSub, stock: st });
          }
        }
      }
    }

    return out;
  };

  let candidates = [];
  for (const path of ["/plus/stock", "/stock/detailed"]) {
    try {
      const res = await callSource1(env, path);
      if (res && res.ok && res.data) {
        candidates = extractRatesFromPayload(res.data);
        if (candidates.length > 0) break;
      }
    } catch {}
  }

  if (candidates.length > 0) {
    const enoughStock = reqRobux > 0 ? candidates.filter((c) => c.stock >= reqRobux) : candidates;
    const pool = enoughStock.length > 0 ? enoughStock : candidates;

    if (Number.isFinite(expRate) && expRate > 0) {
      const exactOrClosest = [...pool].sort((a, b) => Math.abs(a.rate - expRate) - Math.abs(b.rate - expRate));
      return exactOrClosest[0].rate;
    }

    const sortedCheap = [...pool].sort((a, b) => a.rate - b.rate);
    return sortedCheap[0].rate;
  }

  return 0;
}

async function createOrderViaSource1(env, orderSpec, idempotencyKey) {
  const isPlusPkg = String(orderSpec.pkgType || "").toLowerCase() === "plus";
  const robuxAmt = Math.round(Number(orderSpec.robuxAmount || 0));
  let rate = 0;

  if (isPlusPkg) {
    rate = await pickAvailablePlusRate(env, robuxAmt, Number(orderSpec.rate || 0));
    if (!(Number.isFinite(rate) && rate > 0)) {
      rate = await extractAtlantisDefaultRate(env, "plus");
    }
  } else {
    rate = Number(orderSpec.rate || 0);
    if (!(Number.isFinite(rate) && rate > 0)) {
      rate = await extractAtlantisDefaultRate(env, orderSpec.pkgType);
    }
  }

  const payload = {
    robloxUsername: String(orderSpec.robloxUsername || "").trim(),
    robuxAmount: robuxAmt
  };
  if (rate > 0) {
    payload.rate = rate;
  }
  if (orderSpec.gamepassId) {
    payload.gamepassId = Number(orderSpec.gamepassId);
  }
  if (orderSpec.placeId) {
    payload.placeId = Number(orderSpec.placeId);
  }
  if (orderSpec.type === "group") {
    payload.type = "group";
  }
  if (orderSpec.isPreOrder) {
    payload.isPreOrder = true;
  }

  if (isPlusPkg) {
    const plusPayload = {
      ...payload,
      pkgType: "plus",
      packageType: "plus",
      deliveryType: "instant",
      mode: String(orderSpec.mode || "auto")
    };
    const plusRes = await callSource1(env, "/plus/orders", {
      method: "POST",
      body: plusPayload,
      idempotencyKey
    });
    if (plusRes.ok || (plusRes.status !== 404 && plusRes.status !== 405)) {
      return plusRes;
    }
    return await callSource1(env, "/orders", {
      method: "POST",
      body: plusPayload,
      idempotencyKey
    });
  }

  return await callSource1(env, "/orders", {
    method: "POST",
    body: payload,
    idempotencyKey
  });
}

async function createOrderViaSource2(env, orderSpec, idempotencyKey) {
  if (orderSpec.pkgType === "120h" && orderSpec.gamepassId) {
    const p2 = {
      gamepass_id: Number(orderSpec.gamepassId),
      robux_amount: Math.round(Number(orderSpec.robuxAmount || 0))
    };
    if (orderSpec.robloxUsername) p2.username = String(orderSpec.robloxUsername).trim();
    if (orderSpec.placeId) p2.place_id = Number(orderSpec.placeId || orderSpec.place_id);
    return await callSource2(env, "/orders/robux-120h", {
      method: "POST",
      body: p2,
      idempotencyKey
    });
  }

  const p2 = {
    username: String(orderSpec.robloxUsername || "").trim(),
    robux_amount: Math.round(Number(orderSpec.robuxAmount || 0)),
    mode: String(orderSpec.mode || "auto")
  };
  if (orderSpec.note) p2.note = String(orderSpec.note);
  return await callSource2(env, "/orders/robux-plus", {
    method: "POST",
    body: p2,
    idempotencyKey
  });
}

function extractPartnerCodeFromUpstream(resObj) {
  const d = resObj && resObj.data && typeof resObj.data === "object" ? resObj.data : {};
  const inner = d.data && typeof d.data === "object" ? d.data : {};
  const ord = (d.order && typeof d.order === "object" ? d.order : null) ||
              (inner.order && typeof inner.order === "object" ? inner.order : null) || {};
  return String(
    inner.order_code || inner.orderId || inner.id ||
    ord.order_code || ord.orderId || ord.id ||
    d.order_code || d.orderId || d.id || ""
  ).trim();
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

async function ensureOrdersAndCardsTables(env) {
  if (!hasDb(env)) return;
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_code TEXT NOT NULL UNIQUE,
      web_username TEXT,
      roblox_username TEXT,
      package_type TEXT,
      mode TEXT,
      robux_amount INTEGER NOT NULL DEFAULT 0,
      amount INTEGER NOT NULL DEFAULT 0,
      gamepass_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      note TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT
    )
  `).run();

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

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function generateSaltHex(len = 16) {
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  return bytesToHex(arr);
}

async function sha256Hex(text) {
  const data = new TextEncoder().encode(String(text));
  const digest = await crypto.subtle.digest("SHA-256", data);
  return bytesToHex(new Uint8Array(digest));
}

async function hashPasswordWithSalt(password, salt) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    enc.encode(String(password)),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: enc.encode(String(salt)),
      iterations: 100000,
      hash: "SHA-256"
    },
    keyMaterial,
    256
  );
  return bytesToHex(new Uint8Array(derived));
}

async function verifyUserPassword(userRec, plainPassword) {
  if (!userRec) return false;
  const pwd = String(plainPassword || "");
  const storedHash = String(userRec.password_hash || "").trim();
  const salt = String(userRec.password_salt || "").trim();

  if (!storedHash) return false;

  if (salt) {
    try {
      const pbkdf2Hash = await hashPasswordWithSalt(pwd, salt);
      if (pbkdf2Hash === storedHash) return true;
    } catch {}

    try {
      const s1 = await sha256Hex(`${salt}:${pwd}`);
      const s2 = await sha256Hex(`${salt}${pwd}`);
      const s3 = await sha256Hex(`${pwd}${salt}`);
      if (storedHash === s1 || storedHash === s2 || storedHash === s3) return true;
    } catch {}
  }

  try {
    const rawSha = await sha256Hex(pwd);
    if (storedHash === rawSha) return true;
  } catch {}

  if (storedHash === pwd) return true;

  return false;
}

function sanitizePublicUser(userRec) {
  if (!userRec) return null;
  const bal = Math.max(0, Math.round(Number(userRec.balance || 0)));
  const dep = Math.max(0, Math.round(Number(userRec.total_deposited || 0)));
  return {
    id: userRec.id ?? null,
    username: userRec.username,
    email: userRec.email || "",
    balance: bal,
    balance_text: `${bal.toLocaleString("vi-VN")} VNĐ`,
    total_deposited: dep,
    created_at: userRec.created_at || "",
    updated_at: userRec.updated_at || ""
  };
}

async function createSessionForUser(env, userRec) {
  const token = `miy_${generateSaltHex(24)}`;
  const now = new Date();
  const expires = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  const sessionObj = {
    token,
    username: userRec.username,
    email: userRec.email || "",
    created_at: now.toISOString(),
    expires_at: expires.toISOString()
  };

  if (hasDb(env)) {
    try {
      await ensureAuthTables(env);
      await env.DB.prepare(
        `INSERT OR REPLACE INTO user_sessions (token, username, email, created_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5)`
      ).bind(
        sessionObj.token,
        sessionObj.username,
        sessionObj.email || null,
        sessionObj.created_at,
        sessionObj.expires_at
      ).run();
    } catch {}
  }

  if (hasKv(env)) {
    try {
      await env.KV.put(`sess:${token}`, JSON.stringify(sessionObj), {
        expirationTtl: 30 * 24 * 60 * 60
      });
    } catch {}
  }

  getMemoryAuthStore().sessions.set(token, sessionObj);
  return sessionObj;
}

function extractSessionTokenFromRequest(request, body = null, url = null) {
  const authHeader = (request.headers.get("Authorization") || "").trim();
  const m = authHeader.match(/^(?:Bearer|Token)\s+(.+)$/i);
  if (m && m[1]) return m[1].trim();
  if (authHeader && !authHeader.includes(" ")) return authHeader;

  const hTok = (
    request.headers.get("X-Auth-Token") ||
    request.headers.get("X-Token") ||
    ""
  ).trim();
  if (hTok) return hTok;

  if (body && typeof body === "object") {
    const bTok = String(body.token || body.auth_token || body.session_token || "").trim();
    if (bTok) return bTok;
  }

  if (url) {
    const qTok = (url.searchParams.get("token") || url.searchParams.get("auth_token") || "").trim();
    if (qTok) return qTok;
  }

  return "";
}

async function resolveSessionUser(env, token) {
  const cleanTok = String(token || "").trim();
  if (!cleanTok) return null;

  let sess = null;

  if (hasDb(env)) {
    try {
      await ensureAuthTables(env);
      sess = await env.DB.prepare(
        "SELECT token, username, email, created_at, expires_at FROM user_sessions WHERE token = ?1 LIMIT 1"
      ).bind(cleanTok).first();
    } catch {}
  }

  if (!sess && hasKv(env)) {
    try {
      sess = await env.KV.get(`sess:${cleanTok}`, "json");
    } catch {}
  }

  if (!sess) {
    sess = getMemoryAuthStore().sessions.get(cleanTok) || null;
  }

  if (!sess || !sess.username) return null;

  if (sess.expires_at && new Date(sess.expires_at).getTime() < Date.now()) {
    await deleteSessionToken(env, cleanTok);
    return null;
  }

  const user = await findUserByIdentifier(env, sess.username);
  if (!user) return null;
  return { session: sess, user };
}

async function deleteSessionToken(env, token) {
  const cleanTok = String(token || "").trim();
  if (!cleanTok) return;

  if (hasDb(env)) {
    try {
      await ensureAuthTables(env);
      await env.DB.prepare("DELETE FROM user_sessions WHERE token = ?1").bind(cleanTok).run();
    } catch {}
  }

  if (hasKv(env)) {
    try {
      await env.KV.delete(`sess:${cleanTok}`);
    } catch {}
  }

  getMemoryAuthStore().sessions.delete(cleanTok);
}

async function getWalletHistoryForUser(env, username, limit = 50) {
  const cleanU = String(username || "").replace(/^@+/, "").trim();
  if (!cleanU) return [];
  const lower = cleanU.toLowerCase();

  if (hasDb(env)) {
    try {
      await ensureAuthTables(env);
      const res = await env.DB.prepare(
        `SELECT id, username, delta, balance_after, kind, note, ref_code, created_at
         FROM wallet_transactions WHERE lower(username) = ?1 ORDER BY id DESC LIMIT ?2`
      ).bind(lower, Math.min(200, Math.max(1, Number(limit) || 50))).all();
      if (res.results && res.results.length) return res.results;
    } catch {}
  }

  if (hasKv(env)) {
    try {
      const list = await env.KV.get(`wtx:${lower}`, "json");
      if (Array.isArray(list)) return list.slice(0, limit);
    } catch {}
  }

  if (globalThis.__miyanoWalletTx && globalThis.__miyanoWalletTx.has(lower)) {
    return (globalThis.__miyanoWalletTx.get(lower) || []).slice(0, limit);
  }

  return [];
}

async function handleAuthRoutes(request, env, url, origin) {
  const p = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();

  if (
    (p === "/api/auth/register" ||
     p === "/api/register" ||
     p === "/api/users/register" ||
     p === "/api/user/register" ||
     p === "/api/auth/signup" ||
     p === "/api/signup") &&
    method === "POST"
  ) {
    const body = (await readJsonBody(request)) || {};
    const rawUsername = String(body.username || body.user || body.account || "").replace(/^@+/, "").trim();
    const rawEmail = String(body.email || body.mail || "").trim().toLowerCase();
    const password = String(body.password || body.pass || "");
    const confirmPassword = body.confirm_password ?? body.confirmPassword ?? body.re_password ?? body.repassword;

    if (!rawUsername) {
      return jsonRes({ status: false, success: false, message: "Vui lòng nhập tên tài khoản" }, 400, origin);
    }
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(rawUsername)) {
      return jsonRes({
        status: false,
        success: false,
        message: "Tên tài khoản từ 3–32 ký tự (chỉ gồm chữ, số, _, ., -)"
      }, 400, origin);
    }
    if (rawEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
      return jsonRes({ status: false, success: false, message: "Địa chỉ Gmail/Email không hợp lệ" }, 400, origin);
    }
    if (password.length < 6) {
      return jsonRes({ status: false, success: false, message: "Mật khẩu phải có ít nhất 6 ký tự" }, 400, origin);
    }
    if (confirmPassword !== undefined && String(confirmPassword) !== password) {
      return jsonRes({ status: false, success: false, message: "Mật khẩu nhập lại không khớp" }, 400, origin);
    }

    const existingUser = await findUserByIdentifier(env, rawUsername);
    if (existingUser) {
      return jsonRes({ status: false, success: false, message: "Tên tài khoản đã tồn tại, vui lòng chọn tên khác" }, 409, origin);
    }
    if (rawEmail) {
      const existingEmail = await findUserByIdentifier(env, rawEmail);
      if (existingEmail) {
        return jsonRes({ status: false, success: false, message: "Gmail này đã được đăng ký cho tài khoản khác" }, 409, origin);
      }
    }

    const salt = generateSaltHex(16);
    const passwordHash = await hashPasswordWithSalt(password, salt);
    const now = new Date().toISOString();

    const newUser = {
      username: rawUsername,
      email: rawEmail || "",
      password_hash: passwordHash,
      password_salt: salt,
      balance: 0,
      total_deposited: 0,
      created_at: now,
      updated_at: now
    };

    await saveUserRecord(env, newUser, false);
    const savedUser = (await findUserByIdentifier(env, rawUsername)) || newUser;
    const session = await createSessionForUser(env, savedUser);
    const pubUser = sanitizePublicUser(savedUser);

    return jsonRes({
      status: true,
      success: true,
      message: `Đăng ký thành công! Chào mừng @${pubUser.username}`,
      token: session.token,
      auth_token: session.token,
      expires_at: session.expires_at,
      user: pubUser,
      account: pubUser,
      data: {
        token: session.token,
        user: pubUser
      }
    }, 200, origin);
  }

  if (
    (p === "/api/auth/login" ||
     p === "/api/login" ||
     p === "/api/users/login" ||
     p === "/api/user/login" ||
     p === "/api/auth/signin" ||
     p === "/api/signin") &&
    method === "POST"
  ) {
    const body = (await readJsonBody(request)) || {};
    const identifier = String(
      body.identifier || body.username || body.email || body.login || body.account || body.user || ""
    ).replace(/^@+/, "").trim();
    const password = String(body.password || body.pass || "");

    if (!identifier || !password) {
      return jsonRes({
        status: false,
        success: false,
        message: "Vui lòng nhập đầy đủ tên tài khoản (hoặc Gmail) và mật khẩu"
      }, 400, origin);
    }

    const user = await findUserByIdentifier(env, identifier);
    if (!user) {
      return jsonRes({
        status: false,
        success: false,
        message: "Tài khoản hoặc Gmail chưa được đăng ký"
      }, 401, origin);
    }

    const validPwd = await verifyUserPassword(user, password);
    if (!validPwd) {
      return jsonRes({
        status: false,
        success: false,
        message: "Mật khẩu không chính xác"
      }, 401, origin);
    }

    const session = await createSessionForUser(env, user);
    const pubUser = sanitizePublicUser(user);

    return jsonRes({
      status: true,
      success: true,
      message: `Đăng nhập thành công! Xin chào @${pubUser.username}`,
      token: session.token,
      auth_token: session.token,
      expires_at: session.expires_at,
      user: pubUser,
      account: pubUser,
      data: {
        token: session.token,
        user: pubUser
      }
    }, 200, origin);
  }

  if (
    (p === "/api/auth/me" ||
     p === "/api/me" ||
     p === "/api/user/me" ||
     p === "/api/users/me" ||
     p === "/api/auth/session" ||
     p === "/api/auth/profile" ||
     p === "/api/user/profile" ||
     p === "/api/wallet/balance") &&
    (method === "GET" || method === "POST")
  ) {
    const body = method === "POST" ? ((await readJsonBody(request)) || {}) : null;
    const token = extractSessionTokenFromRequest(request, body, url);

    let resolved = token ? await resolveSessionUser(env, token) : null;
    let user = resolved ? resolved.user : null;

    if (!user) {
      const qUser = String(
        (body && (body.username || body.identifier)) ||
        url.searchParams.get("username") ||
        url.searchParams.get("identifier") ||
        ""
      ).replace(/^@+/, "").trim();
      if (qUser) {
        user = await findUserByIdentifier(env, qUser);
      }
    }

    if (!user) {
      return jsonRes({
        status: false,
        success: false,
        message: "Phiên đăng nhập đã hết hạn hoặc chưa đăng nhập"
      }, 401, origin);
    }

    const pubUser = sanitizePublicUser(user);
    return jsonRes({
      status: true,
      success: true,
      username: pubUser.username,
      balance: pubUser.balance,
      total_deposited: pubUser.total_deposited,
      user: pubUser,
      account: pubUser,
      data: pubUser
    }, 200, origin);
  }

  if (
    (p === "/api/wallet/transactions" ||
     p === "/api/wallet/history" ||
     p === "/api/auth/transactions" ||
     p === "/api/topup/history") &&
    method === "GET"
  ) {
    const token = extractSessionTokenFromRequest(request, null, url);
    const resolved = token ? await resolveSessionUser(env, token) : null;
    const targetUsername = resolved
      ? resolved.user.username
      : String(url.searchParams.get("username") || "").replace(/^@+/, "").trim();

    if (!targetUsername) {
      return jsonRes({ status: false, success: false, message: "Thiếu thông tin tài khoản" }, 400, origin);
    }

    const limit = Number(url.searchParams.get("limit") || 50);
    const txs = await getWalletHistoryForUser(env, targetUsername, limit);
    return jsonRes({
      status: true,
      success: true,
      username: targetUsername,
      transactions: txs,
      data: txs
    }, 200, origin);
  }

  if (
    (p === "/api/auth/change-password" || p === "/api/user/change-password") &&
    method === "POST"
  ) {
    const body = (await readJsonBody(request)) || {};
    const token = extractSessionTokenFromRequest(request, body, url);
    const resolved = token ? await resolveSessionUser(env, token) : null;
    const identifier = resolved
      ? resolved.user.username
      : String(body.username || body.identifier || "").replace(/^@+/, "").trim();

    if (!identifier) {
      return jsonRes({ status: false, success: false, message: "Bạn chưa đăng nhập" }, 401, origin);
    }

    const user = resolved ? resolved.user : await findUserByIdentifier(env, identifier);
    if (!user) {
      return jsonRes({ status: false, success: false, message: "Không tìm thấy tài khoản" }, 404, origin);
    }

    const oldPwd = String(body.old_password || body.oldPassword || body.current_password || "");
    const newPwd = String(body.new_password || body.newPassword || body.password || "");

    if (!oldPwd || newPwd.length < 6) {
      return jsonRes({
        status: false,
        success: false,
        message: "Vui lòng nhập mật khẩu cũ và mật khẩu mới tối thiểu 6 ký tự"
      }, 400, origin);
    }

    const validOld = await verifyUserPassword(user, oldPwd);
    if (!validOld) {
      return jsonRes({ status: false, success: false, message: "Mật khẩu hiện tại không đúng" }, 401, origin);
    }

    const newSalt = generateSaltHex(16);
    const newHash = await hashPasswordWithSalt(newPwd, newSalt);
    await saveUserRecord(env, {
      ...user,
      password_hash: newHash,
      password_salt: newSalt,
      updated_at: new Date().toISOString()
    }, true);

    return jsonRes({ status: true, success: true, message: "Đổi mật khẩu thành công" }, 200, origin);
  }

  if (
    (p === "/api/auth/logout" || p === "/api/logout" || p === "/api/user/logout") &&
    (method === "POST" || method === "GET")
  ) {
    const body = method === "POST" ? ((await readJsonBody(request)) || {}) : null;
    const token = extractSessionTokenFromRequest(request, body, url);
    if (token) {
      await deleteSessionToken(env, token);
    }
    return jsonRes({ status: true, success: true, message: "Đã đăng xuất" }, 200, origin);
  }

  return null;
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

async function createOrderRecord(env, orderInput) {
  const now = new Date().toISOString();
  const code = String(orderInput.order_code || ("ORD" + Date.now().toString().slice(-8) + Math.floor(10 + Math.random() * 89)));
  const rec = {
    order_code: code,
    web_username: String(orderInput.web_username || "").trim(),
    roblox_username: String(orderInput.roblox_username || "").trim(),
    package_type: String(orderInput.package_type || "plus").trim(),
    mode: String(orderInput.mode || "auto").trim(),
    robux_amount: Math.max(0, Math.round(Number(orderInput.robux_amount || 0))),
    amount: Math.max(0, Math.round(Number(orderInput.amount || 0))),
    gamepass_id: orderInput.gamepass_id ? String(orderInput.gamepass_id) : "",
    status: String(orderInput.status || "pending").trim(),
    note: String(orderInput.note || "").trim(),
    created_at: now,
    updated_at: now
  };

  if (hasDb(env)) {
    try {
      await ensureOrdersAndCardsTables(env);
      await env.DB.prepare(`
        INSERT INTO orders (
          order_code, web_username, roblox_username, package_type, mode,
          robux_amount, amount, gamepass_id, status, note, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
      `).bind(
        rec.order_code, rec.web_username || null, rec.roblox_username || null,
        rec.package_type, rec.mode, rec.robux_amount, rec.amount,
        rec.gamepass_id || null, rec.status, rec.note || null, rec.created_at, rec.updated_at
      ).run();
    } catch {}
  }

  if (hasKv(env)) {
    try {
      const list = (await env.KV.get("orders:list", "json")) || [];
      list.unshift(rec);
      await env.KV.put("orders:list", JSON.stringify(list.slice(0, 300)));
    } catch {}
  }

  const memOrders = getMemoryOrdersStore();
  memOrders.unshift(rec);
  if (memOrders.length > 300) memOrders.length = 300;
  return rec;
}

function normalizeAnyOrderRow(r, idx = 0) {
  if (!r || typeof r !== "object") return null;
  const code = String(
    r.order_code || r.code || r.orderCode || r.id || r.order_id || ("ORD_OLD_" + (idx + 1))
  ).trim();
  const webUser = String(
    r.web_username || r.username || r.user || r.account || r.buyer || ""
  ).replace(/^@+/, "").trim();
  const robloxUser = String(
    r.roblox_username || r.roblox || r.target_username || r.ign || webUser || ""
  ).replace(/^@+/, "").trim();
  const robux = Math.max(0, Math.round(Number(r.robux_amount ?? r.robux ?? r.quantity ?? r.qty ?? 0) || 0));
  const amount = Math.max(0, Math.round(Number(r.amount ?? r.total_amount ?? r.price ?? r.money ?? 0) || 0));
  const pkgType = String(r.package_type || r.package || r.type || "plus").trim();
  const mode = String(r.mode || (pkgType === "120h" ? "120h" : "auto")).trim();
  const status = String(r.status || r.state || "pending").trim();
  const note = String(r.note || r.reason || r.message || "").trim();
  const createdAt = String(r.created_at || r.createdAt || r.time || r.date || "").trim();
  const updatedAt = String(r.updated_at || r.updatedAt || createdAt).trim();

  return {
    id: r.id ?? (idx + 1),
    order_code: code,
    web_username: webUser,
    roblox_username: robloxUser,
    package_type: pkgType,
    mode,
    robux_amount: robux,
    amount,
    gamepass_id: r.gamepass_id ? String(r.gamepass_id) : "",
    status,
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
    const key = String(norm.order_code || norm.id).toLowerCase();
    if (!byKey.has(key)) {
      byKey.set(key, norm);
    } else {
      const existing = byKey.get(key);
      byKey.set(key, {
        ...existing,
        web_username: existing.web_username || norm.web_username,
        roblox_username: existing.roblox_username || norm.roblox_username,
        robux_amount: existing.robux_amount || norm.robux_amount,
        amount: existing.amount || norm.amount,
        created_at: existing.created_at || norm.created_at
      });
    }
  };

  if (hasDb(env)) {
    try {
      await ensureOrdersAndCardsTables(env);
      const res = await env.DB.prepare(
        `SELECT * FROM orders ORDER BY id DESC LIMIT ?1`
      ).bind(maxItems).all();
      (res.results || []).forEach((r, i) => addOrder(r, i));
    } catch {}

    const altOrderTables = ["shop_orders", "robux_orders", "order_history", "user_orders"];
    for (const tbl of altOrderTables) {
      try {
        const res = await env.DB.prepare(`SELECT * FROM ${tbl} ORDER BY rowid DESC LIMIT ?1`).bind(maxItems).all();
        (res.results || []).forEach((r, i) => addOrder(r, i));
      } catch {}
    }
  }

  if (hasKv(env)) {
    const kvKeys = ["orders:list", "orders", "orders_all", "order_history"];
    for (const k of kvKeys) {
      try {
        const kvVal = await env.KV.get(k, "json");
        if (Array.isArray(kvVal)) {
          kvVal.forEach((r, i) => addOrder(r, i));
        } else if (kvVal && typeof kvVal === "object") {
          for (const [subK, subV] of Object.entries(kvVal)) {
            if (subV && typeof subV === "object") {
              addOrder({ order_code: subK, ...subV }, 0);
            }
          }
        }
      } catch {}
    }

    try {
      if (typeof env.KV.list === "function") {
        const listed = await env.KV.list({ prefix: "order:" });
        for (const item of (listed.keys || [])) {
          try {
            const val = await env.KV.get(item.name, "json");
            if (val && typeof val === "object") {
              addOrder({ order_code: item.name.replace(/^order:/, ""), ...val }, 0);
            }
          } catch {}
        }
      }
    } catch {}
  }

  getMemoryOrdersStore().forEach((r, i) => addOrder(r, i));

  return Array.from(byKey.values()).slice(0, maxItems);
}

async function updateOrderStatus(env, orderCode, nextStatus, note = "") {
  const cleanCode = String(orderCode || "").trim();
  const cleanStatus = String(nextStatus || "").trim();
  const now = new Date().toISOString();
  let updated = null;

  if (hasDb(env)) {
    try {
      await ensureOrdersAndCardsTables(env);
      await env.DB.prepare(
        `UPDATE orders SET status = ?1, note = CASE WHEN ?2 != '' THEN ?2 ELSE note END, updated_at = ?3 WHERE order_code = ?4`
      ).bind(cleanStatus, String(note || ""), now, cleanCode).run();
      updated = await env.DB.prepare(
        `SELECT id, order_code, web_username, roblox_username, package_type, mode,
                robux_amount, amount, gamepass_id, status, note, created_at, updated_at
         FROM orders WHERE order_code = ?1 LIMIT 1`
      ).bind(cleanCode).first();
    } catch {}
  }

  if (hasKv(env)) {
    try {
      const list = (await env.KV.get("orders:list", "json")) || [];
      for (const item of list) {
        if (item && String(item.order_code) === cleanCode) {
          item.status = cleanStatus;
          if (note) item.note = String(note);
          item.updated_at = now;
          updated = updated || item;
        }
      }
      await env.KV.put("orders:list", JSON.stringify(list));
    } catch {}
  }

  for (const item of getMemoryOrdersStore()) {
    if (item && String(item.order_code) === cleanCode) {
      item.status = cleanStatus;
      if (note) item.note = String(note);
      item.updated_at = now;
      updated = updated || item;
    }
  }

  return updated;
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
      await ensureOrdersAndCardsTables(env);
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
      await ensureOrdersAndCardsTables(env);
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
      await ensureOrdersAndCardsTables(env);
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

function verifyAtlantisWebhookAuth(request, env, bodyJson, rawBody) {
  const secret = String((env && (env.WEBHOOK_SECRET || env.ATLANTIS_WEBHOOK_SECRET)) || "").trim();
  if (!secret) return true;

  const hSecret = (
    request.headers.get("X-Webhook-Secret") ||
    request.headers.get("X-Signature") ||
    request.headers.get("X-Atlantis-Signature") ||
    ""
  ).trim();
  const authHeader = (request.headers.get("Authorization") || "").trim();
  const bearerMatch = authHeader.match(/^(?:Bearer|Token)\s+(.+)$/i);
  const bearer = bearerMatch ? bearerMatch[1].trim() : authHeader;

  if (hSecret === secret || bearer === secret) return true;
  if (bodyJson && typeof bodyJson === "object") {
    const bSec = String(bodyJson.secret || bodyJson.webhook_secret || bodyJson.token || "").trim();
    if (bSec && bSec === secret) return true;
  }

  try {
    const u = new URL(request.url);
    const qSec = (u.searchParams.get("secret") || u.searchParams.get("token") || "").trim();
    if (qSec && qSec === secret) return true;
  } catch {}

  return false;
}

function normalizeAtlantisOrderStatus(rawStatus) {
  const s = String(rawStatus || "").toLowerCase().trim();
  if (!s) return "";
  if (["completed", "complete", "done", "success", "succeeded", "delivered", "finished", "paid"].includes(s)) {
    return "completed";
  }
  if (["rejected", "reject", "declined", "cancelled", "canceled", "failed", "fail", "error", "refunded"].includes(s)) {
    return "rejected";
  }
  if (["processing", "in_progress", "in-progress", "running", "accepted", "queued", "pending"].includes(s)) {
    return s === "pending" ? "pending" : "processing";
  }
  return s;
}

async function handleAtlantisWebhook(request, env, url, origin) {
  if (request.method.toUpperCase() === "GET") {
    return jsonRes({
      status: true,
      success: true,
      provider: "atlantis",
      message: "Endpoint webhook Atlantis đang hoạt động. Vui lòng gửi POST kèm dữ liệu đơn hàng."
    }, 200, origin);
  }

  const rawBody = await request.text();
  let bodyJson = null;
  try {
    bodyJson = JSON.parse(rawBody);
  } catch {
    bodyJson = null;
  }

  if (!verifyAtlantisWebhookAuth(request, env, bodyJson, rawBody)) {
    await logWebhookToD1(env, "ATLANTIS_UNAUTHORIZED", false, rawBody);
    return jsonRes({ status: false, success: false, message: "Webhook secret không hợp lệ" }, 401, origin);
  }

  const obj = bodyJson && typeof bodyJson === "object" ? bodyJson : {};
  const inner = obj.data && typeof obj.data === "object" ? obj.data : {};
  const ord = (obj.order && typeof obj.order === "object" ? obj.order : null) ||
              (inner.order && typeof inner.order === "object" ? inner.order : null) || {};

  const orderCode = String(
    obj.order_code || obj.orderCode || obj.orderId || obj.id ||
    inner.order_code || inner.orderCode || inner.orderId || inner.id ||
    ord.order_code || ord.orderCode || ord.orderId || ord.id ||
    url.searchParams.get("order_code") || ""
  ).trim();

  const rawStatus = String(
    obj.status || obj.order_status || obj.state || obj.event ||
    inner.status || inner.order_status || inner.state ||
    ord.status || ord.state || ""
  ).trim();

  const note = String(
    obj.note || obj.message || obj.reason ||
    inner.note || inner.message || inner.reason ||
    ord.note || ord.message || ""
  ).trim();

  await logWebhookToD1(env, orderCode || "ATLANTIS_WEBHOOK", true, rawBody);

  const mappedStatus = normalizeAtlantisOrderStatus(rawStatus);
  let updatedOrder = null;
  let refundedAmount = 0;
  let walletAfter = null;

  if (orderCode && mappedStatus) {
    updatedOrder = await updateOrderStatus(env, orderCode, mappedStatus, note);

    if (
      updatedOrder &&
      mappedStatus === "rejected" &&
      updatedOrder.web_username &&
      Number(updatedOrder.amount || 0) > 0
    ) {
      const u = await findUserByIdentifier(env, updatedOrder.web_username);
      if (u) {
        const hist = await getWalletHistoryForUser(env, u.username, 30);
        const alreadyRefunded = hist.some(
          (tx) => String(tx.kind || "") === "refund" && String(tx.ref_code || "") === String(orderCode)
        );
        if (!alreadyRefunded) {
          const amt = Math.round(Number(updatedOrder.amount || 0));
          const curBal = Math.max(0, Math.round(Number(u.balance || 0)));
          walletAfter = curBal + amt;
          refundedAmount = amt;
          await saveUserRecord(env, {
            ...u,
            balance: walletAfter,
            updated_at: new Date().toISOString()
          }, true);
          await logWalletTransaction(
            env,
            u.username,
            amt,
            walletAfter,
            "refund",
            `Hoàn tiền đơn bị từ chối qua Webhook Atlantis (${orderCode})`,
            orderCode
          );
        }
      }
    }
  }

  return jsonRes({
    status: true,
    success: true,
    provider: "atlantis",
    order_code: orderCode || null,
    status_mapped: mappedStatus || null,
    refunded_amount: refundedAmount,
    ...(walletAfter !== null ? { balance: walletAfter } : {}),
    order: updatedOrder || null,
    message: updatedOrder
      ? `Đã cập nhật đơn ${orderCode} -> ${mappedStatus}`
      : "Đã nhận webhook từ Atlantis"
  }, 200, origin);
}

async function handleAtlantisSource1Routes(request, env, url, origin) {
  const p = url.pathname;
  const method = request.method.toUpperCase();

  const rawSrc = String(url.searchParams.get("source") || url.searchParams.get("provider") || "").toLowerCase().trim();
  const isSource1Param = ["1", "source1", "source_1", "atlantis", "atlantiscmnt"].includes(rawSrc);

  let subPath = "";
  if (p.startsWith("/api/atlantis/")) {
    subPath = p.replace(/^\/api\/atlantis/, "");
  } else if (p.startsWith("/api/source1/")) {
    subPath = p.replace(/^\/api\/source1/, "");
  } else if (isSource1Param) {
    const mapParamPath = {
      "/api/robux/rates": "/rates",
      "/api/partner/rates": "/rates",
      "/api/robux/stock": "/stock",
      "/api/robux/stock/detailed": "/stock/detailed",
      "/api/robux/balance": "/balance",
      "/api/roblox/user": "/roblox/user",
      "/api/roblox/avatar": "/roblox/avatar",
      "/api/roblox/gamepasses": "/gamepasses",
      "/api/orders/check-status": "/orders/check-status",
      "/api/robux/transactions": "/transactions",
      "/api/robux/plus/stock": "/plus/stock",
      "/api/robux/plus/user": "/plus/user"
    };
    if (mapParamPath[p]) {
      subPath = mapParamPath[p];
    } else if (p === "/api/robux/order-basic") {
      subPath = "/order-basic";
    } else {
      const cancelM = p.match(/^\/api\/orders\/([^/]+)\/cancel$/);
      if (cancelM) subPath = `/orders/${encodeURIComponent(decodeURIComponent(cancelM[1]))}/cancel`;
    }
  }

  if (!subPath) return null;

  const qs = new URLSearchParams(url.searchParams);
  qs.delete("source");
  qs.delete("provider");
  const queryString = qs.toString();
  const upstreamPath = `${subPath}${queryString ? `?${queryString}` : ""}`;

  let bodyJson = null;
  if (method !== "GET" && method !== "HEAD") {
    bodyJson = await readJsonBody(request);
  }

  const idemKey =
    request.headers.get("Idempotency-Key") ||
    request.headers.get("X-Idempotency-Key") ||
    (bodyJson && typeof bodyJson === "object" ? bodyJson.idempotency_key : null) ||
    (subPath === "/orders" || subPath === "/plus/orders" || subPath === "/order-basic" ? crypto.randomUUID() : null);

  const res = await callSource1(env, upstreamPath, {
    method,
    body: bodyJson,
    idempotencyKey: idemKey
  });

  return jsonRes({
    ...(res && res.data && typeof res.data === "object" ? res.data : { data: res ? res.data : null }),
    provider: "atlantis",
    source: "atlantis",
    endpoint: `${getSource1BaseUrl(env)}${upstreamPath}`
  }, res ? res.status : 502, origin);
}

async function handleMultiSourceRoutes(request, env, url, origin) {
  const p = url.pathname;
  const method = request.method.toUpperCase();

  if ((p === "/api/robux/rates" || p === "/api/partner/rates" || p === "/api/robux/stock" || p === "/api/robux/balance") && method === "GET") {
    const pref = resolveRequestedSource(url.searchParams.get("source"));
    if (pref === "source1") {
      const [r1, st1, bal1] = await Promise.all([
        callSource1(env, "/rates"),
        callSource1(env, "/stock"),
        p === "/api/robux/balance" ? callSource1(env, "/balance") : Promise.resolve(null)
      ]);
      return jsonRes({
        status: Boolean(r1.ok || st1.ok || (bal1 && bal1.ok)),
        success: Boolean(r1.ok || st1.ok || (bal1 && bal1.ok)),
        provider: "atlantis",
        source: "atlantis",
        base_url: getSource1BaseUrl(env),
        rates: r1.data,
        stock: st1.data,
        ...(bal1 ? { balance: bal1.data } : {}),
        data: p === "/api/robux/stock" ? st1.data : (bal1 ? bal1.data : r1.data)
      }, r1.ok ? 200 : (r1.status || 502), origin);
    }

    if (pref === "source2") {
      const r2 = await callSource2(env, "/partner/rates");
      return jsonRes({
        status: Boolean(r2.ok),
        success: Boolean(r2.ok),
        provider: "shouldcare",
        source: "shouldcare",
        base_url: getSource2BaseUrl(env),
        rates: r2.data,
        data: r2.data
      }, r2.ok ? 200 : (r2.status || 502), origin);
    }

    const [s1Rates, s1Stock, s2Rates] = await Promise.allSettled([
      callSource1(env, "/rates"),
      callSource1(env, "/stock"),
      callSource2(env, "/partner/rates")
    ]);
    const r1 = s1Rates.status === "fulfilled" ? s1Rates.value : null;
    const st1 = s1Stock.status === "fulfilled" ? s1Stock.value : null;
    const r2 = s2Rates.status === "fulfilled" ? s2Rates.value : null;

    return jsonRes({
      status: true,
      success: true,
      separated: true,
      atlantis: {
        provider: "atlantis",
        base_url: getSource1BaseUrl(env),
        ok: Boolean(r1 && r1.ok),
        rates: r1 ? r1.data : null,
        stock: st1 ? st1.data : null
      },
      shouldcare: {
        provider: "shouldcare",
        base_url: getSource2BaseUrl(env),
        ok: Boolean(r2 && r2.ok),
        rates: r2 ? r2.data : null
      }
    }, 200, origin);
  }

  if (
    p === "/api/roblox/user" ||
    p === "/api/roblox/gamepasses" ||
    p === "/api/roblox/avatar" ||
    p === "/api/roblox/check-plus" ||
    p === "/api/shouldcare/user" ||
    p === "/api/shouldcare/gamepasses" ||
    p === "/api/shouldcare/check-plus"
  ) {
    let bodyObj = {};
    if (method === "POST" || method === "PUT") {
      bodyObj = (await readJsonBody(request)) || {};
    }
    const username = String(
      url.searchParams.get("username") ||
      bodyObj.username ||
      bodyObj.roblox_username ||
      ""
    ).replace(/^@+/, "").trim();
    if (!username) {
      return jsonRes({ status: false, message: "Thiếu tham số username" }, 400, origin);
    }

    const placeId = url.searchParams.get("placeId") || url.searchParams.get("place_id") || bodyObj.placeId || bodyObj.place_id || "";
    const pref = resolveRequestedSource(bodyObj.source || url.searchParams.get("source"));
    const isGamepassRoute = p === "/api/roblox/gamepasses" || p === "/api/shouldcare/gamepasses";
    const isCheckPlusRoute = p === "/api/roblox/check-plus" || p === "/api/shouldcare/check-plus";
    const isUserRoute = p === "/api/roblox/user" || p === "/api/shouldcare/user";

    const extractImageUrl = (obj) => {
      if (!obj || typeof obj !== "object") return "";
      const keys = [
        "avatar_url", "avatarUrl", "imageUrl", "image_url", "iconUrl", "icon_url",
        "thumbnailUrl", "thumbnail_url", "gameIconUrl", "game_icon_url",
        "gameThumbnail", "game_thumbnail", "icon", "avatar", "thumbnail", "image"
      ];
      for (const k of keys) {
        const val = obj[k];
        if (typeof val === "string" && val.trim()) return val.trim();
        if (val && typeof val === "object") {
          const nested = val.url || val.imageUrl || val.image_url || val.src || "";
          if (typeof nested === "string" && nested.trim()) return nested.trim();
        }
      }
      return "";
    };

    const extractPrice = (gp) => {
      if (!gp || typeof gp !== "object") return 0;
      const cand =
        gp.price ??
        gp.priceInRobux ??
        gp.price_in_robux ??
        gp.cost ??
        gp.amount ??
        gp.robux ??
        (gp.priceInformation && (gp.priceInformation.defaultPriceInRobux ?? gp.priceInformation.price)) ??
        (gp.product && (gp.product.PriceInRobux ?? gp.product.priceInRobux ?? gp.product.price)) ??
        0;
      const num = Number(String(cand).replace(/[^\d.-]/g, ""));
      return Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
    };

    let resolvedUser = null;
    const resolveUserAuto = async () => {
      if (resolvedUser) return resolvedUser;
      let uid = null;
      let uname = username;
      let dname = username;
      let avUrl = "";

      try {
        const uRes = await fetch("https://users.roblox.com/v1/usernames/users", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ usernames: [username], excludeBannedUsers: false })
        });
        if (uRes.ok) {
          const uJson = await uRes.json();
          const uHit = uJson && Array.isArray(uJson.data) ? uJson.data[0] : null;
          if (uHit && uHit.id) {
            uid = Number(uHit.id);
            uname = String(uHit.name || username).trim();
            dname = String(uHit.displayName || uname).trim();
          }
        }
      } catch {}

      if (uid) {
        try {
          const tRes = await fetch(
            `https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${uid}&size=150x150&format=Png&isCircular=false`
          );
          if (tRes.ok) {
            const tJson = await tRes.json();
            const imgItem = tJson && Array.isArray(tJson.data) ? tJson.data[0] : null;
            if (imgItem && imgItem.imageUrl) avUrl = String(imgItem.imageUrl).trim();
          }
        } catch {}
        if (!avUrl) {
          avUrl = `https://www.roblox.com/headshot-thumbnail/image?userId=${uid}&width=150&height=150&format=png`;
        }
      }

      if (!uid || !avUrl) {
        try {
          const s2Res = await callSource2(env, `/roblox/user?username=${encodeURIComponent(username)}`);
          if (s2Res && s2Res.ok && s2Res.data) {
            const dRoot = s2Res.data && typeof s2Res.data === "object" ? s2Res.data : {};
            const dSub = dRoot.data && typeof dRoot.data === "object" ? dRoot.data : dRoot;
            const s2Uid = dSub.user_id ?? dSub.userId ?? dSub.id ?? dRoot.user_id ?? dRoot.userId ?? dRoot.id ?? null;
            if (!uid && s2Uid) uid = Number(s2Uid);
            if (!uname && (dSub.username || dRoot.username)) uname = String(dSub.username || dRoot.username).trim();
            if (!dname && (dSub.display_name || dSub.displayName || dRoot.display_name || dRoot.displayName)) {
              dname = String(dSub.display_name || dSub.displayName || dRoot.display_name || dRoot.displayName).trim();
            }
            if (!avUrl) avUrl = extractImageUrl(dSub) || extractImageUrl(dRoot) || "";
          }
        } catch {}
      }

      if (!uid || !avUrl) {
        try {
          const s1Res = await callSource1(env, `/roblox/user?username=${encodeURIComponent(username)}`);
          if (s1Res && s1Res.ok && s1Res.data) {
            const dRoot = s1Res.data && typeof s1Res.data === "object" ? s1Res.data : {};
            const dSub = dRoot.data && typeof dRoot.data === "object" ? dRoot.data : dRoot;
            const s1Uid = dSub.user_id ?? dSub.userId ?? dSub.id ?? dRoot.user_id ?? dRoot.userId ?? dRoot.id ?? null;
            if (!uid && s1Uid) uid = Number(s1Uid);
            if (!uname && (dSub.username || dRoot.username)) uname = String(dSub.username || dRoot.username).trim();
            if (!dname && (dSub.display_name || dSub.displayName || dRoot.display_name || dRoot.displayName)) {
              dname = String(dSub.display_name || dSub.displayName || dRoot.display_name || dRoot.displayName).trim();
            }
            if (!avUrl) avUrl = extractImageUrl(dSub) || extractImageUrl(dRoot) || "";
          }
        } catch {}
      }

      resolvedUser = {
        id: uid,
        userId: uid,
        user_id: uid,
        username: uname,
        displayName: dname,
        display_name: dname,
        avatarUrl: avUrl,
        avatar_url: avUrl,
        imageUrl: avUrl
      };
      return resolvedUser;
    };

    const enrichGamepassesAuto = async (rawList, uid, fallbackGameImg = "") => {
      const list = Array.isArray(rawList) ? rawList : [];
      const passIds = [];

      const normalized = list.map((gp, idx) => {
        if (!gp || typeof gp !== "object") return gp;
        const gpIdRaw = gp.gamepassId ?? gp.gamepass_id ?? gp.passId ?? gp.pass_id ?? gp.id ?? "";
        const gpIdNum = Number(String(gpIdRaw).replace(/[^\d]/g, ""));
        const gpIdStr = gpIdNum > 0 ? String(gpIdNum) : String(gpIdRaw || "").trim();
        if (gpIdNum > 0) passIds.push(gpIdNum);

        const price = extractPrice(gp);
        const afterTax = price > 0 ? Math.floor(price * 0.7) : 0;
        const directImg = extractImageUrl(gp);
        const gameImg =
          extractImageUrl(gp.game) ||
          extractImageUrl(gp.place) ||
          extractImageUrl(gp.universe) ||
          fallbackGameImg ||
          "";
        const fallbackIcon = gpIdStr
          ? `https://www.roblox.com/game-pass/icon?id=${encodeURIComponent(gpIdStr)}`
          : "";

        return {
          ...gp,
          id: gpIdNum > 0 ? gpIdNum : (gp.id ?? idx),
          gamepassId: gpIdNum > 0 ? gpIdNum : gpIdStr,
          gamepass_id: gpIdNum > 0 ? gpIdNum : gpIdStr,
          price,
          priceInRobux: price,
          price_in_robux: price,
          afterTax,
          after_tax: afterTax,
          iconUrl: directImg || gameImg || fallbackIcon,
          icon_url: directImg || gameImg || fallbackIcon,
          imageUrl: directImg || gameImg || fallbackIcon,
          image_url: directImg || gameImg || fallbackIcon,
          thumbnailUrl: directImg || gameImg || fallbackIcon,
          icon: directImg || gameImg || fallbackIcon
        };
      });

      const uniqueIds = [...new Set(passIds)].slice(0, 50);
      if (uniqueIds.length > 0) {
        const detailMap = new Map();
        await Promise.all(
          uniqueIds.map(async (pid) => {
            try {
              const detRes = await fetch(`https://apis.roblox.com/game-passes/v1/game-passes/${pid}/details`);
              if (detRes.ok) {
                const det = await detRes.json();
                const dPrice = extractPrice(det);
                detailMap.set(pid, {
                  price: dPrice,
                  name: det && det.name ? String(det.name) : ""
                });
              }
            } catch {}
          })
        );

        for (const item of normalized) {
          if (!item || typeof item !== "object") continue;
          const pid = Number(item.gamepassId || item.id || 0);
          if (pid > 0 && detailMap.has(pid)) {
            const info = detailMap.get(pid);
            if (info.price > 0) {
              item.price = info.price;
              item.priceInRobux = info.price;
              item.price_in_robux = info.price;
              item.afterTax = Math.floor(info.price * 0.7);
              item.after_tax = item.afterTax;
            }
            if (info.name && (!item.name || /^Gamepass #?\d+$/i.test(String(item.name)))) {
              item.name = info.name;
            }
          }
        }

        try {
          const batchBody = uniqueIds.map((pid) => ({
            requestId: `gp_${pid}`,
            type: "GamePass",
            targetId: pid,
            size: "150x150",
            format: "Png",
            isCircular: false
          }));
          const thRes = await fetch("https://thumbnails.roblox.com/v1/batch", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(batchBody)
          });
          if (thRes.ok) {
            const thJson = await thRes.json();
            const imgMap = new Map();
            for (const row of (thJson && Array.isArray(thJson.data) ? thJson.data : [])) {
              if (row && row.imageUrl && String(row.requestId || "").startsWith("gp_")) {
                const pid = Number(String(row.requestId).replace("gp_", ""));
                if (pid > 0) imgMap.set(pid, String(row.imageUrl).trim());
              }
            }
            for (const item of normalized) {
              if (!item || typeof item !== "object") continue;
              const pid = Number(item.gamepassId || item.id || 0);
              const batchImg = imgMap.get(pid);
              if (batchImg) {
                item.iconUrl = batchImg;
                item.icon_url = batchImg;
                item.imageUrl = batchImg;
                item.image_url = batchImg;
                item.thumbnailUrl = batchImg;
                item.icon = batchImg;
              }
            }
          }
        } catch {}
      }

      if (normalized.length === 0 && uid) {
        try {
          const rRes = await fetch(`https://apis.roblox.com/game-passes/v1/users/${uid}/game-passes?count=100`);
          if (rRes.ok) {
            const rJson = await rRes.json();
            const rawGp = Array.isArray(rJson && rJson.gamePasses) ? rJson.gamePasses : [];
            if (rawGp.length > 0) {
              return await enrichGamepassesAuto(rawGp, uid, fallbackGameImg);
            }
          }
        } catch {}
      }

      return normalized;
    };

    let primaryCall = null;
    let fallbackCall = null;

    if (isUserRoute) {
      const q = `/roblox/user?username=${encodeURIComponent(username)}`;
      primaryCall = () => callSource1(env, q);
      fallbackCall = () => callSource2(env, q);
    } else if (p === "/api/roblox/avatar") {
      const q = `/roblox/avatar?username=${encodeURIComponent(username)}`;
      primaryCall = () => callSource1(env, q);
      fallbackCall = () => callSource2(env, q);
    } else if (isGamepassRoute) {
      const q1 = `/gamepasses?username=${encodeURIComponent(username)}${placeId ? `&placeId=${encodeURIComponent(placeId)}` : ""}`;
      const q2 = `/roblox/gamepasses?username=${encodeURIComponent(username)}`;
      primaryCall = () => callSource1(env, q1);
      fallbackCall = () => callSource2(env, q2);
    } else if (isCheckPlusRoute) {
      primaryCall = () => callSource2(env, "/roblox/check-plus", { method: "POST", body: { username } });
      fallbackCall = null;
    }

    const first = fallbackCall
      ? (pref === "source2" ? await fallbackCall() : await primaryCall())
      : await primaryCall();
    const chosen = fallbackCall
      ? ((first && first.ok) ? first : await fallbackCall())
      : first;
    const rawData = (chosen && chosen.data && typeof chosen.data === "object") ? chosen.data : {};
    const inner = rawData.data && typeof rawData.data === "object" ? rawData.data : {};
    const userObj = (rawData.user && typeof rawData.user === "object" ? rawData.user : null) ||
                    (inner.user && typeof inner.user === "object" ? inner.user : null) || {};
    const gameObj = (rawData.game && typeof rawData.game === "object" ? rawData.game : null) ||
                    (inner.game && typeof inner.game === "object" ? inner.game : null) || {};

    const autoUser = await resolveUserAuto();
    const resolvedId =
      rawData.userId ?? rawData.user_id ?? rawData.id ??
      inner.userId ?? inner.user_id ?? inner.id ??
      userObj.userId ?? userObj.user_id ?? userObj.id ??
      autoUser.userId ?? null;

    const avatarImg =
      autoUser.avatarUrl ||
      extractImageUrl(rawData) ||
      extractImageUrl(inner) ||
      extractImageUrl(userObj) ||
      (resolvedId ? `https://www.roblox.com/headshot-thumbnail/image?userId=${encodeURIComponent(String(resolvedId))}&width=150&height=150&format=png` : "");

    const gameImg =
      extractImageUrl(gameObj) ||
      String(rawData.gameIcon || rawData.game_icon || inner.gameIcon || inner.game_icon || "").trim() ||
      "";

    const rawPasses = Array.isArray(rawData.gamepasses)
      ? rawData.gamepasses
      : (Array.isArray(inner.gamepasses)
        ? inner.gamepasses
        : (Array.isArray(rawData.data) ? rawData.data : (Array.isArray(rawData.items) ? rawData.items : [])));

    const enrichedPasses = isGamepassRoute
      ? await enrichGamepassesAuto(rawPasses, resolvedId, gameImg)
      : rawPasses;

    const finalUsername = String(rawData.username || inner.username || userObj.username || autoUser.username || username).trim();
    const finalDisplayName = String(rawData.displayName || rawData.display_name || inner.displayName || inner.display_name || userObj.displayName || autoUser.displayName || finalUsername).trim();

    const plusInner = isCheckPlusRoute ? inner : {};
    const checkFailed = Boolean(
      !chosen ||
      !chosen.ok ||
      rawData.status === false ||
      rawData.success === false ||
      plusInner.status === false ||
      plusInner.success === false ||
      plusInner.checked === false
    );
    const rawEligible =
      plusInner.eligible ??
      rawData.eligible ??
      plusInner.is_16_plus ??
      plusInner.is16Plus ??
      plusInner.plus_eligible ??
      plusInner.can_plus ??
      plusInner.canPlus ??
      rawData.is_16_plus ??
      rawData.is16Plus ??
      rawData.plus_eligible ??
      rawData.can_plus ??
      rawData.canPlus;
    const resolvedEligible = checkFailed
      ? false
      : (typeof rawEligible === "boolean"
          ? rawEligible
          : (rawEligible !== undefined && rawEligible !== null
              ? ["true", "1", "yes", "eligible", "ok", "16+", "allow", "allowed"].includes(String(rawEligible).toLowerCase().trim())
              : false));
    const resolvedChecked = checkFailed
      ? false
      : (typeof plusInner.checked === "boolean"
          ? plusInner.checked
          : (typeof rawData.checked === "boolean" ? rawData.checked : true));
    const resolvedRecommendedMode = String(
      plusInner.recommended_mode ||
      plusInner.recommendedMode ||
      rawData.recommended_mode ||
      rawData.recommendedMode ||
      (resolvedEligible ? "auto" : "manual")
    ).trim();
    const okStatus = Boolean((chosen && chosen.ok) || resolvedId || enrichedPasses.length > 0);
    return jsonRes({
      ...rawData,
      ...(isCheckPlusRoute ? {
        checked: resolvedChecked,
        eligible: resolvedEligible,
        is_16_plus: resolvedEligible,
        is16Plus: resolvedEligible,
        plus_eligible: resolvedEligible,
        recommended_mode: resolvedRecommendedMode,
        data: {
          ...inner,
          username: finalUsername,
          ...(resolvedId ? { user_id: Number(resolvedId) || resolvedId, userId: Number(resolvedId) || resolvedId, id: Number(resolvedId) || resolvedId } : {}),
          checked: resolvedChecked,
          eligible: resolvedEligible,
          recommended_mode: resolvedRecommendedMode
        }
      } : {}),
      status: okStatus,
      success: okStatus,
      username: finalUsername,
      displayName: finalDisplayName,
      display_name: finalDisplayName,
      ...(resolvedId ? { id: resolvedId, userId: resolvedId, user_id: resolvedId } : {}),
      ...(avatarImg ? {
        avatar: avatarImg,
        avatarUrl: avatarImg,
        avatar_url: avatarImg,
        imageUrl: avatarImg,
        image_url: avatarImg,
        thumbnailUrl: avatarImg
      } : {}),
      ...(gameImg ? { gameIcon: gameImg, game_icon: gameImg } : {}),
      ...(isGamepassRoute ? {
        gamepasses: enrichedPasses,
        items: enrichedPasses,
        data: Array.isArray(rawData.data)
          ? enrichedPasses
          : {
              ...inner,
              ...(resolvedId ? { id: resolvedId, userId: resolvedId, user_id: resolvedId } : {}),
              ...(avatarImg ? { avatarUrl: avatarImg, avatar_url: avatarImg, imageUrl: avatarImg } : {}),
              gamepasses: enrichedPasses
            }
      } : {}),
      provider: (chosen && chosen.source === "source2") ? "shouldcare" : "atlantis",
      source_used: (chosen && chosen.source) || "auto"
    }, okStatus ? 200 : ((chosen && chosen.status) || 502), origin);
  }

  if (p === "/api/orders/status" && method === "GET") {
    const orderCode = String(url.searchParams.get("order_code") || url.searchParams.get("orderId") || "").trim();
    if (!orderCode) {
      return jsonRes({ status: false, message: "Thiếu order_code" }, 400, origin);
    }
    const srcPref = resolveRequestedSource(url.searchParams.get("source"));
    let stRes = null;
    if (srcPref === "source2") {
      stRes = await callSource2(env, `/orders/status?order_code=${encodeURIComponent(orderCode)}`);
      if (!stRes.ok) {
        const alt1 = await callSource1(env, `/orders/${encodeURIComponent(orderCode)}`);
        if (alt1.ok) stRes = alt1;
      }
    } else {
      stRes = await callSource1(env, `/orders/${encodeURIComponent(orderCode)}`);
      if (!stRes.ok) {
        const alt2 = await callSource2(env, `/orders/status?order_code=${encodeURIComponent(orderCode)}`);
        if (alt2.ok) stRes = alt2;
      }
    }
    return jsonRes({
      ...(stRes && stRes.data && typeof stRes.data === "object" ? stRes.data : {}),
      source_used: stRes ? stRes.source : "source1"
    }, stRes ? stRes.status : 502, origin);
  }

  const cancelMatch = p.match(/^\/api\/orders\/([^/]+)\/cancel$/);
  if (cancelMatch && method === "POST") {
    const orderCode = decodeURIComponent(cancelMatch[1]);
    const body = (await readJsonBody(request)) || {};
    const srcPref = resolveRequestedSource(body.source || url.searchParams.get("source"));
    let cRes = srcPref === "source2"
      ? await callSource2(env, "/orders/cancel", { method: "POST", body: { order_code: orderCode } })
      : await callSource1(env, `/orders/${encodeURIComponent(orderCode)}/cancel`, { method: "POST" });
    if (!cRes.ok && srcPref === "auto") {
      cRes = await callSource2(env, "/orders/cancel", { method: "POST", body: { order_code: orderCode } });
    }
    return jsonRes({
      ...(cRes && cRes.data && typeof cRes.data === "object" ? cRes.data : {}),
      source_used: cRes ? cRes.source : "source1"
    }, cRes ? cRes.status : 502, origin);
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
      users,
      data: users
    }, 200, origin);
  }

  if (p === "/api/admin/wallet/adjust" || p === "/api/admin/balance" || p === "/api/wallet/adjust") {
    if (method !== "POST") {
      return jsonRes({ status: false, message: "Phương thức không được hỗ trợ" }, 405, origin);
    }
    const body = (await readJsonBody(request)) || {};
    const targetId = String(body.username || body.user || body.account || body.email || "").replace(/^@+/, "").trim();
    const rawDelta = body.delta ?? body.adjust ?? body.change;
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
      total_deposited: nextDep,
      delta
    }, 200, origin);
  }

  if (
    p === "/api/orders" ||
    p === "/api/admin/orders" ||
    p === "/api/orders/list" ||
    p === "/api/orders/robux-plus" ||
    p === "/api/orders/robux-120h"
  ) {
    if (method === "GET") {
      const limit = Number(url.searchParams.get("limit") || 500);
      const orders = await listOrders(env, limit);
      return jsonRes({
        status: true,
        success: true,
        orders,
        data: orders
      }, 200, origin);
    }

    if (method === "POST") {
      const body = (await readJsonBody(request)) || {};
      const pkgType = p.endsWith("robux-120h")
        ? "120h"
        : (p.endsWith("robux-plus") ? "plus" : String(body.package_type || body.package || "plus"));
      const robux = Math.max(0, Math.round(Number(body.robux_amount || body.robux || 0)));
      const mode = String(body.mode || (pkgType === "120h" ? "120h" : "auto")).trim();
      const isInstantDelivery = pkgType !== "120h" && mode !== "120h";
      const minRequired = isInstantDelivery ? MIN_INSTANT_ROBUX : MIN_120H_ROBUX;
      if (robux < minRequired) {
        return jsonRes({
          status: false,
          success: false,
          message: `Số lượng Robux tối thiểu cho gói ${isInstantDelivery ? "Robux Vô Liền" : "120h"} là ${minRequired} R$`
        }, 400, origin);
      }
      const unitRate = pkgType === "120h"
        ? (11000 / 70)
        : ((mode === "manual" ? 15000 : 13000) / 50);
      const computedAmount = Math.max(0, Math.round(Number(body.amount ?? (robux * unitRate)) || 0));

      const webUser = String(body.web_username || body.username || "").replace(/^@+/, "").trim();
      let balanceAfter = null;

      if (webUser && computedAmount > 0 && body.skip_wallet_deduct !== true) {
        const u = await findUserByIdentifier(env, webUser);
        if (u) {
          const curBal = Math.max(0, Math.round(Number(u.balance || 0)));
          if (curBal < computedAmount) {
            return jsonRes({
              status: false,
              success: false,
              message: `Số dư ví không đủ (${curBal.toLocaleString("vi-VN")}đ < ${computedAmount.toLocaleString("vi-VN")}đ)`
            }, 400, origin);
          }
          balanceAfter = curBal - computedAmount;
          await saveUserRecord(env, {
            ...u,
            balance: balanceAfter,
            updated_at: new Date().toISOString()
          }, true);
          await logWalletTransaction(env, u.username, -computedAmount, balanceAfter, "order", `Mua ${robux} Robux (${pkgType})`, "");
        }
      }

      const robloxTarget = String(body.roblox_username || body.username || "").replace(/^@+/, "").trim();
      const rawOrderSrc = String(body.source || body.provider || body.supplier || body.api_source || url.searchParams.get("source") || "").toLowerCase().trim();
      const strictOrderSource = ["1", "source1", "source_1", "atlantis", "atlantiscmnt", "2", "source2", "source_2", "shouldcare", "shopshouldcare"].includes(rawOrderSrc);
      const srcPref = resolveRequestedSource(rawOrderSrc || body);
      const idemKey =
        request.headers.get("Idempotency-Key") ||
        request.headers.get("X-Idempotency-Key") ||
        body.idempotency_key ||
        crypto.randomUUID();

      const orderSpec = {
        pkgType,
        mode,
        robloxUsername: robloxTarget,
        robuxAmount: robux,
        gamepassId: body.gamepass_id || "",
        placeId: body.place_id || body.placeId || "",
        rate: Number(body.rate || 0),
        type: body.type === "group" ? "group" : "gamepass",
        isPreOrder: Boolean(body.isPreOrder || body.is_preorder),
        note: String(body.note || "")
      };

      let upstreamRes = null;
      let usedSource = "source1";
      let upstreamNote = String(body.note || "");

      if (body.skip_upstream !== true) {
        if (srcPref === "source2") {
          usedSource = "source2";
          upstreamRes = await createOrderViaSource2(env, orderSpec, idemKey);
        } else if (srcPref === "source1" || strictOrderSource) {
          usedSource = "source1";
          upstreamRes = await createOrderViaSource1(env, orderSpec, idemKey);
        } else {
          usedSource = "source1";
          upstreamRes = await createOrderViaSource1(env, orderSpec, idemKey);
          if (!isUpstreamOrderAccepted(upstreamRes)) {
            const fallback2 = await createOrderViaSource2(env, orderSpec, idemKey);
            if (isUpstreamOrderAccepted(fallback2) || !upstreamRes || !upstreamRes.ok) {
              usedSource = "source2";
              upstreamRes = fallback2;
            }
          }
        }
      }

      const partnerCode = extractPartnerCodeFromUpstream(upstreamRes);
      const finalOrderCode = String(body.order_code || partnerCode || "").trim() || undefined;
      const upstreamAccepted = body.skip_upstream === true ? true : isUpstreamOrderAccepted(upstreamRes);
      const keepPendingOnFail = Boolean(body.keep_pending || body.queue_on_fail || body.allow_pending);
      const finalStatus = body.status
        ? String(body.status)
        : (upstreamAccepted ? "processing" : (keepPendingOnFail ? "pending" : "rejected"));

      if (!upstreamNote && upstreamRes && upstreamRes.data && typeof upstreamRes.data === "object") {
        const rawMsg = upstreamRes.data.message || (upstreamRes.data.error && upstreamRes.data.error.message) || "";
        if (rawMsg) upstreamNote = String(rawMsg);
      }

      if (!upstreamAccepted && webUser && computedAmount > 0 && body.skip_wallet_deduct !== true && balanceAfter !== null) {
        const uRef = await findUserByIdentifier(env, webUser);
        if (uRef) {
          const curNow = Math.max(0, Math.round(Number(uRef.balance || 0)));
          balanceAfter = curNow + computedAmount;
          await saveUserRecord(env, {
            ...uRef,
            balance: balanceAfter,
            updated_at: new Date().toISOString()
          }, true);
          await logWalletTransaction(
            env,
            uRef.username,
            computedAmount,
            balanceAfter,
            "refund",
            `Hoàn tiền đơn bị từ chối (${usedSource === "source1" ? "Nguồn 1 - Atlantis" : "Nguồn 2 - ShouldCare"})`,
            partnerCode || finalOrderCode || ""
          );
        }
      }

      const created = await createOrderRecord(env, {
        order_code: finalOrderCode,
        web_username: webUser,
        roblox_username: robloxTarget,
        package_type: pkgType,
        mode,
        robux_amount: robux,
        amount: computedAmount,
        gamepass_id: body.gamepass_id || "",
        status: finalStatus,
        note: upstreamNote ? `${upstreamNote} [${usedSource === "source1" ? "Nguồn 1: Atlantis" : "Nguồn 2: ShouldCare"}]` : `[${usedSource === "source1" ? "Nguồn 1: Atlantis" : "Nguồn 2: ShouldCare"}]`
      });

      const errDetail = upstreamNote ||
        (upstreamRes && upstreamRes.data && typeof upstreamRes.data === "object"
          ? (upstreamRes.data.message || upstreamRes.data.error || JSON.stringify(upstreamRes.data).slice(0, 200))
          : `Nhà cung cấp từ chối hoặc lỗi kết nối (HTTP ${upstreamRes ? upstreamRes.status : 502})`);

      return jsonRes({
        status: upstreamAccepted || keepPendingOnFail,
        success: upstreamAccepted || keepPendingOnFail,
        upstream_accepted: upstreamAccepted,
        message: upstreamAccepted
          ? "Đặt đơn thành công"
          : (keepPendingOnFail
              ? `Đơn đã đưa vào hàng chờ xử lý (${errDetail})`
              : `Đặt đơn thất bại: ${errDetail}`),
        source_used: usedSource,
        source_label: usedSource === "source1" ? "Nguồn 1 (Atlantis)" : "Nguồn 2 (ShouldCare)",
        partner_order_code: partnerCode || null,
        order_code: created.order_code,
        order: created,
        data: created,
        upstream: upstreamRes ? upstreamRes.data : null,
        upstream_status: upstreamRes ? upstreamRes.status : null,
        ...(balanceAfter !== null ? { balance: balanceAfter } : {})
      }, (upstreamAccepted || keepPendingOnFail) ? 200 : 400, origin);
    }
  }

  const orderStatusMatch = p.match(/^\/api\/(?:admin\/)?orders\/([^/]+)\/(?:status|review|approve|reject)$/);
  if (orderStatusMatch && (method === "POST" || method === "PUT" || method === "PATCH")) {
    const code = decodeURIComponent(orderStatusMatch[1]);
    const body = (await readJsonBody(request)) || {};
    let nextStatus = String(body.status || "").trim();
    if (!nextStatus) {
      if (p.endsWith("/approve")) nextStatus = "completed";
      else if (p.endsWith("/reject")) nextStatus = "rejected";
      else nextStatus = "completed";
    }
    const updated = await updateOrderStatus(env, code, nextStatus, String(body.note || ""));
    if (!updated) {
      return jsonRes({ status: false, message: `Không tìm thấy đơn hàng ${code}` }, 404, origin);
    }
    return jsonRes({ status: true, success: true, order: updated, data: updated }, 200, origin);
  }

  if (
    p === "/api/cards" ||
    p === "/api/admin/cards" ||
    p === "/api/topup/card" ||
    p === "/api/cards/submit"
  ) {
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
          defaultSource: "source1",
          source1BaseUrl: getSource1BaseUrl(env),
          source2BaseUrl: getSource2BaseUrl(env),
          hasSource1Key: Boolean(getSource1ApiKey(env)),
          hasSource2Key: Boolean(getSource2ApiKey(env)),
          hasApiKey: Boolean(getSource2ApiKey(env)),
          hasWebhookSecret: Boolean(env.WEBHOOK_SECRET),
          hasSepayKey: Boolean(getSepayApiKey(env)),
          hasApibankToken: Boolean(getApibankToken(env)),
          apibankHistoryUrl: getApibankHistoryUrl(env),
          hasD1: hasDb(env)
        }, 200, origin);
      }

      const authResp = await handleAuthRoutes(request, env, url, origin);
      if (authResp) {
        return authResp;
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
        url.pathname === "/api/webhook/atlantis" ||
        url.pathname === "/api/webhooks/atlantis" ||
        url.pathname === "/api/atlantis/webhook" ||
        url.pathname === "/api/atlantis/callback" ||
        url.pathname === "/api/callback"
      ) {
        return await handleAtlantisWebhook(request, env, url, origin);
      }

      const atlantisDirectResp = await handleAtlantisSource1Routes(request, env, url, origin);
      if (atlantisDirectResp) {
        return atlantisDirectResp;
      }

      const multiResp = await handleMultiSourceRoutes(request, env, url, origin);
      if (multiResp) {
        return multiResp;
      }

      const adminResp = await handleAdminRoutes(request, env, url, origin);
      if (adminResp) {
        return adminResp;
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
