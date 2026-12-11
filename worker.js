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

    const r = await callShouldcare(env, "/orders/robux-120h", {
      method: "POST",
      body: payload,
      idempotencyKey
    });
    return jsonRes(r.data, r.status, origin);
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

    const r = await callShouldcare(env, "/orders/robux-plus", {
      method: "POST",
      body: payload,
      idempotencyKey
    });
    return jsonRes(r.data, r.status, origin);
  }

  if (url.pathname === "/api/orders/status" && request.method === "GET") {
    const orderCode = (url.searchParams.get("order_code") || "").trim();
    if (!orderCode) {
      return jsonRes({ status: false, message: "Thiếu order_code" }, 400, origin);
    }
    const r = await callShouldcare(env, `/orders/status?order_code=${encodeURIComponent(orderCode)}`);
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
    return jsonRes(r.data, r.status, origin);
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
        hasWebhookSecret: Boolean(env.WEBHOOK_SECRET)
      }, 200, origin);
    }

    if (url.pathname === "/api/webhook/shouldcare" && request.method === "POST") {
      const rawBody = await request.text();
      const sigHeader =
        request.headers.get("X-Signature") ||
        request.headers.get("X-Hub-Signature-256") ||
        request.headers.get("Signature") ||
        "";

      if (env.WEBHOOK_SECRET && sigHeader) {
        const valid = await verifyHmacSha256(env.WEBHOOK_SECRET, rawBody, sigHeader);
        if (!valid) {
          return jsonRes({ status: false, message: "Chữ ký webhook không hợp lệ" }, 401, origin);
        }
      }

      let parsed = null;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        parsed = { raw: rawBody };
      }

      return jsonRes({ status: true, received: true, event: parsed }, 200, origin);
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
