const PLANS = {
  daily: { amount: 9900 },
  monthly: { amount: 19900 },
  yearly: { amount: 189900 },
  lifetime: { amount: 999900 },
};

const mem = new Map();
function hit(key, max, winMs) {
  const now = Date.now();
  const e = mem.get(key);
  if (!e || e.r < now) {
    if (mem.size > 3000) mem.clear();
    mem.set(key, { n: 1, r: now + winMs });
    return true;
  }
  e.n += 1;
  return e.n <= max;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function getIP(request) {
  return request.headers.get("CF-Connecting-IP") || "";
}

async function checkVPN(ip, apiKey) {
  if (!ip || !apiKey) return false;
  try {
    const res = await fetch("https://proxycheck.io/v2/" + ip + "?key=" + apiKey + "&vpn=1");
    const data = await res.json();
    return !!(data[ip] && data[ip].proxy === "yes");
  } catch (e) {
    return false;
  }
}

function validEmail(e) {
  return /^[^@\s]{1,64}@[^@\s]{1,200}\.[^@\s]{2,20}$/.test(e);
}

async function detectRegion(request, env) {
  const isVPN = await checkVPN(getIP(request), env.PROXYCHECK_API_KEY);
  return json({ status: "ok", isVPN: isVPN });
}

async function createOrder(request, env) {
  const body = await request.json().catch(() => ({}));
  const planKey = String(body.plan || "");
  const plan = PLANS[planKey];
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
    headers: { "Content-Type": "application/json", Authorization: "Basic " + auth },
    body: JSON.stringify({
      amount: plan.amount,
      currency: "INR",
      payment_capture: 1,
      notes: { gmail: gmail, plan: planKey, src: "web" },
    }),
  });

  const order = await orderRes.json();
  if (!orderRes.ok) {
    return json({ status: "error", message: "Unable to start payment. Please try again." }, 500);
  }

  return json({
    status: "ok",
    orderId: order.id,
    keyId: env.RAZORPAY_KEY_ID,
    amount: order.amount,
    currency: order.currency,
    gmail: gmail,
    plan: planKey,
  });
}

function blockedPath(path) {
  if (/(^|\/)\./.test(path)) return true;
  if (/^\/(src|functions|node_modules|api-old)(\/|$)/i.test(path)) return true;
  if (/\/(wrangler\.jsonc?|package(-lock)?\.json|vercel\.json|readme\.md)$/i.test(path)) return true;
  if (/\.(map|env|bak|orig|log)$/i.test(path)) return true;
  return false;
}

function randNonce() {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return Array.from(a).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function secure(res, nonce) {
  const h = new Headers(res.headers);
  h.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains");
  h.set("X-Content-Type-Options", "nosniff");
  h.set("X-Frame-Options", "DENY");
  h.set("Referrer-Policy", "strict-origin-when-cross-origin");
  h.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), usb=(), interest-cohort=()");
  h.set("X-XSS-Protection", "1; mode=block");
  h.set("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
  if (nonce) {
    h.set(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self' 'nonce-" + nonce + "' https://checkout.razorpay.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://img.youtube.com https://*.razorpay.com; media-src 'self'; frame-src https://api.razorpay.com https://checkout.razorpay.com; connect-src 'self' https://lumberjack.razorpay.com https://api.razorpay.com https://checkout.razorpay.com; form-action 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'"
    );
  } else if (!h.get("Content-Security-Policy")) {
    h.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  }
  return h;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const ip = getIP(request);

    try {
      if (blockedPath(path)) {
        return new Response("Not found", { status: 404, headers: secure(new Response(null), null) });
      }

      if (path.indexOf("/api/") === 0) {
        if (!hit("a:" + ip, 40, 60000)) {
          return new Response(JSON.stringify({ status: "error", message: "Too many requests. Please wait a minute." }), {
            status: 429,
            headers: secure(new Response(null, { headers: { "Content-Type": "application/json", "Retry-After": "60" } }), null),
          });
        }
        let res = null;
        if (path === "/api/detect-region" && request.method === "GET") res = await detectRegion(request, env);
        else if (path === "/api/create-order" && request.method === "POST") {
          if (!hit("o:" + ip, 8, 60000)) res = json({ status: "error", message: "Too many attempts. Please wait a minute." }, 429);
          else res = await createOrder(request, env);
        } else if (path === "/api/apk" && request.method === "GET") res = json({ status: "ok", url: env.APK_DOWNLOAD_URL || "" });
        else res = json({ status: "error", message: "Not found" }, 404);
        return new Response(res.body, { status: res.status, headers: secure(res, null) });
      }

      const asset = await env.ASSETS.fetch(request);
      const ct = asset.headers.get("content-type") || "";
      if (ct.indexOf("text/html") === 0) {
        const nonce = randNonce();
        let t = await asset.text();
        t = t.replace(/<script/g, '<script nonce="' + nonce + '"');
        const h = secure(asset, nonce);
        h.set("Cache-Control", "no-cache");
        h.delete("Content-Length");
        return new Response(t, { status: asset.status, headers: h });
      }
      return new Response(asset.body, { status: asset.status, headers: secure(asset, null) });
    } catch (err) {
      return new Response(JSON.stringify({ status: "error", message: "Something went wrong. Please try again." }), {
        status: 500,
        headers: secure(new Response(null, { headers: { "Content-Type": "application/json" } }), null),
      });
    }
  },
};
