// Runs gas/orders.gs locally with the Apps Script services stubbed, against the Stripe sandbox.
//
//   node tools/orders_dev.mjs            the order lookup on http://localhost:8783/ for the local page
//   node tools/orders_dev.mjs --check    scenario checks, then exit (non-zero on any failure)
//
// Resend is faked, so no email ever leaves this machine. The server prints each link email's link
// instead, so the page can be tried. Test mode only, with CHECKOUT_TEST_KEY (the checkout's
// restricted sandbox key) from ~/.claude/credentials/kawikalopez-stripe.env.
// Build the page against it with KL_ORDERS_ENDPOINT=http://localhost:8783/ (see tools/build.py),
// then rebuild without it.
import { readFileSync } from "fs";
import { execFileSync } from "child_process";
import { createServer } from "http";
import { homedir } from "os";
import crypto from "crypto";
import vm from "vm";

const PORT = Number(process.env.PORT || 8783);
const CHECK = process.argv.includes("--check");
const root = new URL("..", import.meta.url).pathname;
const env = Object.fromEntries(readFileSync(homedir() + "/.claude/credentials/kawikalopez-stripe.env", "utf8")
  .split("\n").filter(l => l.includes("=") && !l.trim().startsWith("#"))
  .map(l => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]));
if (!/^rk_test_/.test(env.CHECKOUT_TEST_KEY || "")) throw new Error("CHECKOUT_TEST_KEY is missing or not a restricted test key");
const props = { STRIPE_TEST_KEY: env.CHECKOUT_TEST_KEY, RESEND_API_KEY: "re_fake_for_local_tests",
  BASE_TEST: process.env.BASE_TEST || "http://localhost:8781/" };

// UrlFetchApp is synchronous in Apps Script; curl keeps it synchronous here. Resend never gets called.
const mail = [];
const UrlFetchApp = {
  fetch(url, o = {}) {
    if (url.startsWith("https://api.resend.com/")) {
      const m = JSON.parse(o.payload);
      mail.push({ m, auth: o.headers.Authorization });
      if (!CHECK) console.log("LINK EMAIL (faked) to", m.to.join(", "), "|", m.subject, "|", /https?:\/\/\S+\?t=[a-f0-9]+/.exec(m.text)[0]);
      return { getResponseCode: () => 200, getContentText: () => '{"id":"fake"}' };
    }
    if (!url.startsWith("https://api.stripe.com/")) throw new Error("unexpected fetch " + url);
    if ((o.method || "get").toLowerCase() !== "get") throw new Error("orders.gs must only read Stripe");
    const args = ["-s", "-g", "-X", "GET", "-w", "\n%{http_code}"];
    for (const [k, v] of Object.entries(o.headers || {})) args.push("-H", `${k}: ${v}`);
    const out = execFileSync("curl", [...args, url], { encoding: "utf8", maxBuffer: 1 << 26 });
    const i = out.lastIndexOf("\n");
    return { getResponseCode: () => Number(out.slice(i + 1)), getContentText: () => out.slice(0, i) };
  }
};
const cache = new Map();   // key -> [value, expires]
let slept = 0;
const sandbox = {
  UrlFetchApp, console, encodeURIComponent, Date, Math, JSON,
  PropertiesService: { getScriptProperties: () => ({
    getProperty: k => props[k] ?? null, setProperty: (k, v) => { props[k] = String(v); },
    deleteProperty: k => { delete props[k]; }, getProperties: () => ({ ...props }) }) },
  CacheService: { getScriptCache: () => ({
    get: k => { const e = cache.get(k); return e && e[1] > Date.now() ? e[0] : null; },
    put: (k, v, s) => cache.set(k, [String(v), Date.now() + (s || 600) * 1000]) }) },
  LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
  Utilities: {
    getUuid: () => crypto.randomUUID(),
    sleep: ms => { slept += ms; },
    // Apps Script returns signed bytes.
    computeHmacSha256Signature: (value, key) => [...crypto.createHmac("sha256", key).update(value).digest()].map(b => b > 127 ? b - 256 : b)
  },
  ContentService: {
    MimeType: { JSON: "application/json" },
    createTextOutput: text => ({ text, setMimeType() { return this; } })
  }
};
vm.createContext(sandbox);
vm.runInContext(readFileSync(root + "gas/orders.gs", "utf8"), sandbox);
const post = body => sandbox.doPost({ postData: { contents: JSON.stringify(body) } }).text;

if (!CHECK) {
  createServer((req, res) => {
    const cors = { "Access-Control-Allow-Origin": "*", "Content-Type": "application/json" };
    if (req.method !== "POST") { res.writeHead(200, cors); res.end(sandbox.doGet().text); return; }
    let body = "";
    req.on("data", c => body += c);
    req.on("end", () => {
      const out = sandbox.doPost({ postData: { contents: body } }).text;
      console.log("POST", JSON.parse(body || "{}").action, "->", out.slice(0, 100));
      res.writeHead(200, cors);
      res.end(out);
    });
  }).listen(PORT, () => console.log(`order lookup dev server on http://localhost:${PORT}/ (test mode, Resend faked)`));
} else {
  let fails = 0, passes = 0;
  const eq = (name, got, want) => {
    const ok = JSON.stringify(got) === JSON.stringify(want); ok ? passes++ : fails++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`}`);
  };
  const stripe = path => JSON.parse(execFileSync("curl", ["-s", "-g", "https://api.stripe.com/v1/" + path,
    "-H", "Authorization: Bearer " + env.CHECKOUT_TEST_KEY, "-H", "Stripe-Version: 2026-03-25.dahlia"], { encoding: "utf8" }));
  const tool = (...a) => execFileSync("python3", [root + "tools/orders.py", "--mode", "test", ...a], { encoding: "utf8" });
  const tokenOf = m => /\?t=([a-f0-9]{64})/.exec(m.text)[1];
  const OK = JSON.stringify({ ok: true });

  // The sandbox's own test orders. kawika@elevatemediahi.com has cart orders; the payment link
  // order below was bought as Order.Lookup-Test@Example.com (Stripe keeps the case as typed);
  // jennifer@touchahearthawaii.org has only gift box orders.
  const CART = "kawika@elevatemediahi.com", MIXED = "Order.Lookup-Test@Example.com", GIFT = "jennifer@touchahearthawaii.org";
  eq("doGet answers", JSON.parse(sandbox.doGet().text).service, "kawikalopez.com orders");

  // 1. A buyer with cart orders gets one link email.
  eq("link request answer", post({ action: "link", mode: "test", email: "  Kawika@ElevateMediaHI.com " }), OK);
  eq("one link email", mail.length, 1);
  const m1 = mail[0].m;
  eq("from, reply-to, to", [m1.from, m1.reply_to, m1.to], ["Kawika Lopez Photography <info@kawikalopez.com>", "info@kawikalopez.com", [CART]]);
  eq("test subject", m1.subject, "[Test] Your orders at kawikalopez.com");
  eq("link is /orders?t=<token> on the test base, no email in it", /^http:\/\/localhost:8781\/orders\?t=[a-f0-9]{64}$/.test(/http\S+/.exec(m1.text)[0]), true);
  eq("Resend called with the key from Script Properties", mail[0].auth, "Bearer re_fake_for_local_tests");
  eq("no em dashes or colons in sentences of the email", /\u2014|[a-z]: [a-z]/i.test(m1.text.replace(/https?:\/\/\S+/g, "")), false);
  const t1 = tokenOf(m1);
  const stored = Object.entries(props).filter(([k]) => k.startsWith("link_"));
  eq("Script Properties keep a hash, not the token", [stored.length, stored.some(([k, v]) => (k + v).includes(t1))], [1, false]);
  eq("link secret made on first request", (props.LINK_SECRET || "").length >= 100, true);
  eq("record holds the email, mode and a 24 hour expiry", (() => { const r = JSON.parse(stored[0][1]);
    return [r.email, r.mode, Math.round((r.exp - Date.now()) / 3600000)]; })(), [CART, "test", 24]);

  // 2. The same address again within ten minutes gets the same answer and no email.
  eq("repeat within 10 minutes, same answer", post({ action: "link", mode: "test", email: CART }), OK);
  eq("repeat sends nothing", mail.length, 1);

  // 3. Nobody, and a gift box buyer with no print orders, get the same answer and no email.
  eq("unknown email, same answer", post({ action: "link", mode: "test", email: `nobody-${Date.now()}@example.com` }), OK);
  eq("gift box only buyer, same answer", post({ action: "link", mode: "test", email: GIFT }), OK);
  eq("neither gets an email", mail.length, 1);
  eq("no-order answers wait about as long as a send", slept >= 600, true);
  eq("not an email", JSON.parse(post({ action: "link", mode: "test", email: "nope" })).error, "Please type the email you used at checkout.");

  // 4. The link shows that buyer's orders.
  const v1 = JSON.parse(post({ action: "orders", token: t1 }));
  eq("orders listed", Array.isArray(v1.orders) && v1.orders.length > 0, true);
  eq("newest first", v1.orders.every((o, i) => !i || v1.orders[i - 1].date >= o.date), true);
  const o1 = v1.orders[0];
  eq("an order has date, total, status, lines", [/^\d{4}-\d{2}-\d{2}$/.test(o1.date), typeof o1.total, o1.label.length > 0, o1.lines.length > 0], [true, "number", true, true]);
  eq("a line has name, size, material, quantity", Object.keys(o1.lines[0]).sort(), ["material", "name", "qty", "size"]);
  const blob = JSON.stringify(v1);
  eq("no street, phone or email in the answer", [/line1|line2|postal|phone|@/.test(blob)], [false]);
  eq("ship-to is name and city only", Object.keys(o1.ship_to || {}).sort(), ["city", "name"]);
  eq("gift box sessions are left out", [stripe("checkout/sessions?customer_details[email]=" + encodeURIComponent(GIFT) + "&status=complete&limit=1").data.length, sandbox.find_(props.STRIPE_TEST_KEY, GIFT, GIFT).length], [1, 0]);
  eq("a bad token is just expired", JSON.parse(post({ action: "orders", token: "f".repeat(64) })), { error: "expired" });
  eq("a malformed token is just expired", JSON.parse(post({ action: "orders", token: "<script>" })), { error: "expired" });

  // 5. Letter case. Stripe stored Order.Lookup-Test@Example.com; the buyer types it in lowercase.
  eq("lowercase request for a mixed-case order", post({ action: "link", mode: "test", email: MIXED.toLowerCase() }), OK);
  eq("mixed-case buyer gets a link", [mail.length, mail[1] && mail[1].m.to], [2, [MIXED.toLowerCase()]]);
  const v2 = JSON.parse(post({ action: "orders", token: tokenOf(mail[1].m) }));
  eq("found through customer search", v2.orders.length >= 1, true);
  const plink = stripe(`checkout/sessions?customer_details[email]=${encodeURIComponent(MIXED)}&status=complete&limit=1`).data[0];

  // 6. Status from tools/orders.py shows on the page, then goes back.
  tool("shipped", plink.id, "--carrier", "usps", "--tracking", "9370 1110 4390 0000 0000 00");
  const v3 = JSON.parse(post({ action: "orders", token: tokenOf(mail[1].m) })).orders[0];
  eq("shipped shows carrier, tracking and link", [v3.status, v3.label, v3.carrier, v3.tracking, v3.tracking_url],
    ["shipped", "Shipped", "USPS", "9370111043900000000000", "https://tools.usps.com/go/TrackConfirmAction?tLabels=9370111043900000000000"]);
  eq("status date set", /^\d{4}-\d{2}-\d{2}$/.test(v3.status_date), true);
  const email = tool("shipped", plink.id, "--carrier", "usps", "--tracking", "9370111043900000000000", "--email");
  eq("shipped email has the tracking link and /orders link", [email.includes("tLabels=9370111043900000000000"), email.includes("https://kawikalopez.com/orders")], [true, true]);
  eq("shipped email has no em dashes", email.includes("\u2014"), false);
  tool("ready-for-pickup", plink.id);
  eq("ready for pickup drops the tracking", (({ label, tracking }) => [label, tracking])(JSON.parse(post({ action: "orders", token: tokenOf(mail[1].m) })).orders[0]), ["Ready for pickup", undefined]);
  tool("received", plink.id);
  const back = stripe(`checkout/sessions/${plink.id}`).metadata;
  eq("back to received, other metadata kept", [back.order_status, back.carrier, back.tracking, back.variant], ["received", undefined, undefined, "018_16x20_canvas"]);
  eq("the tool refuses gift box sessions", (() => { try { tool("picked-up", stripe("checkout/sessions?customer_details[email]=" + encodeURIComponent(GIFT) + "&status=complete&limit=1").data[0].id); return "set"; } catch { return "refused"; } })(), "refused");

  // 7. Expired links stop working and are cleared out.
  const k1 = stored[0][0];
  props[k1] = JSON.stringify({ ...JSON.parse(props[k1]), exp: Date.now() - 1 });
  eq("an expired link is refused", JSON.parse(post({ action: "orders", token: t1 })), { error: "expired" });
  eq("and cleared from Script Properties", k1 in props, false);

  // 8. Hourly caps still give the same answer and no email.
  const hour = Math.floor(Date.now() / 3600000);
  cache.set(`ol_links_${hour}`, ["30", Date.now() + 3600e3]);
  // Forget the ten minute limits, so only the caps are in the way.
  for (const k of [...cache.keys()]) if (k.startsWith("ol_test_")) cache.delete(k);
  eq("link cap reached, same answer", post({ action: "link", mode: "test", email: CART }), OK);
  cache.set(`ol_lookups_${hour}`, ["100", Date.now() + 3600e3]);
  for (const k of [...cache.keys()]) if (k.startsWith("ol_test_")) cache.delete(k);
  eq("lookup cap reached, same answer", post({ action: "link", mode: "test", email: CART }), OK);
  eq("caps send nothing", mail.length, 2);

  console.log(`\n${passes} passed, ${fails} failed`);
  process.exit(fails ? 1 : 0);
}
