const DURATION_MS = 10 * 60 * 1000;

const PLANS = {
  daily: { amount: 9900, display: "\u20B999" },
  monthly: { amount: 19900, display: "\u20B9199" },
  yearly: { amount: 189900, display: "\u20B91899" },
  lifetime: { amount: 999900, display: "\u20B99999" },
};

const VALID_PRICES = [
  { currency: "INR", amount: 99900 },
  { currency: "USD", amount: 2900 },
  { currency: "USD", amount: 1200 },
];

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function getCountry(request) {
  const c = request.cf && request.cf.country;
  if (c && /^[A-Za-z]{2}$/.test(c)) {
    const code = c.toUpperCase();
    if (code !== "XX" && code !== "T1") return code;
  }
  return null;
}

function getIP(request) {
  return request.headers.get("CF-Connecting-IP") || "";
}

async function checkVPN(ip, apiKey) {
  if (!ip || !apiKey) return false;
  try {
    const res = await fetch(`https://proxycheck.io/v2/${ip}?key=${apiKey}&vpn=1`);
    const data = await res.json();
    return !!(data[ip] && data[ip].proxy === "yes");
  } catch {
    return false;
  }
}

function isValidPayment(currency, amount) {
  return VALID_PRICES.some((p) => p.currency === currency && amount >= p.amount);
}

function validEmail(e) {
  return /^[^@\s]{1,64}@[^@\s]{1,200}\.[^@\s]{2,20}$/.test(e);
}

async function detectRegion(request, env) {
  try {
    const country = getCountry(request);
    const isVPN = await checkVPN(getIP(request), env.PROXYCHECK_API_KEY);
    return json({ status: "ok", country, isVPN, plans: PLANS });
  } catch {
    return json({ status: "ok", country: "IN", isVPN: false, plans: PLANS });
  }
}

async function createOrder(request, env) {
  const body = await request.json().catch(() => ({}));
  const plan = PLANS[String(body.plan || "")];
  const gmail = String(body.gmail || "").trim().toLowerCase();

  if (!plan) {
    return json({ status: "error", message: "Please select a plan." }, 400);
  }
  if (!validEmail(gmail)) {
    return json({ status: "error", message: "Please enter a valid Gmail address." }, 400);
  }

  const isVPN = await checkVPN(getIP(request), env.PROXYCHECK_API_KEY);
  if (isVPN) {
    return json({
      status: "vpn_detected",
      message: "VPN or Proxy detected. Please turn off your VPN and try again.",
    });
  }

  const auth = btoa(env.RAZORPAY_KEY_ID + ":" + env.RAZORPAY_KEY_SECRET);
  const orderRes = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Basic " + auth,
    },
    body: JSON.stringify({
      amount: plan.amount,
      currency: "INR",
      payment_capture: 1,
      notes: { gmail: gmail, plan: String(body.plan), src: "web" },
    }),
  });

  const order = await orderRes.json();

  if (!orderRes.ok) {
    return json(
      { status: "error", message: order.error ? order.error.description : "Order creation failed" },
      500
    );
  }

  return json({
    status: "ok",
    orderId: order.id,
    keyId: env.RAZORPAY_KEY_ID,
    amount: order.amount,
    currency: order.currency,
    gmail: gmail,
    plan: String(body.plan),
  });
}

async function hmacHex(secret, body) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function verifySignature(secret, body, signature) {
  if (!signature || !secret) return false;
  return (await hmacHex(secret, body)) === signature;
}

async function webhook(request, env) {
  const bodyText = await request.text();
  const valid = await verifySignature(
    env.RAZORPAY_WEBHOOK_SECRET,
    bodyText,
    request.headers.get("x-razorpay-signature")
  );

  if (!valid) {
    return json({ status: "error", message: "Invalid signature" }, 400);
  }

  const body = JSON.parse(bodyText);

  if (body.event === "payment.captured" || body.event === "payment_link.paid") {
    const p = body.payload && body.payload.payment && body.payload.payment.entity;
    const hasGmail = !!(p && p.notes && p.notes.gmail);
    if (p && p.contact && !hasGmail && isValidPayment(p.currency, p.amount)) {
      const phone = String(p.contact).replace(/[^0-9]/g, "").slice(-10);
      await env.DB.prepare(
        "INSERT OR REPLACE INTO payments (phone, paid_at, amount, currency, claimed) VALUES (?1, ?2, ?3, ?4, 0)"
      )
        .bind(phone, Date.now(), p.amount, p.currency)
        .run();
    }
  }

  return json({ status: "ok" });
}

async function mintKey(env, amount, currency, phone, demo) {
  try {
    const body = JSON.stringify({ amount: amount, currency: currency, phone: phone, demo: !!demo });
    const hex = await hmacHex(env.INTERNAL_SECRET, body);
    const res = await env.API.fetch("https://api.internal/internal/mint", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-sig": hex },
      body: body,
    });
    const j = await res.json();
    return j && j.ok ? j.key : null;
  } catch (e) {
    return null;
  }
}

async function getKey(request, env) {
  const body = await request.json().catch(() => ({}));
  const input = String(body.phone || "").trim();

  if (!input) {
    return json({ status: "error", message: "Phone number required" }, 400);
  }

  if (env.TEST_BYPASS_CODE && input === env.TEST_BYPASS_CODE) {
    const demoKey = await mintKey(env, 0, "INR", "test", true);
    if (!demoKey) return json({ status: "error", message: "Key server unreachable" }, 502);
    return json({ status: "ok", accessKey: demoKey, downloadUrl: env.APK_DOWNLOAD_URL });
  }

  const phone = input.replace(/[^0-9]/g, "").slice(-10);

  const row = await env.DB.prepare("SELECT paid_at, claimed, amount, currency FROM payments WHERE phone = ?1")
    .bind(phone)
    .first();

  if (!row) return json({ status: "not_found" });
  if (row.claimed === 1) return json({ status: "claimed" });
  if (Date.now() - row.paid_at > DURATION_MS) return json({ status: "expired" });

  const upd = await env.DB.prepare("UPDATE payments SET claimed = 1 WHERE phone = ?1 AND claimed = 0")
    .bind(phone)
    .run();

  if (!upd.meta || upd.meta.changes !== 1) {
    return json({ status: "claimed" });
  }

  const paidKey = await mintKey(env, row.amount, row.currency, phone, false);
  if (!paidKey) {
    await env.DB.prepare("UPDATE payments SET claimed = 0 WHERE phone = ?1").bind(phone).run();
    return json({ status: "error", message: "Key server busy. Please try again in a minute." }, 502);
  }
  return json({ status: "ok", accessKey: paidKey, downloadUrl: env.APK_DOWNLOAD_URL });
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;

    try {
      if (path === "/api/detect-region" && request.method === "GET") return await detectRegion(request, env);
      if (path === "/api/create-order" && request.method === "POST") return await createOrder(request, env);
      if (path === "/api/get-key" && request.method === "POST") return await getKey(request, env);
      if (path === "/api/apk" && request.method === "GET") return json({ status: "ok", url: env.APK_DOWNLOAD_URL || "" });
      if (path === "/api/webhook" && request.method === "POST") return await webhook(request, env);
    } catch (err) {
      return json({ status: "error", message: "Something went wrong. Please try again." }, 500);
    }

    return env.ASSETS.fetch(request);
  },
};
