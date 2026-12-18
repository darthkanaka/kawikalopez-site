#!/usr/bin/env python3
# /// script
# requires-python = ">=3.9"
# dependencies = []
# ///
"""Order statuses for the /orders lookup (gas/orders.gs). Run by Claude, never by the site.

Orders are Stripe Checkout Sessions (cart checkouts and payment links). Each one's status lives in
its metadata: order_status, carrier, tracking, status_date. Holiday gift box sessions
(metadata.source "bh-gift") are not print orders and are left alone.

  python3 tools/orders.py list [--limit 20]                 recent paid orders and their status
  python3 tools/orders.py find <cs_... | email>             one order, or every order for an email
  python3 tools/orders.py shipped <cs_...> [<cs_...>] --carrier usps|ups|fedex --tracking N [--email]
  python3 tools/orders.py ready-for-pickup <cs_...>
  python3 tools/orders.py picked-up <cs_...>
  python3 tools/orders.py refunded <cs_...>
  python3 tools/orders.py received <cs_...>                 back to the default

--mode test (the default) uses CHECKOUT_TEST_KEY, --mode live uses CHECKOUT_LIVE_KEY, both from
~/.claude/credentials/kawikalopez-stripe.env. Live changes are real; set them only with Kawika's OK.
--email (with shipped) prints a ready shipped email for the buyer. Nothing here sends email.
"""
import argparse
import datetime as dt
import json
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

STRIPE_VERSION = "2026-03-25.dahlia"
SITE = "https://kawikalopez.com/"
STATUSES = {"received": "Order received", "shipped": "Shipped", "ready-for-pickup": "Ready for pickup",
            "picked-up": "Picked up", "refunded": "Refunded"}
CARRIERS = {
    "usps": ("USPS", "https://tools.usps.com/go/TrackConfirmAction?tLabels="),
    "ups": ("UPS", "https://www.ups.com/track?tracknum="),
    "fedex": ("FedEx", "https://www.fedex.com/fedextrack/?trknbr="),
}
EXPAND = "&expand%5B%5D=data.line_items"


def stripe_key(mode):
    name = "CHECKOUT_LIVE_KEY" if mode == "live" else "CHECKOUT_TEST_KEY"
    path = Path.home() / ".claude/credentials/kawikalopez-stripe.env"
    for line in path.read_text().splitlines():
        if line.strip().startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        if k.strip() == name:
            v = v.strip()
            want = "_live_" if mode == "live" else "_test_"
            if want not in v[:8]:
                sys.exit(f"{name} is not a {mode} key")
            return v
    sys.exit(f"no {name} in {path}")


class Stripe:
    def __init__(self, mode):
        self.key = stripe_key(mode)

    def call(self, method, path, params=None):
        data = urllib.parse.urlencode(params).encode() if params is not None else None
        req = urllib.request.Request("https://api.stripe.com/v1/" + path, data=data, method=method,
                                     headers={"Authorization": "Bearer " + self.key, "Stripe-Version": STRIPE_VERSION})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            try:
                msg = json.load(e).get("error", {}).get("message")
            except Exception:
                msg = e.reason
            sys.exit(f"Stripe {path.split('?')[0]}: {msg}")


def hi_today():
    return (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=10)).date().isoformat()


def hi_date(ts):
    return (dt.datetime.fromtimestamp(ts, dt.timezone.utc) - dt.timedelta(hours=10)).date().isoformat()


def is_order(s):
    return (s.get("status") == "complete" and s.get("payment_status") in ("paid", "no_payment_required")
            and (s.get("metadata") or {}).get("source") != "bh-gift")


def money(cents):
    return f"${cents / 100:,.2f}".replace(".00", "")


def summary(s):
    m = s.get("metadata") or {}
    status = m.get("order_status") if m.get("order_status") in STATUSES else "received"
    lines = []
    for li in (s.get("line_items") or {}).get("data", []):
        pm = (li.get("price") or {}).get("metadata") or {}
        bits = ", ".join(x for x in (pm.get("size"), pm.get("material")) if x)
        lines.append(f"{li['quantity']} x {li.get('description') or ''}" + (f" ({bits})" if bits else ""))
    email = (s.get("customer_details") or {}).get("email") or ""
    track = ""
    if status == "shipped" and m.get("tracking"):
        track = f" {CARRIERS.get(m.get('carrier'), (m.get('carrier') or '?',))[0]} {m['tracking']}"
    when = f" since {m['status_date']}" if status != "received" and m.get("status_date") else ""
    return (f"{hi_date(s['created'])}  {s['id']}  {email}  {money(s['amount_total'] or 0)}\n"
            f"    {STATUSES[status]}{when}{track}\n" + "".join(f"    {l}\n" for l in lines))


def by_email(api, email):
    """Every paid print order for an email, whatever its letter case (the same rule as gas/orders.gs)."""
    typed = email.strip()
    low = typed.lower()
    spellings = [low] + ([typed] if typed != low else [])
    if not any(c in low for c in "'\"\\"):
        q = urllib.parse.quote(f"email:'{low}'")
        for c in api.call("GET", f"customers/search?limit=100&query={q}")["data"]:
            if c.get("email") and c["email"].lower() == low and c["email"] not in spellings:
                spellings.append(c["email"])
    seen, out = set(), []
    for addr in spellings:
        res = api.call("GET", "checkout/sessions?status=complete&limit=100&customer_details%5Bemail%5D="
                       + urllib.parse.quote(addr, safe="") + EXPAND)
        for s in res["data"]:
            if s["id"] not in seen and is_order(s):
                seen.add(s["id"])
                out.append(s)
    return sorted(out, key=lambda s: -s["created"])


def get_session(api, sid):
    if not sid.startswith("cs_"):
        sys.exit(f"{sid} is not a Checkout Session id (cs_...)")
    return api.call("GET", f"checkout/sessions/{sid}?expand%5B%5D=line_items")


def shipped_email(sessions, carrier, tracking):
    s = sessions[0]
    cd = s.get("customer_details") or {}
    first = (cd.get("name") or "").split(" ")[0]
    name, url = CARRIERS[carrier]
    body = "\n".join([
        f"Aloha {first}," if first else "Aloha,",
        "",
        f"Your order from kawikalopez.com is on its way. It's shipping with {name}, and you can follow it here.",
        url + tracking,
        "",
        f"Tracking number {tracking}",
        "",
        f"You can check on your orders any time at {SITE}orders. Type the email you used at checkout and we'll send you a link.",
        "",
        "Mahalo for your order. If anything isn't right when it arrives, just reply to this email.",
        "",
        "Kawika Lopez Photography",
        "kawikalopez.com",
    ])
    return f"To: {cd.get('email') or ''}\nSubject: Your print is on its way\n\n{body}\n"


def main(argv=None):
    ap = argparse.ArgumentParser(description="Order statuses for the /orders lookup.")
    ap.add_argument("--mode", choices=["test", "live"], default="test")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("list", help="recent paid orders and their status")
    p.add_argument("--limit", type=int, default=20)
    p = sub.add_parser("find", help="one order by session id, or every order for an email")
    p.add_argument("query")
    p = sub.add_parser("shipped", help="mark shipped, with carrier and tracking number")
    p.add_argument("ids", nargs="+")
    p.add_argument("--carrier", choices=sorted(CARRIERS), required=True)
    p.add_argument("--tracking", required=True)
    p.add_argument("--email", action="store_true", help="print a ready shipped email for the buyer (not sent)")
    for status in ("ready-for-pickup", "picked-up", "refunded", "received"):
        p = sub.add_parser(status, help=f"mark {STATUSES[status].lower()}")
        p.add_argument("ids", nargs="+")
    a = ap.parse_args(argv)
    api = Stripe(a.mode)
    if a.mode == "live":
        print("LIVE mode: these are real orders.", file=sys.stderr)

    if a.cmd == "list":
        found, after = [], ""
        while len(found) < a.limit:
            res = api.call("GET", "checkout/sessions?status=complete&limit=100" + EXPAND
                           + (f"&starting_after={after}" if after else ""))
            found += [s for s in res["data"] if is_order(s)]
            if not res["has_more"] or not res["data"]:
                break
            after = res["data"][-1]["id"]
        print("".join(summary(s) for s in found[:a.limit]) or "No paid orders.")
        return

    if a.cmd == "find":
        if a.query.startswith("cs_"):
            s = get_session(api, a.query)
            print(summary(s) + ("" if is_order(s) else "    (not a paid print order, so it isn't shown on /orders)\n"))
        else:
            print("".join(summary(s) for s in by_email(api, a.query)) or "No paid print orders for that email.")
        return

    status = a.cmd
    tracking = "".join(a.tracking.split()) if status == "shipped" else ""
    sessions = [get_session(api, sid) for sid in a.ids]
    for s in sessions:
        if not is_order(s):
            sys.exit(f"{s['id']} is not a paid print order (gift boxes and unpaid sessions are left alone)")
    for s in sessions:
        params = {"metadata[order_status]": status, "metadata[status_date]": hi_today(),
                  "metadata[carrier]": a.carrier if status == "shipped" else "",
                  "metadata[tracking]": tracking}
        api.call("POST", f"checkout/sessions/{s['id']}", params)
        print("Set " + summary(get_session(api, s["id"])))
    if status == "shipped" and a.email:
        print("Shipped email, not sent. Send it only with Kawika's OK.\n")
        print(shipped_email(sessions, a.carrier, tracking))


if __name__ == "__main__":
    main()
