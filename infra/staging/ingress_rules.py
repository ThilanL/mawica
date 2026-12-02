#!/usr/bin/env python3
"""Build the web app's ingress allow rules for the staging payment-testing window (staging readiness I-4). Local only: no network.

  ingress_rules.py <people-file> <stripe-webhook-ips-file>   -> JSON array [{"name", "cidr"}] on stdout (app.json ingressAllowCidrs)

people-file:  one source per line, "name cidr" (e.g. "owner 203.0.113.7/32"); the owner and approved test users only. '#' comments.
stripe-file:  Stripe's published webhook source IPs, one address per line, copied by the owner from Stripe's documentation
              (docs.stripe.com/ips, "Webhook notifications"). Never fetched by this script. Every address becomes a /32 (or /128) rule
              named stripe-webhook-N, so Stripe can still deliver signed webhooks while everyone else is refused. The webhook route
              verifies every signature regardless of source (src/app/api/stripe/webhook).

Fails closed (exit 1, "STOP: ..." on stderr): no people, no Stripe addresses, an invalid or private-range-wide CIDR, a CIDR wider than
/24 (IPv4) or /48 (IPv6), 0.0.0.0/0 or ::/0, duplicate names, or more rules than MAX_RULES. Never prints anything but the rules.
"""
import ipaddress
import json
import re
import sys

MAX_RULES = 100          # well inside the Container Apps ingress limit; staging needs ~20
NAME = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")


class Stop(Exception):
    pass


def lines(path):
    with open(path, encoding="utf-8") as f:
        for raw in f:
            line = raw.split("#", 1)[0].strip()
            if line:
                yield line


def network(value, what):
    try:
        net = ipaddress.ip_network(value, strict=True)
    except ValueError:
        raise Stop("%s is not a valid address or CIDR: %r" % (what, value))
    if net.prefixlen == 0:
        raise Stop("%s would allow everyone: %r" % (what, value))
    if (net.version == 4 and net.prefixlen < 24) or (net.version == 6 and net.prefixlen < 48):
        raise Stop("%s is wider than /24 (IPv4) or /48 (IPv6): %r" % (what, value))
    return str(net)


def build(people_lines, stripe_lines):
    rules, names = [], set()
    for line in people_lines:
        parts = line.split()
        if len(parts) != 2:
            raise Stop("people entries are 'name cidr': %r" % line)
        name, cidr = parts[0].lower(), parts[1]
        if not NAME.match(name) or name.startswith("stripe-webhook"):
            raise Stop("invalid rule name: %r" % name)
        if name in names:
            raise Stop("duplicate rule name: %r" % name)
        names.add(name)
        rules.append({"name": name, "cidr": network(cidr, "people entry %s" % name)})
    if not rules:
        raise Stop("no people entries: the window would admit only Stripe")
    stripe = []
    for line in stripe_lines:
        addr = ipaddress.ip_address(line) if re.fullmatch(r"[0-9a-fA-F:.]+", line) else None
        if addr is None:
            raise Stop("Stripe webhook entries are single addresses: %r" % line)
        stripe.append(str(ipaddress.ip_network(addr)))
    if not stripe:
        raise Stop("no Stripe webhook addresses: webhooks would be refused during the window")
    for i, cidr in enumerate(dict.fromkeys(stripe), 1):
        rules.append({"name": "stripe-webhook-%d" % i, "cidr": cidr})
    if len(rules) > MAX_RULES:
        raise Stop("more than %d rules" % MAX_RULES)
    return rules


def main(argv):
    if len(argv) != 3:
        print("usage: ingress_rules.py <people-file> <stripe-webhook-ips-file>", file=sys.stderr)
        return 2
    try:
        print(json.dumps(build(lines(argv[1]), lines(argv[2])), separators=(",", ":")))
        return 0
    except Stop as e:
        print("STOP: " + str(e), file=sys.stderr)
        return 1
    except (OSError, ValueError) as e:
        print("STOP: could not read the rule files (%s)" % type(e).__name__, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
