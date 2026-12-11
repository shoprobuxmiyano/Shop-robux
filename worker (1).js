const API_BASE = "https://shopshouldcare.com/api/v1";

const MIN_120H_ROBUX = 70;
const MIN_PLUS_ROBUX = 55;

function corsHeaders(origin = "*") {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Auth-Token, X-Token, X-Idempotency-Key, Idempotency-Key, X-Signature",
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

    const res = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined
    });

    const text = await res.text();
    try {
      return { ok: res.ok, status: res.status, data: JSON.parse(text) };
    } catch {
      return { ok: res.ok, status: res.status, data: { status: res.ok, message: text || "Phản hồi không phải JSON", raw: text } };
    }
  } catch (err) {
    return {
      ok: false,
      status: 502,
      data: {
        status: false,
        message: `Không kết nối được tới nhà cung cấp (${err && err.message ? err.message : "network error"})`
      }
    };
  }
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

function hasDb(env) {
  return Boolean(env && env.DB && typeof env.DB.prepare === "function");
}

async function saveOrderToD1(env, record) {
  if (!hasDb(env)) return;
  await env.DB.prepare(`
    INSERT INTO orders (
      local_order_code, partner_order_code, order_type, username, user_id,
      gamepass_id, place_id, robux_amount, price_vnd, supplier, supplier_label,
      plus_mode, status, done_image, idempotency_key, raw_response, created_at, updated_at
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
    ON CONFLICT(local_order_code) DO UPDATE SET
      partner_order_code = COALESCE(excluded.partner_order_code, orders.partner_order_code),
      price_vnd = COALESCE(excluded.price_vnd, orders.price_vnd),
      supplier = COALESCE(excluded.supplier, orders.supplier),
      supplier_label = COALESCE(excluded.supplier_label, orders.supplier_label),
      plus_mode = COALESCE(excluded.plus_mode, orders.plus_mode),
      status = COALESCE(excluded.status, orders.status),
      done_image = COALESCE(excluded.done_image, orders.done_image),
      raw_response = excluded.raw_response,
      updated_at = excluded.updated_at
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
    record.idempotency_key ?? null,
    record.raw_response ?? null,
    record.created_at,
    record.updated_at
  ).run();
}

async function updateOrderStatusInD1(env, orderCode, nextStatus, extra = {}) {
  if (!hasDb(env) || !orderCode) return;
  const now = new Date().toISOString();
  await env.DB.prepare(`
    UPDATE orders
    SET status = COALESCE(?1, status),
        done_image = COALESCE(?2, done_image),
        updated_at = ?3
    WHERE partner_order_code = ?4 OR local_order_code = ?4
  `).bind(
    nextStatus || null,
    extra.done_image || null,
    now,
    orderCode
  ).run();
}

async function logWebhookToD1(env, orderCode, signatureValid, rawBody) {
  if (!hasDb(env)) return;
  await env.DB.prepare(`
    INSERT INTO webhook_logs (order_code, signature_valid, payload, received_at)
    VALUES (?1, ?2, ?3, ?4)
  `).bind(
    orderCode || null,
    signatureValid ? 1 : 0,
    rawBody,
    new Date().toISOString()
  ).run();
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
    const row = await env.DB.prepare(
      "SELECT id, username, email, password_hash, password_salt, balance, created_at, updated_at FROM users WHERE lower(username) = ?1 OR lower(email) = ?1 LIMIT 1"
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
    if (isUpdate) {
      await env.DB.prepare(
        "UPDATE users SET email = COALESCE(?1, email), password_hash = ?2, password_salt = ?3, balance = ?4, updated_at = ?5 WHERE lower(username) = ?6"
      ).bind(userRec.email || null, userRec.password_hash, userRec.password_salt, Math.max(0, Number(userRec.balance || 0)), userRec.updated_at, lowerU).run();
    } else {
      await env.DB.prepare(
        "INSERT INTO users (username, email, password_hash, password_salt, balance, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"
      ).bind(
        userRec.username,
        userRec.email || null,
        userRec.password_hash,
        userRec.password_salt,
        Number(userRec.balance || 0),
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


const DEFAULT_RESEND_API_KEY = "re_G6TrTPx8_9CKpVABKj1AZaxtLmeeLdEU9";
const DEFAULT_RESEND_FROM = "Shop Miyano <onboarding@resend.dev>";

function getResendApiKey(env) {
  return String((env && (env.RESEND_API_KEY || env.RESEND_KEY)) || DEFAULT_RESEND_API_KEY || "").trim();
}

function getResendFromEmail(env) {
  return String((env && (env.RESEND_FROM || env.RESEND_FROM_EMAIL)) || DEFAULT_RESEND_FROM).trim();
}

function getOtpStore() {
  if (!globalThis.__miyanoOtpStore) {
    globalThis.__miyanoOtpStore = new Map();
  }
  return globalThis.__miyanoOtpStore;
}

async function ensureOtpTable(env) {
  if (!hasDb(env)) return;
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS password_otps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lookup_key TEXT NOT NULL,
      username TEXT,
      email TEXT NOT NULL,
      otp_code TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )
  `).run();
}

function generateSixDigitOtpServer() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(100000 + (arr[0] % 900000));
}

function buildOtpHtmlBody(accountLabel, toEmail, otpCode) {
  return `
    <div style="font-family:system-ui,-apple-system,sans-serif;max-width:440px;margin:0 auto;padding:20px;border-radius:12px;background:#0f172a;color:#f8fafc;">
      <h2 style="margin:0 0 8px;color:#2dd4bf;">Shop Miyano — Khôi phục mật khẩu</h2>
      <p style="margin:0 0 12px;color:#cbd5e1;font-size:14px;">Mã OTP xác nhận cho tài khoản <b>${accountLabel}</b> (${toEmail}):</p>
      <div style="font-size:28px;font-weight:800;letter-spacing:6px;padding:12px 16px;border-radius:10px;background:#1e293b;color:#fde68a;text-align:center;margin:12px 0;">${otpCode}</div>
      <p style="margin:0;color:#94a3b8;font-size:12px;">Mã có hiệu lực trong 5 phút. Không chia sẻ mã này cho người khác.</p>
    </div>
  `;
}

async function saveOtpRecord(env, { identifier, username, email, otpCode, ttlMs = 5 * 60 * 1000 }) {
  const nowMs = Date.now();
  const expiresAtIso = new Date(nowMs + ttlMs).toISOString();
  const createdAtIso = new Date(nowMs).toISOString();
  const cleanId = String(identifier || "").trim().toLowerCase();
  const cleanUser = String(username || "").trim().toLowerCase();
  const cleanEmail = String(email || "").trim().toLowerCase();

  const rec = {
    identifier: cleanId,
    username: cleanUser,
    email: cleanEmail,
    otp_code: String(otpCode),
    expires_at: expiresAtIso,
    expires_ms: nowMs + ttlMs,
    used: 0,
    created_at: createdAtIso
  };

  const store = getOtpStore();
  if (cleanId) store.set(`id:${cleanId}`, rec);
  if (cleanUser) store.set(`u:${cleanUser}`, rec);
  if (cleanEmail) store.set(`e:${cleanEmail}`, rec);

  if (hasKv(env)) {
    const ttlSec = Math.max(60, Math.ceil(ttlMs / 1000));
    if (cleanId) await env.KV.put(`otp:id:${cleanId}`, JSON.stringify(rec), { expirationTtl: ttlSec });
    if (cleanUser) await env.KV.put(`otp:u:${cleanUser}`, JSON.stringify(rec), { expirationTtl: ttlSec });
    if (cleanEmail) await env.KV.put(`otp:e:${cleanEmail}`, JSON.stringify(rec), { expirationTtl: ttlSec });
  }

  if (hasDb(env)) {
    await ensureOtpTable(env);
    const keys = [cleanId, cleanUser, cleanEmail].filter(Boolean);
    for (const k of keys) {
      await env.DB.prepare(
        "INSERT INTO password_otps (lookup_key, username, email, otp_code, expires_at, used, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6)"
      ).bind(k, cleanUser || null, cleanEmail, String(otpCode), expiresAtIso, createdAtIso).run();
    }
  }
}

async function verifyAndConsumeOtpRecord(env, { identifier, username, email }, inputOtp) {
  const cleanOtp = String(inputOtp || "").replace(/\D+/g, "").trim();
  if (!/^\d{6}$/.test(cleanOtp)) {
    return { valid: false, reason: "invalid_format", message: "Mã OTP phải gồm đúng 6 chữ số" };
  }

  const keys = [
    String(identifier || "").trim().toLowerCase(),
    String(username || "").replace(/^@+/, "").trim().toLowerCase(),
    String(email || "").trim().toLowerCase()
  ].filter(Boolean);

  const nowMs = Date.now();
  let matched = null;

  if (hasDb(env)) {
    await ensureOtpTable(env);
    for (const k of keys) {
      const row = await env.DB.prepare(
        "SELECT id, lookup_key, username, email, otp_code, expires_at, used FROM password_otps WHERE lookup_key = ?1 AND used = 0 ORDER BY id DESC LIMIT 1"
      ).bind(k).first();
      if (row) {
        matched = {
          source: "d1",
          id: row.id,
          otp_code: String(row.otp_code),
          expires_ms: new Date(row.expires_at).getTime()
        };
        break;
      }
    }
  }

  if (!matched && hasKv(env)) {
    for (const k of keys) {
      for (const prefix of ["otp:id:", "otp:u:", "otp:e:"]) {
        const kvRec = await env.KV.get(`${prefix}${k}`, "json");
        if (kvRec && !kvRec.used) {
          matched = {
            source: "kv",
            prefixKey: `${prefix}${k}`,
            otp_code: String(kvRec.otp_code),
            expires_ms: Number(kvRec.expires_ms || new Date(kvRec.expires_at).getTime())
          };
          break;
        }
      }
      if (matched) break;
    }
  }

  if (!matched) {
    const store = getOtpStore();
    for (const k of keys) {
      for (const prefix of ["id:", "u:", "e:"]) {
        const memRec = store.get(`${prefix}${k}`);
        if (memRec && !memRec.used) {
          matched = {
            source: "mem",
            memKey: `${prefix}${k}`,
            otp_code: String(memRec.otp_code),
            expires_ms: Number(memRec.expires_ms || new Date(memRec.expires_at).getTime())
          };
          break;
        }
      }
      if (matched) break;
    }
  }

  if (!matched) {
    return { valid: false, reason: "missing", message: "Chưa tìm thấy mã OTP nào được gửi cho tài khoản/Gmail này. Vui lòng bấm 'Gửi mã' trước." };
  }

  if (!matched.expires_ms || nowMs > matched.expires_ms) {
    return { valid: false, reason: "expired", message: "Mã OTP đã hết hạn. Vui lòng bấm 'Gửi lại mã' để nhận mã mới." };
  }

  if (String(matched.otp_code) !== cleanOtp) {
    return { valid: false, reason: "wrong_code", message: "Mã OTP không chính xác. Không có đúng mã thì không được quyền đổi mật khẩu." };
  }

  if (matched.source === "d1" && hasDb(env) && matched.id) {
    await env.DB.prepare("UPDATE password_otps SET used = 1 WHERE id = ?1").bind(matched.id).run();
  }
  if (matched.source === "kv" && hasKv(env) && matched.prefixKey) {
    await env.KV.delete(matched.prefixKey);
  }
  if (matched.source === "mem" && matched.memKey) {
    getOtpStore().delete(matched.memKey);
  }

  return { valid: true };
}

async function sendOtpEmailViaResendServer(env, { toEmail, otpCode, accountLabel, subject, html }) {
  const apiKey = getResendApiKey(env);
  if (!apiKey) {
    return { ok: false, status: 500, message: "Thiếu RESEND_API_KEY trên Worker" };
  }

  const fromAddr = getResendFromEmail(env);
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      from: fromAddr,
      to: [toEmail],
      subject: subject || "Mã OTP xác nhận khôi phục mật khẩu — Shop Miyano",
      html: html || buildOtpHtmlBody(accountLabel || toEmail, toEmail, otpCode)
    })
  });

  const rawText = await res.text();
  let parsed = {};
  try {
    parsed = JSON.parse(rawText);
  } catch {
    parsed = { message: rawText };
  }

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      message: parsed?.message || parsed?.error || `Resend từ chối gửi mail (${res.status})`,
      raw: parsed
    };
  }

  return { ok: true, status: res.status, data: parsed };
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
        balance_text: `${Number(user?.balance || 0).toLocaleString("vi-VN")} VNĐ`
      }
    }, 200, origin);
  }

  if (
    (url.pathname === "/api/auth/send-otp" ||
      url.pathname === "/api/auth/forgot-password" ||
      url.pathname === "/api/auth/reset-password") &&
    request.method === "POST"
  ) {
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);

    const identifier = String(body.identifier || body.username || body.email || body.gmail || "").trim();
    const otpInput = String(body.otp || body.code || "").replace(/\D+/g, "").trim();
    const newPassword = String(body.new_password || body.password || "");
    const action = String(body.action || "").trim().toLowerCase();

    if (!identifier) {
      return jsonRes({ status: false, message: "Vui lòng nhập tên tài khoản hoặc Gmail" }, 400, origin);
    }

    const user = await findUserByIdentifier(env, identifier);
    const resolvedEmail = String(
      user?.email ||
      (identifier.includes("@") ? identifier : "") ||
      body.email ||
      body.gmail ||
      ""
    ).trim().toLowerCase();

    if (!resolvedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(resolvedEmail)) {
      return jsonRes({
        status: false,
        message: "Không tìm thấy địa chỉ Gmail hợp lệ cho tài khoản này. Vui lòng nhập Gmail đã đăng ký."
      }, 404, origin);
    }

    const isSendOtpIntent =
      url.pathname === "/api/auth/send-otp" ||
      action === "send_otp" ||
      (!otpInput && !newPassword);

    if (isSendOtpIntent) {
      const otpCode = generateSixDigitOtpServer();
      const accountLabel = user?.username ? `@${user.username}` : resolvedEmail;
      const mailRes = await sendOtpEmailViaResendServer(env, {
        toEmail: resolvedEmail,
        otpCode,
        accountLabel,
        subject: body.subject,
        html: body.html
      });

      if (!mailRes.ok) {
        return jsonRes({
          status: false,
          message: `Gửi mã OTP tới ${resolvedEmail} thất bại: ${mailRes.message}`
        }, 502, origin);
      }

      await saveOtpRecord(env, {
        identifier,
        username: user?.username || "",
        email: resolvedEmail,
        otpCode,
        ttlMs: 5 * 60 * 1000
      });

      return jsonRes({
        status: true,
        message: `Đã gửi mã OTP 6 số qua Resend tới Gmail ${resolvedEmail}. Vui lòng kiểm tra hộp thư (hoặc Spam).`,
        data: {
          email: resolvedEmail,
          username: user?.username || "",
          expires_in: 300
        }
      }, 200, origin);
    }

    // Reset password flow requires valid 6-digit OTP
    const otpCheck = await verifyAndConsumeOtpRecord(
      env,
      { identifier, username: user?.username || "", email: resolvedEmail },
      otpInput
    );
    if (!otpCheck.valid) {
      return jsonRes({
        status: false,
        verified: false,
        message: otpCheck.message
      }, 400, origin);
    }

    if (!newPassword || newPassword.length < 6) {
      return jsonRes({ status: false, message: "Mật khẩu mới phải có ít nhất 6 ký tự" }, 400, origin);
    }

    if (!user) {
      return jsonRes({ status: false, message: "Không tìm thấy tài khoản khớp với thông tin đã nhập" }, 404, origin);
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
      message: `Đã xác thực OTP và đặt lại mật khẩu mới cho tài khoản @${user.username}. Bạn có thể đăng nhập ngay bây giờ.`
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


function calcServerOrderPriceVnd(orderType, robuxAmount, plusMode = "auto") {
  const qty = Math.max(0, Number(robuxAmount) || 0);
  if (orderType === "robux-120h") {
    return Math.round((qty / 70) * 11000);
  }
  if (String(plusMode || "").toLowerCase() === "manual") {
    return Math.round((qty / 55) * 17000);
  }
  return Math.round((qty / 55) * 15000);
}

async function getAuthenticatedUserForRequest(request, env) {
  const token = extractBearerToken(request);
  if (!token) return null;
  const sess = await getSessionFromToken(env, token);
  if (!sess || !sess.username) return null;
  const user = await findUserByIdentifier(env, sess.username);
  return user || null;
}

async function deductUserBalanceForOrder(env, username, amountVnd) {
  const cleanU = String(username || "").trim();
  const cost = Math.max(0, Math.round(Number(amountVnd) || 0));
  if (!cleanU || cost <= 0) {
    const u = await findUserByIdentifier(env, cleanU);
    const bal = Math.max(0, Math.round(Number(u?.balance || 0)));
    return { ok: true, balance: bal, deducted: 0 };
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
  return { ok: true, balance: nextBal, deducted: cost };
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

    const localCode = `LOC120_${Date.now().toString(36).toUpperCase()}`;
    const now = new Date().toISOString();

    const r = await callShouldcare(env, "/orders/robux-120h", {
      method: "POST",
      body: payload,
      idempotencyKey
    });

    const apiData = r.data?.data || {};
    await saveOrderToD1(env, {
      local_order_code: localCode,
      partner_order_code: apiData.order_code || null,
      order_type: "robux-120h",
      username: payload.username || apiData.username || null,
      user_id: apiData.user_id || null,
      gamepass_id: gamepassId,
      place_id: payload.place_id || apiData.place_id || null,
      robux_amount: robuxAmount,
      price_vnd: apiData.price_vnd ?? null,
      supplier: apiData.supplier || payload.supplier || null,
      supplier_label: apiData.supplier_label || null,
      plus_mode: null,
      status: r.ok ? (apiData.status || "processing") : "failed",
      done_image: apiData.done_image || null,
      idempotency_key: idempotencyKey,
      raw_response: JSON.stringify(r.data),
      created_at: now,
      updated_at: now
    });

    const authUser = await getAuthenticatedUserForRequest(request, env);
    const computedPrice = Number(apiData.price_vnd) > 0
      ? Math.round(Number(apiData.price_vnd))
      : calcServerOrderPriceVnd("robux-120h", robuxAmount);

    let walletInfo = null;
    if (r.ok && r.data?.status !== false && authUser) {
      const ded = await deductUserBalanceForOrder(env, authUser.username, computedPrice);
      if (ded.ok) {
        walletInfo = {
          username: authUser.username,
          deducted_vnd: ded.deducted,
          balance: ded.balance,
          balance_text: `${ded.balance.toLocaleString("vi-VN")} VNĐ`
        };
      }
    }

    return jsonRes({
      ...r.data,
      local_order_code: localCode,
      price_vnd: computedPrice,
      ...(walletInfo ? { balance: walletInfo.balance, balance_text: walletInfo.balance_text, wallet: walletInfo } : {})
    }, r.status, origin);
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

    const localCode = `LOCPLS_${Date.now().toString(36).toUpperCase()}`;
    const now = new Date().toISOString();

    const r = await callShouldcare(env, "/orders/robux-plus", {
      method: "POST",
      body: payload,
      idempotencyKey
    });

    const apiData = r.data?.data || {};
    await saveOrderToD1(env, {
      local_order_code: localCode,
      partner_order_code: apiData.order_code || null,
      order_type: "robux-plus",
      username,
      user_id: apiData.user_id || null,
      gamepass_id: null,
      place_id: null,
      robux_amount: robuxAmount,
      price_vnd: apiData.price_vnd ?? null,
      supplier: apiData.supplier || null,
      supplier_label: apiData.supplier_label || null,
      plus_mode: apiData.plus_mode || payload.mode || null,
      status: r.ok ? (apiData.status || "processing") : "failed",
      done_image: apiData.done_image || null,
      idempotency_key: idempotencyKey,
      raw_response: JSON.stringify(r.data),
      created_at: now,
      updated_at: now
    });

    const authUser = await getAuthenticatedUserForRequest(request, env);
    const computedPrice = Number(apiData.price_vnd) > 0
      ? Math.round(Number(apiData.price_vnd))
      : calcServerOrderPriceVnd("robux-plus", robuxAmount, payload.mode || "auto");

    let walletInfo = null;
    if (r.ok && r.data?.status !== false && authUser) {
      const ded = await deductUserBalanceForOrder(env, authUser.username, computedPrice);
      if (ded.ok) {
        walletInfo = {
          username: authUser.username,
          deducted_vnd: ded.deducted,
          balance: ded.balance,
          balance_text: `${ded.balance.toLocaleString("vi-VN")} VNĐ`
        };
      }
    }

    return jsonRes({
      ...r.data,
      local_order_code: localCode,
      price_vnd: computedPrice,
      ...(walletInfo ? { balance: walletInfo.balance, balance_text: walletInfo.balance_text, wallet: walletInfo } : {})
    }, r.status, origin);
  }

  if (url.pathname === "/api/orders/status" && request.method === "GET") {
    const orderCode = (url.searchParams.get("order_code") || "").trim();
    if (!orderCode) {
      return jsonRes({ status: false, message: "Thiếu order_code" }, 400, origin);
    }
    const r = await callShouldcare(env, `/orders/status?order_code=${encodeURIComponent(orderCode)}`);
    if (r.ok && r.data?.data?.status) {
      await updateOrderStatusInD1(env, orderCode, r.data.data.status);
    }
    return jsonRes(r.data, r.status, origin);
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
    if (r.ok && r.data?.data?.status) {
      await updateOrderStatusInD1(env, orderCode, r.data.data.status);
    }
    return jsonRes(r.data, r.status, origin);
  }

  if (url.pathname === "/api/orders/history" && request.method === "GET") {
    if (!hasDb(env)) {
      return jsonRes({ status: false, message: "Chưa gắn D1 binding DB" }, 400, origin);
    }
    const username = (url.searchParams.get("username") || "").trim();
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 20), 1), 100);

    let rows;
    if (username) {
      const res = await env.DB.prepare(
        "SELECT local_order_code, partner_order_code, order_type, username, gamepass_id, robux_amount, price_vnd, plus_mode, status, done_image, created_at, updated_at FROM orders WHERE username = ?1 ORDER BY id DESC LIMIT ?2"
      ).bind(username, limit).all();
      rows = res.results || [];
    } else {
      const res = await env.DB.prepare(
        "SELECT local_order_code, partner_order_code, order_type, username, gamepass_id, robux_amount, price_vnd, plus_mode, status, done_image, created_at, updated_at FROM orders ORDER BY id DESC LIMIT ?1"
      ).bind(limit).all();
      rows = res.results || [];
    }

    return jsonRes({ status: true, total: rows.length, orders: rows }, 200, origin);
  }

  return null;
}

async function handlePartnerRoutes(request, env, url, origin) {
  if (url.pathname === "/api/partner/forgot-password" && request.method === "POST") {
    const authRes = await handleAuthRoutes(
      new Request(new URL("/api/auth/send-otp", request.url).toString(), request),
      env,
      new URL(new URL("/api/auth/send-otp", request.url).toString()),
      origin
    );
    if (authRes) return authRes;
  }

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
          balance_text: `${userBal.toLocaleString("vi-VN")} VNĐ`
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
  if (
    (url.pathname === "/api/admin/wallet/adjust" ||
      url.pathname === "/api/admin/balance/add" ||
      url.pathname === "/api/wallet/credit") &&
    request.method === "POST"
  ) {
    const body = await readJsonBody(request);
    if (!body) return jsonRes({ status: false, message: "Body JSON không hợp lệ" }, 400, origin);

    const targetUsername = String(body.username || body.email || body.identifier || "")
      .replace(/^@+/, "")
      .trim();
    const rawDelta = body.delta !== undefined ? Number(body.delta) : Number(body.amount);
    if (!targetUsername || !Number.isFinite(rawDelta) || Math.round(rawDelta) === 0) {
      return jsonRes({ status: false, message: "Thiếu username hoặc số tiền hợp lệ" }, 400, origin);
    }

    const user = await findUserByIdentifier(env, targetUsername);
    if (!user) {
      return jsonRes({ status: false, message: "Không tìm thấy tài khoản người dùng" }, 404, origin);
    }

    const nextBalance = Math.max(0, Math.round(Number(user.balance || 0) + Number(rawDelta)));
    const updatedUser = {
      ...user,
      balance: nextBalance,
      updated_at: new Date().toISOString()
    };
    await saveUserRecord(env, updatedUser, true);

    return jsonRes({
      status: true,
      message: "Đã cập nhật số dư tài khoản",
      data: {
        username: updatedUser.username,
        balance: nextBalance,
        balance_text: `${nextBalance.toLocaleString("vi-VN")} VNĐ`
      }
    }, 200, origin);
  }
  return null;
}


const DEFAULT_SEPAY_API_KEY = "S268HCLGDTNUDMYIFVVXKQOO7YTQAHWPI0QKBK40JPEL9TIVGF3PANDHB3ZU1ZFW";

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

function getSepayApiKey(env) {
  return String((env && env.SEPAY_API_KEY) || DEFAULT_SEPAY_API_KEY || "").trim();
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

  // Fallback check if SePay sends api_key in query or JSON body
  try {
    const u = new URL(request.url);
    if (u.searchParams.get("api_key") === expectedKey) return true;
  } catch {}

  return false;
}

function extractUsernameFromTransferContent(content) {
  const raw = String(content || "").trim();
  if (!raw) return "";

  // Match explicit patterns like NAPTRINH, NAP TRINH, NAP_TRINH, NAP-TRINH, NAP MIYANO TRINH
  const napDirectMatch = raw.match(/NAP\s*[:\-_#\/\s]*@?([a-zA-Z0-9_.-]{3,32})/i);
  if (napDirectMatch && napDirectMatch[1]) {
    return napDirectMatch[1].replace(/^@+/, "").trim();
  }

  const taggedMatch = raw.match(/(?:NAP\s*MIYANO|MIYANO|SEVQR|SEPAY|TOPUP|CK)\s*[:\-_#\/\s]*@?([a-zA-Z0-9_.-]{3,32})/i);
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
  const skipWords = new Set(["NAP", "MIYANO", "SEVQR", "SEPAY", "TOPUP", "CK", "MBVCB", "FT", "MOMO", "ZALO", "VND"]);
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

async function resolveTargetUserForSepay(env, payload) {
  const candidates = [];
  const fullContent = `${payload.content || ""} ${payload.description || ""} ${payload.note || ""}`.trim();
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
      "SELECT id, username, email, password_hash, password_salt, balance, created_at, updated_at FROM users ORDER BY id DESC LIMIT 100"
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

async function creditUserBalanceFromSepay(env, user, amountVnd) {
  const cleanAmt = Math.max(0, Math.round(Number(amountVnd) || 0));
  const currentBal = Math.max(0, Math.round(Number(user.balance || 0)));
  const nextBal = currentBal + cleanAmt;
  const updatedUser = {
    ...user,
    balance: nextBal,
    updated_at: new Date().toISOString()
  };
  await saveUserRecord(env, updatedUser, true);
  return { prevBalance: currentBal, nextBalance, credited: cleanAmt };
}

async function handleSepayWebhook(request, env, url, origin) {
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
    bodyJson.code ||
    bodyJson.referenceCode ||
    `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  ).trim();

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

  // Only credit money on incoming transfers ("in") with positive amount
  if (transferType && transferType !== "in" && transferType !== "credit") {
    if (hasDb(env)) {
      await ensureSepayTables(env);
      await env.DB.prepare(`
        INSERT INTO sepay_transactions (
          sepay_tx_id, reference_code, gateway, account_number, transfer_type,
          transfer_amount, content, matched_username, credited_amount, status, raw_payload, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
      `).bind(
        txId, referenceCode || null, gateway, accountNumber || null, transferType,
        amount, content, null, 0, "ignored_outgoing", rawBody, new Date().toISOString()
      ).run();
    }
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

  const targetUser = await resolveTargetUserForSepay(env, bodyJson);
  if (!targetUser) {
    if (hasDb(env)) {
      await ensureSepayTables(env);
      await env.DB.prepare(`
        INSERT INTO sepay_transactions (
          sepay_tx_id, reference_code, gateway, account_number, transfer_type,
          transfer_amount, content, matched_username, credited_amount, status, raw_payload, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
      `).bind(
        txId, referenceCode || null, gateway, accountNumber || null, transferType,
        amount, content, null, 0, "unmatched_user", rawBody, new Date().toISOString()
      ).run();
    }
    return jsonRes({
      status: true,
      success: true,
      credited: false,
      message: "Đã nhận giao dịch SePay nhưng chưa khớp tài khoản người dùng (hãy ghi tên tài khoản trong nội dung chuyển khoản)",
      transaction_id: txId,
      amount
    }, 200, origin);
  }

  const creditRes = await creditUserBalanceFromSepay(env, targetUser, amount);

  if (hasDb(env)) {
    await ensureSepayTables(env);
    await env.DB.prepare(`
      INSERT INTO sepay_transactions (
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
          hasD1: hasDb(env)
        }, 200, origin);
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
        return await handleSepayWebhook(request, env, url, origin);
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
          parsed?.done_image ||
          parsed?.data?.done_image ||
          null;

        await logWebhookToD1(env, orderCode, sigValid, rawBody);
        if (orderCode && nextStatus) {
          await updateOrderStatusInD1(env, String(orderCode), String(nextStatus), { done_image: doneImage });
        }

        return jsonRes({ status: true, received: true, order_code: orderCode, status_updated: nextStatus || null }, 200, origin);
      }

      if (url.pathname.startsWith("/api/auth/")) {
        const authRes = await handleAuthRoutes(request, env, url, origin);
        if (authRes) return authRes;
      }

      if (!env.SHOULDCARE_API_KEY) {
        return jsonRes({ status: false, message: "Thiếu SHOULDCARE_API_KEY" }, 500, origin);
      }

      if (url.pathname.startsWith("/api/roblox/")) {
        const res = await handleRobloxRoutes(request, env, url, origin);
        if (res) return res;
      }

      if (url.pathname.startsWith("/api/orders/")) {
        const res = await handleOrderRoutes(request, env, url, origin);
        if (res) return res;
      }

      if (url.pathname.startsWith("/api/partner/")) {
        const res = await handlePartnerRoutes(request, env, url, origin);
        if (res) return res;
      }

      if (url.pathname.startsWith("/api/admin/") || url.pathname === "/api/wallet/credit") {
        const res = await handleAdminRoutes(request, env, url, origin);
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
