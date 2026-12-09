# Public registration and Turnstile: owner runbook

Covers WP-3 and the Turnstile part of WP-4 (official launch master plan, blockers OL-01 and OL-02). The OWNER runs every command, each after its own approval. Claude verifies read-only after each step.

**Nothing here enables search indexing or any commercial feature.** Indexing and the Beta label are a separate release step.

Common prefix: run from a clean checkout of the approved commit, with `AZURE_CONFIG_DIR=$HOME/.azure-mawica` and `PROD_SUBSCRIPTION=1b2de81e-beec-4c37-8d3e-8accaa5def36`.

## Settings

| Setting | Where | Default | Meaning |
|---|---|---|---|
| `MAWICA_REGISTRATION_MODE` | `app.json` `registrationMode`, set by `REGISTRATION=invite\|public` | `invite` | `invite`: closed beta (allowlist). `public`: anyone may register |
| `TURNSTILE_SITE_KEY` | `app.json` `turnstileSiteKey`, set by `TURNSTILE_SITE_KEY=` | empty | Public key, rendered on `/sign-in` |
| `TURNSTILE_SECRET_KEY` | Key Vault `turnstile-secret-key`, read by `id-mawica-prd-app` only | absent | Server-side verification |

- `prod.sh` carries the live values forward when they are not set, so an unrelated deploy never opens or closes registration.
- Production refuses to send codes in public mode without both keys.
- `prod.sh` refuses `REGISTRATION=public` except in the official launch run (`PUBLIC=yes`, which needs `ALERTS=yes`), and without both keys.
- `TURNSTILE_SITE_KEY=none` removes the site key, and with it both Turnstile variables (an empty value keeps the live key).
- `TURNSTILE=off` sets `TURNSTILE_ENABLED=0`: no widget, no siteverify, and public registration no longer requires Turnstile. `TURNSTILE=on` sets it back to `1`. When unset, the live value is carried forward (default on). Turnstile is **deferred at launch** (owner decision, 10 Dec 2026): see [turnstile-deferral.md](turnstile-deferral.md).

## T1: create the Turnstile widget (owner, Cloudflare dashboard, free)

1. In a Cloudflare account you control, go to Turnstile and add a widget:
   - name: `mawica-www`;
   - hostname: `www.mawica.com` only;
   - widget mode: **Managed**;
   - pre-clearance: off.
2. Keep the **site key** (public) for T3. Do not paste the **secret key** anywhere except the hidden prompt in T2.

Creating the account and accepting Cloudflare's terms is yours to do; Claude does not do it.

## T2: store the secret (owner)

```bash
infra/production/prod.sh turnstile-secret
```

It prompts for the secret (hidden), checks its format, and writes Key Vault `turnstile-secret-key`. Nothing is printed, and the deployment history keeps no value (secureString).

## T3: wire Turnstile while still invite-only (rehearsal)

This needs the image that contains PR #46. The beta testers then see the check on `/sign-in`, and registration stays invite-only.

```bash
BETA=yes TURNSTILE_SITE_KEY=<site key> REGISTRATION=invite infra/production/prod.sh app-what-if <new-tag>
```

Expected What-If:
- the web app gets a new revision whose env includes `MAWICA_REGISTRATION_MODE=invite`, `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` (from Key Vault);
- one new Key Vault grant (`turnstile-secret-key` → app identity);
- no deletes; the ops job and the registry storage show as Ignore.

Then apply:

```bash
APPROVED=yes BETA=yes TURNSTILE_SITE_KEY=<site key> REGISTRATION=invite infra/production/prod.sh web <new-tag>
```

**Claude verifies:**
- `/sign-in` shows the security check;
- an invited tester can sign in;
- an uninvited address still gets the neutral response;
- the CSP contains `challenges.cloudflare.com`.

## T4: open registration (part of the official launch step, after final GO)

Registration opens only together with the public release (WP-4b), in the one launch run. Both commands prompt for the alert address:

```bash
PUBLIC=yes ALERTS=yes REGISTRATION=public infra/production/prod.sh app-what-if <tag>
APPROVED=yes PUBLIC=yes ALERTS=yes REGISTRATION=public infra/production/prod.sh web <tag>
```

`BETA=yes REGISTRATION=public` is refused. After the launch every `web` run is `PUBLIC=yes ALERTS=yes`; a run without `PUBLIC=yes` stops while the live app has public registration.

**Rollback:** `REGISTRATION=invite` on the next `web` run (with `BETA=yes` for the beta release, or `PUBLIC=yes ALERTS=yes` to stay publicly released). Accounts created meanwhile stay valid, but those users can only keep using the site if their address is on the allowlist. A rollback therefore needs a decision on new public users.

## Cost

Turnstile is free. There are no Azure resources beyond one Key Vault secret (fractions of a cent).
