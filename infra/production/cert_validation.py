"""Builds the TEMPORARY ingress allow list for issuing the www.mawica.com managed certificate while production stays private.

Usage (prod.sh web with CERT_VALIDATION=yes): python3 -I cert_validation.py <cert-validation-cidrs.json> <owner-cidr> [today YYYY-MM-DD]
Prints the ingressAllowCidrs JSON: the owner rule first, then one certval-NN rule per published DigiCert validation range.
Exits 1 (printing why to stderr) unless every entry is a narrow, public IPv4 range and the list was checked against the
published source recently. Never prints anything that would open the app to everyone.
"""
import datetime
import ipaddress
import json
import sys

MAX_RANGES = 40          # Container Apps allows far more rules; a list this long would mean the source changed shape: re-check it
MIN_PREFIX = 24          # DigiCert publishes single addresses and small blocks; anything wider than a /24 is refused
MAX_AGE_DAYS = 30        # re-verify the list against the published source at most a month before using it
DESCRIPTION = "TEMPORARY: DigiCert domain validation for the managed certificate; removed by the next web run"


def fail(msg: str) -> None:
    print(f"cert_validation: {msg}", file=sys.stderr)
    sys.exit(1)


def public_v4(text: str, min_prefix: int, what: str) -> ipaddress.IPv4Network:
    try:
        net = ipaddress.ip_network(text, strict=True)
    except ValueError:
        fail(f"{what} {text!r} is not a valid network (host bits must be zero)")
    if net.version != 4:
        fail(f"{what} {text!r} is not IPv4 (Container Apps ingress is IPv4)")
    if not net.is_global or net.prefixlen < min_prefix:
        fail(f"{what} {text!r} must be a public range of /{min_prefix} or narrower")
    return net


def main(argv: list[str]) -> None:
    if len(argv) not in (3, 4):
        fail("usage: cert_validation.py <list.json> <owner-cidr> [today]")
    with open(argv[1], encoding="utf-8") as f:
        data = json.load(f)
    src, retrieved, ranges = data.get("source"), data.get("retrieved"), data.get("cidrs")
    if not isinstance(src, str) or not src.startswith(("https://knowledge.digicert.com/", "https://docs.digicert.com/", "https://www.digicert.com/")):
        fail("source must be the DigiCert page the list was copied from")
    try:
        when = datetime.date.fromisoformat(retrieved)
    except (TypeError, ValueError):
        fail("retrieved must be a YYYY-MM-DD date")
    today = datetime.date.fromisoformat(argv[3]) if len(argv) == 4 else datetime.datetime.now(datetime.timezone.utc).date()
    if when > today:
        fail("retrieved is in the future")
    if (today - when).days > MAX_AGE_DAYS:
        fail(f"the list was checked on {when}, more than {MAX_AGE_DAYS} days ago: re-verify it against {src} and update 'retrieved'")
    if not isinstance(ranges, list) or not 1 <= len(ranges) <= MAX_RANGES or not all(isinstance(r, str) for r in ranges):
        fail(f"cidrs must be a list of 1 to {MAX_RANGES} strings")
    owner = public_v4(argv[2], 28, "OWNER_CIDR")
    nets = [public_v4(r, MIN_PREFIX, "range") for r in ranges]
    if len(set(nets)) != len(nets):
        fail("duplicate range")
    rules = [{"name": "owner", "cidr": str(owner)}]
    rules += [{"name": f"certval-{i:02d}", "cidr": str(n), "description": DESCRIPTION} for i, n in enumerate(nets, 1)]
    print(json.dumps(rules))


if __name__ == "__main__":
    main(sys.argv)
