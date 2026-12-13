const API_BASE = "https://shopshouldcare.com/api/v1";

const MIN_120H_ROBUX = 70;
const MIN_PLUS_ROBUX = 55;

const DEFAULT_APIBANK_TOKEN = "v3_DOlrLEJWU7eN6pg43Z3n4dx0tU0iZB4BwAcxvZocLUc1bWjlW8gKV6wQGg63Fyyt";
const DEFAULT_APIBANK_HISTORY_URL = "https://apibank.com.vn/v3/mbbank/transhistory/v3_DOlrLEJWU7eN6pg43Z3n4dx0tU0iZB4BwAcxvZocLUc1bWjlW8gKV6wQGg63Fyyt";
const DEFAULT_SEPAY_API_KEY = "S268HCLGDTNUDMYIFVVXKQOO7YTQAHWPI0QKBK40JPEL9TIVGF3PANDHB3ZU1ZFW";

function corsHeaders(origin = "*") {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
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

      return jsonRes({ status: false, message: "Route không tồn tại", path: url.pathname }, 404, origin);
    } catch (err) {
      return jsonRes({
        status: false,
        message: `Lỗi máy chủ Worker: ${err && err.message ? err.message : "Unknown error"}`
      }, 500, origin);
    }
  }
};
