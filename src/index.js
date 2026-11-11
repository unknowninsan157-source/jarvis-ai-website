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

  if (planKey !== "lifetime") {
    try {
      const cyc = { daily: ["daily", 3650], monthly: ["monthly", 120], yearly: ["yearly", 10] }[planKey];
      const hdr = { "Content-Type": "application/json", Authorization: "Basic " + btoa(env.RAZORPAY_KEY_ID + ":" + env.RAZORPAY_KEY_SECRET) };
      let pid = "";
      const lr = await fetch("https://api.razorpay.com/v1/plans?count=100", { headers: hdr });
      const lj = await lr.json().catch(function () { return {}; });
      (lj.items || []).forEach(function (it) {
        if (!pid && it.period === cyc[0] && it.interval === 1 && it.item && it.item.amount === plan.amount && String(it.item.name).indexOf("JARVIS") === 0) pid = it.id;
      });
      if (!pid) {
        const cr = await fetch("https://api.razorpay.com/v1/plans", { method: "POST", headers: hdr, body: JSON.stringify({ period: cyc[0], interval: 1, item: { name: "JARVIS " + planKey.toUpperCase(), amount: plan.amount, currency: "INR" } }) });
        const cj = await cr.json().catch(function () { return {}; });
        if (cr.ok && cj.id) pid = cj.id;
      }
      if (pid) {
        const sr = await fetch("https://api.razorpay.com/v1/subscriptions", { method: "POST", headers: hdr, body: JSON.stringify({ plan_id: pid, total_count: cyc[1], quantity: 1, customer_notify: 1, notes: { gmail: gmail, plan: planKey, src: "web" } }) });
        const sj = await sr.json().catch(function () { return {}; });
        if (sr.ok && sj.id) return json({ status: "ok", auto: true, subId: sj.id, keyId: env.RAZORPAY_KEY_ID, amount: plan.amount, currency: "INR", gmail: gmail, plan: planKey });
      }
    } catch (e) {}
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


async function apkHmac(secret, msg) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sg = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg));
  return Array.from(new Uint8Array(sg)).map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
}
function sameStr(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function apkToken(request, env, ip) {
  if (!env.RAZORPAY_KEY_SECRET || !env.RAZORPAY_KEY_ID) return json({ status: "error", message: "Not available" }, 503);
  let b;
  try { b = await request.json(); } catch (e) { return json({ status: "error", message: "Bad request" }, 400); }
  const oid = String(b.order_id || ""), pid = String(b.payment_id || ""), sig = String(b.signature || "").toLowerCase(), sid = String(b.subscription_id || "");
  const isSub = /^sub_[A-Za-z0-9]+$/.test(sid);
  if ((!/^order_[A-Za-z0-9]+$/.test(oid) && !isSub) || !/^pay_[A-Za-z0-9]+$/.test(pid) || !/^[a-f0-9]{64}$/.test(sig)) return json({ status: "error", message: "Bad request" }, 400);
  const exp = await apkHmac(env.RAZORPAY_KEY_SECRET, isSub ? pid + "|" + sid : oid + "|" + pid);
  if (!sameStr(exp, sig)) return json({ status: "error", message: "Payment not verified" }, 403);
  const r = await fetch("https://api.razorpay.com/v1/payments/" + pid, { headers: { Authorization: "Basic " + btoa(env.RAZORPAY_KEY_ID + ":" + env.RAZORPAY_KEY_SECRET) } });
  const p = await r.json().catch(function () { return {}; });
  if (!r.ok || (!isSub && p.order_id !== oid) || (p.status !== "captured" && p.status !== "authorized") || Date.now() / 1000 - (p.created_at || 0) > 86400) return json({ status: "error", message: "Payment not verified" }, 403);
  const t = String(Date.now() + 600000);
  const mac = await apkHmac(env.RAZORPAY_KEY_SECRET, "apk|" + t + "|" + ip);
  return json({ status: "ok", url: "/api/apk/f?t=" + t + "&m=" + mac });
}
async function apkFile(url, env, ip) {
  const t = url.searchParams.get("t") || "", m = url.searchParams.get("m") || "";
  if (!/^\d{13}$/.test(t) || Number(t) < Date.now() || !env.RAZORPAY_KEY_SECRET || !env.APK_DOWNLOAD_URL) return json({ status: "error", message: "Link expired" }, 403);
  const exp = await apkHmac(env.RAZORPAY_KEY_SECRET, "apk|" + t + "|" + ip);
  if (!sameStr(exp, m)) return json({ status: "error", message: "Link expired" }, 403);
  return new Response(null, { status: 302, headers: { Location: env.APK_DOWNLOAD_URL, "Cache-Control": "no-store" } });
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
        } else if (path === "/api/apk" && request.method === "POST") res = await apkToken(request, env, ip);
    else if (path === "/api/apk/f" && request.method === "GET") res = await apkFile(url, env, ip);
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
