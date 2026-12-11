const API_BASE = "https://shopshouldcare.com/api/v1";

const MIN_120H_ROBUX = 70;
const MIN_PLUS_ROBUX = 65;

function corsHeaders(origin = "*") {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Idempotency-Key, Idempotency-Key, X-Signature",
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
    return { ok: res.ok, status: res.status, data: { raw: text } };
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
async function handleRobloxRoutes(request, env, url, origin) {
  let username = (url.searchParams.get("username") || "").trim();
  if (!username && request.method === "POST") {
    const body = await readJsonBody(request);
    username = String(body?.username || "").trim();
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

    return jsonRes({
      ...r.data,
      local_order_code: localCode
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

    return jsonRes({
      ...r.data,
      local_order_code: localCode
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
  if (url.pathname === "/api/partner/me" && request.method === "GET") {
    const r = await callShouldcare(env, "/partner/me");
    return jsonRes(r.data, r.status, origin);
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

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "*";
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    const url = new URL(request.url);
    if (url.pathname === "/api/health") {
      return jsonRes({
        status: true,
        message: "Worker sẵn sàng",
        hasApiKey: Boolean(env.SHOULDCARE_API_KEY),
        hasWebhookSecret: Boolean(env.WEBHOOK_SECRET),
        hasD1: hasDb(env)
      }, 200, origin);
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

    return jsonRes({ status: false, message: "Route không tồn tại", path: url.pathname }, 404, origin);
  }
};
      
