#!/usr/bin/env python3
"""Decide the web app's URL and custom-domain template parameters for a FULL deployment of infra/staging/app.json.

A full deployment replaces the container app's ingress and environment. Anything not passed is lost, so by default this helper
CARRIES FORWARD the live values (custom domain + certificate, site URL, extra trusted origins) and only changes them when asked.

stdin JSON:
  {"envId": "/subscriptions/.../managedEnvironments/cae-mawica-stg",
   "azureDefaultUrl": "https://ca-mawica-stg.<env default domain>",
   "live": {"exists": bool, "customDomains": [{"name", "certificateId", "bindingType"}], "env": {"NEXT_PUBLIC_SITE_URL", "AUTH_TRUSTED_ORIGINS"}},
   "request": {"SITE_URL", "AUTH_TRUSTED_ORIGINS", "CUSTOM_DOMAIN", "CUSTOM_DOMAIN_CERT_ID", "REPLACE_DOMAIN",
               "EMAIL_PROVIDER", "EMAIL_FROM_AUTH", "MAWICA_DISABLE_EXTERNAL_EMAIL", "MAWICA_EMAIL_ALLOWLIST_REQUIRED",
               "STRIPE_SANDBOX", "STAGING_SANDBOX_PAYMENTS", "STAGING_GATES", "STRIPE_PORTAL_CONFIGURATION_ID", "NEW_PURCHASES", "INGRESS_RULES", "SHARE_PREVIEWS"}}
               (empty = not requested; live also carries "ipSecurityRestrictions" and the billing env values)
  "secrets": [Key Vault secret NAMES] (for the resend precondition; values are never read)
stdout JSON: {"siteUrl", "authTrustedOrigins", "customDomainName", "customDomainCertificateId", email..., "stripeSandbox",
              "stagingSandboxPayments", "stagingGates", "stripePortalConfigurationId", "newPurchases", "ingressAllowCidrs", "sharePreviews"}; exit 1 with "STOP: ..." on stderr.

Rules:
  - siteUrl "" means the Azure default (the template computes it), so the default deployment stays byte-identical.
  - AUTH_TRUSTED_ORIGINS="none" clears the live value; otherwise every entry must be an https origin (no path, no wildcard).
  - A live custom domain is kept unless CUSTOM_DOMAIN names it again (optionally with a new certificate) or REPLACE_DOMAIN=yes.
  - A certificate must be a resource of THIS environment (managedCertificates/ or certificates/). More than one live domain: STOP.
  - Billing (staging readiness I-2/I-3/I-4) is carried forward from the live app like the domain, so a redeploy can never silently drop
    the ingress allowlist or re-open purchasing. Staging sandbox payments (STAGING_SANDBOX_PAYMENTS=1) need the Stripe secrets wired,
    at least one gate, the site at https://staging.mawica.com AND a non-empty ingress allowlist (access restricted during testing).
  - The P2C purchase switch (MAWICA_NEW_PURCHASES) is wired with the Stripe sandbox only. NEW_PURCHASES=open|closed, else the live value,
    else closed; open needs STAGING_SANDBOX_PAYMENTS=1. Closing it stops new checkouts while sandbox customers keep management.
"""
import json
import re
import sys

HOST = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+"
ORIGIN = re.compile(r"^https://" + HOST + r"(?::\d{1,5})?$")


class Stop(Exception):
    pass


def origin(value, what):
    if not ORIGIN.match(value or ""):
        raise Stop("%s must be an https origin like https://staging.mawica.com (no path, no wildcard): %r" % (what, value))
    return value


def decide(d):
    env_id = d["envId"].rstrip("/")
    default = origin(d["azureDefaultUrl"], "azureDefaultUrl")
    live = d.get("live") or {}
    req = {k: (v or "").strip() for k, v in (d.get("request") or {}).items()}
    live_env = (live.get("env") or {}) if live.get("exists") else {}
    live_domains = (live.get("customDomains") or []) if live.get("exists") else []
    if len(live_domains) > 1:
        raise Stop("more than one live custom domain; this template supports one")

    # Site URL: request > live > Azure default ("" = template default).
    site = req.get("SITE_URL") or live_env.get("NEXT_PUBLIC_SITE_URL") or default
    site = origin(site.rstrip("/"), "SITE_URL")
    site_param = "" if site == default else site

    # Extra trusted origins: request ("none" clears) > live > none.
    raw = req.get("AUTH_TRUSTED_ORIGINS")
    if raw == "none":
        raw = ""
    elif not raw:
        raw = live_env.get("AUTH_TRUSTED_ORIGINS") or ""
    entries = [origin(e.strip(), "AUTH_TRUSTED_ORIGINS entry") for e in raw.split(",") if e.strip()]
    entries = [e for e in entries if e != site]  # the site itself is always allowed
    trusted = ",".join(dict.fromkeys(entries))

    # Custom domain.
    name, cert = req.get("CUSTOM_DOMAIN", "").lower(), req.get("CUSTOM_DOMAIN_CERT_ID", "")
    live_name = live_domains[0]["name"].lower() if live_domains else ""
    live_cert = live_domains[0].get("certificateId") or "" if live_domains else ""
    if not name:
        name, cert = live_name, live_cert  # keep the live binding (or none)
    else:
        if not re.fullmatch(HOST, name):
            raise Stop("CUSTOM_DOMAIN is not a hostname: %r" % name)
        if live_name and name != live_name and req.get("REPLACE_DOMAIN") != "yes":
            raise Stop("live custom domain %s would be removed; set REPLACE_DOMAIN=yes deliberately" % live_name)
        if not cert and name == live_name:
            cert = live_cert
    if name:
        if not cert:
            raise Stop("custom domain %s has no certificate ID" % name)
        if not re.fullmatch(re.escape(env_id) + r"/(managedCertificates|certificates)/[A-Za-z0-9._-]+", cert, re.I):
            raise Stop("certificate must belong to this Container Apps environment: %r" % cert)
        if live_domains and live_name == name and (live_domains[0].get("bindingType") or "SniEnabled") != "SniEnabled":
            raise Stop("live binding for %s is not SniEnabled; refusing to change its type silently" % name)
    out = {"siteUrl": site_param, "authTrustedOrigins": trusted, "customDomainName": name, "customDomainCertificateId": cert if name else ""}
    out.update(email(req, live_env, set(d.get("secrets") or [])))
    out.update(billing(req, live if live.get("exists") else {}, live_env, set(d.get("secrets") or []), site))
    share = req.get("SHARE_PREVIEWS") or ("1" if live_env.get("MAWICA_SHARE_PREVIEWS") == "1" else "0")
    if share not in ("0", "1"):
        raise Stop("SHARE_PREVIEWS must be 0 or 1")
    out["sharePreviews"] = share
    return out


STAGING_SITE = "https://staging.mawica.com"
GATES = ("checkout", "premiumPurchases", "subscriptions")
STRIPE_SECRETS = ("stripe-secret-key", "stripe-webhook-secret", "staging-purchase-allowlist")


def billing(req, live, live_env, secrets, site):
    """Stripe sandbox wiring, the staging purchase switch, its gates, the portal configuration and the ingress allowlist."""
    yesno = {"yes": True, "no": False}
    if req.get("STRIPE_SANDBOX") and req["STRIPE_SANDBOX"] not in yesno:
        raise Stop("STRIPE_SANDBOX must be yes or no")
    stripe = yesno[req["STRIPE_SANDBOX"]] if req.get("STRIPE_SANDBOX") else bool(live_env.get("STRIPE_SECRET_KEY"))
    payments = req.get("STAGING_SANDBOX_PAYMENTS") or live_env.get("MAWICA_STAGING_SANDBOX_PAYMENTS") or "0"
    if payments not in ("0", "1"):
        raise Stop("STAGING_SANDBOX_PAYMENTS must be 0 or 1")
    raw_gates = req.get("STAGING_GATES")
    gates = "" if raw_gates == "none" else (raw_gates or live_env.get("MAWICA_STAGING_GATES") or "")
    names = [g.strip() for g in gates.split(",") if g.strip()]
    if any(g not in GATES for g in names) or len(set(names)) != len(names):
        raise Stop("STAGING_GATES must be a comma-separated subset of %s" % ",".join(GATES))
    raw_portal = req.get("STRIPE_PORTAL_CONFIGURATION_ID")
    portal = "" if raw_portal == "none" else (raw_portal or live_env.get("STRIPE_PORTAL_CONFIGURATION_ID") or "")
    if portal and not re.fullmatch(r"bpc_[A-Za-z0-9]{8,64}", portal):
        raise Stop("STRIPE_PORTAL_CONFIGURATION_ID must look like bpc_...: %r" % portal)

    new_purchases = req.get("NEW_PURCHASES") or ("open" if live_env.get("MAWICA_NEW_PURCHASES") == "open" else "closed")
    if new_purchases not in ("open", "closed"):
        raise Stop("NEW_PURCHASES must be open or closed")

    raw_rules = req.get("INGRESS_RULES")
    if raw_rules == "public":
        rules = []
    elif raw_rules:
        rules = json.loads(raw_rules)
    else:
        rules = []
        for r in live.get("ipSecurityRestrictions") or []:
            if (r.get("action") or "Allow") != "Allow":
                raise Stop("live ingress has a non-Allow rule (%r); refusing to change it silently" % r.get("name"))
            rules.append({"name": r.get("name"), "cidr": r.get("ipAddressRange")})
    if not isinstance(rules, list) or any(not isinstance(r, dict) or not r.get("name") or not r.get("cidr") for r in rules):
        raise Stop("INGRESS_RULES must be the JSON printed by ingress_rules.py, or 'public'")

    if stripe:
        missing = [n for n in STRIPE_SECRETS if n not in secrets]
        if missing:
            raise Stop("Key Vault secret(s) missing for the Stripe sandbox: %s (create them with app.sh stripe-secrets)" % ", ".join(missing))
    if payments == "1":
        if not stripe:
            raise Stop("STAGING_SANDBOX_PAYMENTS=1 needs STRIPE_SANDBOX=yes")
        if not names:
            raise Stop("STAGING_SANDBOX_PAYMENTS=1 needs STAGING_GATES")
        if site != STAGING_SITE:
            raise Stop("staging sandbox payments run only at %s" % STAGING_SITE)
        if not rules:
            raise Stop("staging sandbox payments need the ingress allowlist (INGRESS_RULES from ingress_rules.py): access must be restricted")
    if new_purchases == "open" and payments != "1":
        raise Stop("NEW_PURCHASES=open needs the staging sandbox payment window (STAGING_SANDBOX_PAYMENTS=1)")
    return {"stripeSandbox": stripe, "stagingSandboxPayments": payments, "stagingGates": ",".join(names) if stripe else "",
            "stripePortalConfigurationId": portal if stripe else "", "newPurchases": new_purchases if stripe else "closed", "ingressAllowCidrs": rules}


SENDER = re.compile(r"^[^\s@<>,;\"]+@" + HOST + r"$")


def email(req, live_env, secrets):
    """Email settings, carried forward like the domain. Staging rules: provider none|resend, allowlist always required with
    resend, the kill switch explicit, and resend only when both Key Vault secrets exist (else the revision could not start)."""
    pick = lambda k, default: req.get(k) or live_env.get(k) or default
    provider = pick("EMAIL_PROVIDER", "none")
    disable = pick("MAWICA_DISABLE_EXTERNAL_EMAIL", "1")
    sender = pick("EMAIL_FROM_AUTH", "")
    required = pick("MAWICA_EMAIL_ALLOWLIST_REQUIRED", "1")
    if provider not in ("none", "resend"):
        raise Stop("EMAIL_PROVIDER must be none or resend on staging: %r" % provider)
    if disable not in ("0", "1"):
        raise Stop("MAWICA_DISABLE_EXTERNAL_EMAIL must be 0 or 1")
    if provider == "resend":
        if not SENDER.match(sender.lower()):
            raise Stop("EMAIL_FROM_AUTH must be a plain sender address on a verified domain: %r" % sender)
        if required != "1":
            raise Stop("staging requires MAWICA_EMAIL_ALLOWLIST_REQUIRED=1 with resend")
        missing = [n for n in ("resend-api-key", "email-recipient-allowlist") if n not in secrets]
        if missing:
            raise Stop("Key Vault secret(s) missing for resend: %s (create them with app.sh email-secrets)" % ", ".join(missing))
    elif disable == "0":
        raise Stop("MAWICA_DISABLE_EXTERNAL_EMAIL=0 without an email provider makes no sense; keep 1")
    return {"emailProvider": provider, "emailFromAuth": sender if provider == "resend" else "", "emailAllowlistRequired": "1", "disableExternalEmail": disable}


def main():
    try:
        print(json.dumps(decide(json.load(sys.stdin)), separators=(",", ":")))
        return 0
    except Stop as e:
        print("STOP: " + str(e), file=sys.stderr)
        return 1
    except (ValueError, KeyError, TypeError, AttributeError) as e:
        print("STOP: could not read the live web app state (%s)" % type(e).__name__, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
