/**
 * kawikalopez.com: order lookup.
 *
 * A Google Apps Script web app, separate from the cart's checkout (gas/checkout.gs), so the cart
 * can't break because of this one. The /orders page calls it. A buyer types the email they used
 * at checkout and gets a link by email; the link shows every print order made with that email.
 * No accounts and no passwords.
 *
 * Orders are Stripe Checkout Sessions. Cart checkouts and payment links both make them, so both
 * show here, each session as its own order. Holiday gift box sessions (metadata.source "bh-gift")
 * are left out. Status lives in each session's metadata, set by Claude with tools/orders.py:
 *   order_status   received (the default) | shipped | ready-for-pickup | picked-up | refunded
 *   carrier        usps | ups | fedex (shipped only)
 *   tracking       the tracking number (shipped only)
 *   status_date    the day the status was set, in Hawaiʻi
 *
 * Requests (POST, body JSON, sent as text/plain so the browser skips the CORS preflight):
 *   {"action": "link", "mode": "test" | "live", "email": "..."}
 *     -> {"ok": true}, whether or not that email has ordered and whether or not a link was sent.
 *        A link goes out only when the email has orders, at most once per address per ten
 *        minutes, and only under the hourly caps below. {"error": "..."} only for an email that
 *        isn't an email, or when Stripe can't be reached.
 *   {"action": "orders", "token": "..."}
 *     -> {"orders": [{date, total, currency, status, label, status_date, carrier, tracking,
 *         tracking_url, delivery, ship_to: {name, city}, lines: [{name, size, material, qty}]}]}
 *        newest first, or {"error": "expired"} when the link is unknown or past its 24 hours.
 *        Never a street address, phone number or email.
 *
 * Links carry no personal data. They look like https://kawikalopez.com/orders?t=<random token>. Script
 * Properties keep only a keyed hash of the token (link_<hash>) with the email, mode and expiry,
 * and every request clears out the expired ones. LINK_SECRET, the hash key, makes itself on the
 * first request. Stripe matches emails exactly, letter case included, and keeps them as the buyer
 * typed them, so the lookup tries the lowercase email, the email as typed here, and every spelling
 * Stripe's customer search (which ignores case) finds for it.
 *
 * DEPLOY (one time)
 *   1. script.google.com, signed in as kawika@elevatemediahi.com, New project.
 *      Name it "kawikalopez.com orders".
 *   2. Replace the sample code with this file. Save.
 *   3. Project Settings (gear) > Script Properties > add
 *        STRIPE_LIVE_KEY   CHECKOUT_LIVE_KEY from ~/.claude/credentials/kawikalopez-stripe.env
 *        STRIPE_TEST_KEY   CHECKOUT_TEST_KEY from the same file
 *        RESEND_API_KEY    RESEND_API_KEY from ~/.claude/credentials/resend-kawikalopez.env
 *      (the checkout's restricted keys. Checkout Sessions write covers reading sessions and their
 *      line items, and Customers write covers the customer search)
 *      Optional: BASE_TEST, the site address test links point to (default http://localhost:8781/).
 *   4. Deploy > New deployment > type Web app. Execute as: Me. Who has access: Anyone.
 *   5. Authorise when asked. Copy the Web app URL ending in /exec into data/site.yml as
 *      orders.endpoint, rebuild, push.
 *
 * CHANGING IT LATER
 *   Deploy > Manage deployments > pencil > Version: New version. "New deployment" mints a new URL.
 *
 * Tested locally by tools/orders_dev.mjs --check, against the Stripe sandbox with Resend faked.
 */

var STRIPE_VERSION = "2026-03-25.dahlia";
var BASE = { test: "http://localhost:8781/", live: "https://kawikalopez.com/" };
var FROM = "Kawika Lopez Photography <info@kawikalopez.com>";
var REPLY_TO = "info@kawikalopez.com";
var LINK_HOURS = 24;
var PER_EMAIL_SECONDS = 600;     // one link email per address per ten minutes
var LOOKUPS_PER_HOUR = 100;      // Stripe lookups for link requests, all addresses together
var LINKS_PER_HOUR = 30;         // link emails sent, all addresses together
var STATUSES = { received: "Order received", shipped: "Shipped", "ready-for-pickup": "Ready for pickup",
  "picked-up": "Picked up", refunded: "Refunded" };
var CARRIERS = {
  usps: { name: "USPS", url: "https://tools.usps.com/go/TrackConfirmAction?tLabels=" },
  ups: { name: "UPS", url: "https://www.ups.com/track?tracknum=" },
  fedex: { name: "FedEx", url: "https://www.fedex.com/fedextrack/?trknbr=" }
};

function doGet() {
  return json_({ ok: true, service: "kawikalopez.com orders" });
}

function doPost(e) {
  var req = {};
  try {
    req = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    if (req.action === "link") return json_(link_(req));
    if (req.action === "orders") return json_(orders_(req));
    throw new Error("unknown action " + req.action);
  } catch (err) {
    var msg = String(err && err.message || err);
    console.error(msg);
    var say = msg.indexOf("CUSTOMER:") === 0 ? msg.slice(9)
      : req.action === "orders" ? "We couldn't load your orders just now. Please try again in a few minutes."
      : "We couldn't look that up just now. Please try again in a few minutes.";
    return json_({ error: say });
  }
}

/* Key and site address for a mode. */
function env_(mode) {
  mode = mode === "live" ? "live" : mode === "test" ? "test" : null;
  if (!mode) throw new Error("bad mode");
  var props = PropertiesService.getScriptProperties();
  var key = props.getProperty(mode === "live" ? "STRIPE_LIVE_KEY" : "STRIPE_TEST_KEY");
  if (!key) throw new Error("no " + mode + " key in Script Properties");
  var base = props.getProperty(mode === "live" ? "BASE_LIVE" : "BASE_TEST") || BASE[mode];
  return { mode: mode, key: key, base: base };
}

/* Someone asked for a link. The answer is {ok: true} whatever happens after the email checks. */
function link_(req) {
  var typed = String(req.email || "").trim();
  var email = typed.toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("CUSTOMER:Please type the email you used at checkout.");
  }
  var env = env_(req.mode);
  var props = PropertiesService.getScriptProperties();
  sweep_(props);
  var cache = CacheService.getScriptCache();
  var secret = secret_(props);
  var who = "ol_" + env.mode + "_" + hmac_(secret, email);
  if (cache.get(who)) return { ok: true };
  cache.put(who, "1", PER_EMAIL_SECONDS);
  if (!count_(cache, "lookups", LOOKUPS_PER_HOUR)) { console.warn("lookup cap reached"); return { ok: true }; }

  var found = find_(env.key, email, typed);
  if (!found.length || !count_(cache, "links", LINKS_PER_HOUR)) {
    if (found.length) console.warn("link cap reached");
    // About as long as sending takes, so the answer's timing says nothing either.
    Utilities.sleep(300 + Math.floor(Math.random() * 500));
    return { ok: true };
  }

  var token = Utilities.getUuid().replace(/-/g, "") + Utilities.getUuid().replace(/-/g, "");
  var rec = { email: email, mode: env.mode, exp: Date.now() + LINK_HOURS * 3600 * 1000 };
  if (typed !== email) rec.typed = typed;
  props.setProperty("link_" + hmac_(secret, token), JSON.stringify(rec));
  try {
    send_(email, env.base + "orders?t=" + token, env.mode === "test");
  } catch (err) {
    console.error("link email: " + (err && err.message || err));
  }
  return { ok: true };
}

/* A link was opened. Returns the orders for its email, newest first. */
function orders_(req) {
  var token = String(req.token || "");
  if (!/^[a-f0-9]{64}$/.test(token)) return { error: "expired" };
  var props = PropertiesService.getScriptProperties();
  sweep_(props);
  var raw = props.getProperty("link_" + hmac_(secret_(props), token));
  var rec = raw ? JSON.parse(raw) : null;
  if (!rec || !(rec.exp > Date.now())) return { error: "expired" };
  var env = env_(rec.mode);
  return { orders: find_(env.key, rec.email, rec.typed || rec.email).map(function (s) { return order_(env.key, s); }) };
}

/* Paid print orders for an email, meaning every Checkout Session under any spelling of it except gift boxes. */
function find_(key, email, typed) {
  var spellings = [email];
  if (typed && spellings.indexOf(typed) < 0) spellings.push(typed);
  if (!/['"\\]/.test(email)) {
    var q = encodeURIComponent("email:'" + email + "'");
    stripe_(key, "customers/search?limit=100&query=" + q).data.forEach(function (c) {
      if (c.email && c.email.toLowerCase() === email && spellings.indexOf(c.email) < 0) spellings.push(c.email);
    });
  }
  var seen = {}, out = [];
  spellings.forEach(function (addr) {
    var after = "";
    for (var page = 0; page < 3; page++) {
      var res = stripe_(key, "checkout/sessions?status=complete&limit=100" +
        "&customer_details%5Bemail%5D=" + encodeURIComponent(addr) +
        "&expand%5B%5D=data.line_items&expand%5B%5D=data.shipping_cost.shipping_rate" +
        (after ? "&starting_after=" + after : ""));
      res.data.forEach(function (s) {
        if (seen[s.id]) return;
        seen[s.id] = true;
        var paid = s.payment_status === "paid" || s.payment_status === "no_payment_required";
        if (paid && (s.metadata || {}).source !== "bh-gift") out.push(s);
      });
      if (!res.has_more || !res.data.length) break;
      after = res.data[res.data.length - 1].id;
    }
  });
  out.sort(function (a, b) { return b.created - a.created; });
  return out;
}

/* What the buyer sees of one order. The ship-to name and city only, never the street. */
function order_(key, s) {
  var m = s.metadata || {};
  var status = STATUSES.hasOwnProperty(m.order_status) ? m.order_status : "received";
  var items = s.line_items || { data: [], has_more: false };
  var lines = items.has_more ? stripe_(key, "checkout/sessions/" + s.id + "/line_items?limit=100").data : items.data;
  var o = {
    date: hiDate_(s.created * 1000), total: s.amount_total, currency: s.currency,
    status: status, label: STATUSES[status], status_date: status === "received" ? "" : (m.status_date || ""),
    lines: lines.map(function (li) {
      var pm = (li.price && li.price.metadata) || {};
      return { name: li.description || "", size: pm.size || "", material: pm.material || "", qty: li.quantity };
    })
  };
  var carrier = CARRIERS[m.carrier];
  if (status === "shipped" && m.tracking) {
    o.tracking = m.tracking;
    if (carrier) {
      o.carrier = carrier.name;
      o.tracking_url = carrier.url + encodeURIComponent(m.tracking);
    }
  }
  var rate = s.shipping_cost && s.shipping_cost.shipping_rate;
  if (rate && rate.display_name) o.delivery = rate.display_name;
  var sd = (s.collected_information && s.collected_information.shipping_details) || s.shipping_details;
  if (sd && (sd.name || (sd.address && sd.address.city))) {
    o.ship_to = { name: sd.name || "", city: (sd.address && sd.address.city) || "" };
  }
  return o;
}

/* The link email, through Resend. */
function send_(to, url, test) {
  var key = PropertiesService.getScriptProperties().getProperty("RESEND_API_KEY");
  if (!key) throw new Error("no RESEND_API_KEY in Script Properties");
  var text = [
    "Aloha,",
    "",
    "Here's your link to see your print orders from kawikalopez.com and where each one is. It works for the next " + LINK_HOURS + " hours.",
    "",
    url,
    "",
    "If you didn't ask for this, you can ignore it.",
    "",
    "Questions about an order? Just reply to this email.",
    "",
    "Kawika Lopez Photography",
    "kawikalopez.com"
  ].join("\n");
  var html = '<div style="font-family:Helvetica,Arial,sans-serif;font-size:16px;line-height:1.5;color:#1b1a18;max-width:520px">' +
    "<p>Aloha,</p>" +
    "<p>Here's your link to see your print orders from kawikalopez.com and where each one is. It works for the next " + LINK_HOURS + " hours.</p>" +
    '<p style="margin:28px 0"><a href="' + url + '" style="background:#0e5566;color:#ffffff;padding:14px 22px;text-decoration:none;border-radius:2px;display:inline-block">See my orders</a></p>' +
    '<p style="font-size:14px;color:#57534c">Or copy this into your browser.<br>' + url + "</p>" +
    "<p>If you didn't ask for this, you can ignore it.</p>" +
    "<p>Questions about an order? Just reply to this email.</p>" +
    "<p>Kawika Lopez Photography<br>kawikalopez.com</p></div>";
  var res = UrlFetchApp.fetch("https://api.resend.com/emails", {
    method: "post", muteHttpExceptions: true, contentType: "application/json",
    headers: { Authorization: "Bearer " + key },
    payload: JSON.stringify({ from: FROM, to: [to], reply_to: REPLY_TO,
      subject: (test ? "[Test] " : "") + "Your orders at kawikalopez.com", text: text, html: html })
  });
  if (res.getResponseCode() >= 300) throw new Error("Resend: HTTP " + res.getResponseCode() + " " + res.getContentText().slice(0, 200));
}

/* The hash key for links and rate limits, made once and kept in Script Properties. */
function secret_(props) {
  var s = props.getProperty("LINK_SECRET");
  if (s) return s;
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    s = props.getProperty("LINK_SECRET");
    if (!s) {
      s = Utilities.getUuid() + Utilities.getUuid() + Utilities.getUuid();
      props.setProperty("LINK_SECRET", s);
    }
  } finally {
    lock.releaseLock();
  }
  return s;
}

/* Clears out links past their expiry. */
function sweep_(props) {
  var all = props.getProperties(), now = Date.now();
  Object.keys(all).forEach(function (k) {
    if (k.indexOf("link_") !== 0) return;
    var rec = null;
    try { rec = JSON.parse(all[k]); } catch (e) { /* unreadable, so gone */ }
    if (!rec || !(rec.exp > now)) props.deleteProperty(k);
  });
}

/* An hourly counter. False once it's at the cap. */
function count_(cache, name, cap) {
  var k = "ol_" + name + "_" + Math.floor(Date.now() / 3600000);
  var n = Number(cache.get(k) || 0);
  if (n >= cap) return false;
  cache.put(k, String(n + 1), 3700);
  return true;
}

function hmac_(secret, value) {
  return Utilities.computeHmacSha256Signature(value, secret).map(function (b) {
    return ("0" + (b & 255).toString(16)).slice(-2);
  }).join("");
}

/* A date in Hawaiʻi (always UTC-10, no daylight saving), as YYYY-MM-DD. */
function hiDate_(ms) {
  return new Date(ms - 10 * 3600 * 1000).toISOString().slice(0, 10);
}

/* Reads only. This script never changes anything in Stripe; tools/orders.py sets statuses. */
function stripe_(key, path) {
  var res = UrlFetchApp.fetch("https://api.stripe.com/v1/" + path, { method: "get", muteHttpExceptions: true,
    headers: { Authorization: "Bearer " + key, "Stripe-Version": STRIPE_VERSION } });
  var body = JSON.parse(res.getContentText());
  if (res.getResponseCode() >= 300) throw new Error("Stripe " + path.split("?")[0] + ": " + (body.error && body.error.message));
  return body;
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
