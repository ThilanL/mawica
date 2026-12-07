# Mawica: `hello@mawica.com` support mailbox (B4): setup plan

Prepared 8 December 2026. **Owner GO given (7 Dec 21:15 UTC) for Zoho Mail Lite and the mail DNS records.**

Baseline check at 21:15 UTC: no apex MX, TXT or Zoho DKIM records exist yet, on `ns07`/`ns08`, 8.8.8.8 and 1.1.1.1. All unrelated records match §2, and the apex still redirects with a 301 to www. The owner signs up, pays and changes GoDaddy DNS. Claude only verifies read-only.

Companions:
- `MAWICA-FINAL-PUBLIC-LAUNCH-READINESS-REPORT.md` §3 (provider comparison);
- `MAWICA-CUSTOM-DOMAIN-RUNBOOK.md` (DNS history).

## 1. Why now

`hello@mawica.com` is **already shown** on the About page (`src/content/company.ts` → `about/page.tsx:146`) and in the footer (`SiteFooter.tsx:73`). `mawica.com` has **no MX record**, so mail to it cannot be delivered:
- senders fall back to the apex A records, which are GoDaddy's web forwarders;
- the mail is then delayed and bounced.

The site is private, so no customer sees this yet, but it must work before public launch.

## 2. Current DNS (verified 7 Dec 20:48 UTC, `ns07`/`ns08`)

| Name | Type | Value | Mailbox step |
|---|---|---|---|
| `@` | A | `15.197.225.128`, `3.33.251.168` (GoDaddy forwarding, 301 → www) | **Leave.** Forwarding and MX coexist on the apex. |
| `@` | MX / TXT (SPF) | none | **Add** (§4). |
| `www`, `asuid.www` | CNAME / TXT | Azure | Leave. |
| `staging` | CNAME | Azure staging | Leave. |
| `send.mail` | CNAME | `send.forge.rmta.net.` (Resend return path, SPF) | Leave. |
| `resend._domainkey.mail` | TXT | Resend DKIM (hash `c3dfd8af9eb5`) | Leave. |
| `_dmarc` | TXT | `v=DMARC1; p=quarantine; adkim=r; aspf=r; rua=mailto:dmarc_rua@onsecureserver.net;` | **Leave**, and keep `p=quarantine`. |
| `_domainconnect`, NS | — | GoDaddy | Leave. |

**No conflict with Resend.** Resend signs as `mail.mawica.com` and uses the `send.mail` return path, so a new apex SPF or MX doesn't change how Resend authenticates. DMARC `adkim=r` and `aspf=r` (relaxed) allow both Resend (`mail.mawica.com`) and the mailbox (`mawica.com`) to align.

## 3. Provider decision (owner)

**Recommended: Zoho Mail Lite, 5 GB, 1 user, Australian data centre (`zoho.com.au`)**:
- about **A$1.65/month, billed annually** (about A$20/year), from the provider page on 7 Dec. Confirm at checkout.
- includes IMAP, mobile apps, DKIM and aliases.

Alternatives (same plan shape; only the record values change):
- Exchange Online Plan 1, A$6.00/month;
- Google Workspace Business Starter, A$9.90/month.

Don't use free receive-only forwarding (ImprovMX, Cloudflare): replies sent as hello@ would fail DMARC `p=quarantine`.

This is a recurring charge outside Azure, so it needs the owner's explicit approval. It is not part of the AUD 150 Azure budget.

**Addresses**
- **Mailbox:** `hello@mawica.com` (1 licence).
- **Alias:** `privacy@mawica.com` → hello@. This is for legal-page item L-4, and aliases cost nothing extra.
- **Optional alias:** `support@` → hello@.
- **No catch-all**, to avoid spam.

## 4. Owner steps

**Zoho**
1. Sign up at **zoho.com.au** (the AU data centre: data stays in Australia, and the DNS values are `.com.au`). Choose Mail Lite, domain `mawica.com`, and turn on **MFA** for the admin account.
2. **Verify the domain.** Zoho shows a TXT value (`zoho-verification=zb…`). In GoDaddy, add **TXT `@`** with that value, TTL 600, and click Verify in Zoho. This TXT sits beside the forwarding and doesn't affect it.
3. Create the user `hello`, then the aliases `privacy` (and `support` if wanted).

**GoDaddy DNS**

Use the **values shown in the Zoho console**; the ones below are what Zoho AU normally shows. Go to GoDaddy → mawica.com → DNS → DNS Records → Add.

| Type | Name | Value | Priority | TTL |
|---|---|---|---|---|
| MX | `@` | `mx.zoho.com.au` | 10 | 600 |
| MX | `@` | `mx2.zoho.com.au` | 20 | 600 |
| MX | `@` | `mx3.zoho.com.au` | 50 | 600 |
| TXT | `@` | `v=spf1 include:zohomail.com.au ~all` (the exact include as Zoho shows it) | — | 600 |
| TXT | `<selector>._domainkey` (as Zoho shows it, e.g. `zmail._domainkey`) | The DKIM public key Zoho generates (Zoho → Domains → Email Configuration → DKIM) | — | 600 |

Rules for these records:
- Exactly **one** `v=spf1` record at `@`. There isn't one today.
- Don't add Resend to the apex SPF; Resend doesn't need it.
- After a week of clean reports, tighten `~all` to `-all`.
- Don't add any other records. In particular, don't change `_dmarc` or the Resend records, and don't touch the forwarding.

**Finish in Zoho**
4. Zoho → Email Configuration: check MX, SPF and DKIM, then **enable DKIM**. Do this before sending any real mail.
5. Install Zoho Mail on the owner's phone or computer (app or IMAP).

## 5. Acceptance tests

**M1–M4: DNS (Claude, read-only, on `ns07`/`ns08` and public resolvers)**
- **M1:** apex MX = the three Zoho hosts.
- **M2:** exactly one `v=spf1` at `@`, with the Zoho include.
- **M3:** the `<selector>._domainkey` key exists, and so does the `zoho-verification` TXT.
- **M4:** these are all unchanged:
  - www, `asuid.www`, staging, `send.mail`, the Resend DKIM hash `c3dfd8af9eb5`, `_dmarc`, `_domainconnect`, NS;
  - the apex A records (forwarding IPs), with `https://mawica.com/` still → 301 www.

**M5–M8: mail flow (owner sends, Claude reads headers if pasted, with addresses masked)**
- **M5:** a personal Gmail → `hello@mawica.com` arrives in the Zoho inbox.
- **M6:** an Outlook or Hotmail address → `privacy@mawica.com` arrives in the same inbox.
- **M7:** hello@ → Gmail. In Gmail, *Show original* shows `SPF: PASS`, `DKIM: PASS (mawica.com)` and `DMARC: PASS`, and the message isn't in spam.
- **M8:** hello@ → Outlook. The `Authentication-Results` header shows `dkim=pass` and `dmarc=pass`.

**M9: Resend still works**
- Production sign-in emails from `no-reply@mail.mawica.com` still arrive with DKIM and DMARC passing. This needs owner access to www (see §7).

**M10: site**
- The About page and footer `mailto:hello@mawica.com` open a mail to an address that now receives.

## 6. Rollback (owner, about 10 minutes plus ≤600 s TTL)

- **Remove the mailbox from DNS:**
  - GoDaddy: delete the three MX records, the `@` SPF TXT, the `<selector>._domainkey` TXT and (optionally) the `zoho-verification` TXT.
  - Mail to hello@ then stops being accepted, as it is today.
- **Resend is not affected.** Neither are the forwarding, www or staging.
- **Zoho subscription:** cancel in the Zoho admin console. Export the mailbox first if it holds anything needed.

## 7. Dependencies and open items

- **Owner IP rule:** since 7 Dec 20:42 UTC, the owner's public IP no longer matches production's `owner` rule, so www returns 403 to the owner. M9 needs the rule updated first. The command is in `MAWICA-CUSTOM-DOMAIN-RUNBOOK.md` §8.7; it is a production change and needs owner approval.
- **Content follow-up (later code PR, not part of this setup):**
  - put hello@/privacy@ on the privacy and terms pages and the delete page (L-4);
  - optionally set a `Reply-To: hello@mawica.com` on sign-in emails, which are sent from no-reply@.
- **Not touched:** Azure, staging, Stripe and payments (disabled), card-delivery email (`EMAIL_DELIVERY_ENABLED=0`), the database and credentials.

## 8. Results

### 7 Dec 2026, 22:09 UTC: owner set up Zoho Mail Lite; Claude ran M1–M4 (read-only). **M1–M4 PASS. B4 stays OPEN until M5–M10 pass.**

The owner reports:
- domain verified in Zoho;
- `hello@mawica.com` created;
- the 5 MX, SPF and DKIM records verified by Zoho.

All checks below were on `ns07`, `ns08`, 8.8.8.8 and 1.1.1.1, which all agree.

| Test | Result |
|---|---|
| **M1** MX | ✅ `10 mx.zoho.com.au`, `20 mx2.zoho.com.au`, `50 mx3.zoho.com.au`, TTL 600. The hosts resolve (`101.97.36.141`, `103.138.128.141`, Zoho AU), and `mx.zoho.com.au:25` answers `220 … SMTP Server ready`. |
| **M2** SPF | ✅ Exactly **one** `v=spf1` at `@`: `v=spf1 include:zohomail.com.au ~all` (TTL 600). The include resolves to `v=spf1 include:spf.zohomail.com.au -all`. `~all` (softfail) as planned; tighten to `-all` after a week of clean DMARC reports. |
| **M3** DKIM and verification | ✅ `zmail._domainkey.mawica.com` TXT: `v=DKIM1; k=rsa; p=…`, a valid **1024-bit** RSA public key (same hash `8a5735e9fc27` on all four resolvers). The `zoho-verification=zb…zmverify.zoho.com.au` TXT is present. 1024-bit is acceptable. Optional hardening: generate a 2048-bit selector in Zoho later and switch the record. |
| **M4** unchanged | ✅ All unchanged: <br>• **Apex forwarding:** A `15.197.225.128`, `3.33.251.168`; `http://` and `https://mawica.com/` → 301 `https://www.mawica.com/` (TLS verify 0). <br>• **Azure:** `www` CNAME → `ca-mawica-prd.orangeforest-78f987e0…`, `asuid.www` = the verification ID (hash matches). <br>• **Staging:** CNAME → `ca-mawica-stg.lemonmushroom-f91c9fdb…`. <br>• **Resend:** `send.mail` CNAME `send.forge.rmta.net.`, `resend._domainkey.mail` hash `c3dfd8af9eb5`. <br>• **DMARC:** `v=DMARC1; p=quarantine; adkim=r; aspf=r; rua=mailto:dmarc_rua@onsecureserver.net;`. <br>• `_domainconnect`, NS `ns07`/`ns08`. No AAAA and no CAA. <br>Production `ca-mawica-prd--0000001`: 1 ingress rule, www `SniEnabled`. Staging `--0000020` Running. No deployments. |

**Still to do before B4 closes:**
- **M5–M8 (owner sends; Claude reviews the pasted `Authentication-Results`, with addresses masked):**
  - Gmail → hello@;
  - Outlook → privacy@ (create the `privacy` alias first if not done);
  - hello@ → Gmail and Outlook, with SPF, DKIM (`d=mawica.com`) and DMARC all passing.
- **M9:** a production sign-in email still arrives. Blocked: www returns 403 to the owner's current IP until the owner rule is updated (`MAWICA-CUSTOM-DOMAIN-RUNBOOK.md` §8.7, needs approval).
- **M10:** the site's `mailto:` link reaches the inbox. Checked together with M5.

### 8 Dec 2026: L2 (owner report) and remaining B4 requirements. **B4 stays OPEN.**

| Test | Status | Evidence / remaining action |
|---|---|---|
| M5 inbound to hello@ | ✅ (owner) | The owner reports that incoming mail works. |
| M7 hello@ → Gmail | ✅ (owner) | Arrives in Gmail **Primary**. Remaining: paste Gmail *Show original* lines `SPF:`, `DKIM:`, `DMARC:` (expected PASS, DKIM `d=mawica.com`, selector `zmail`). |
| M6 alias `privacy@` | ⏳ | Create the `privacy` alias in Zoho, then send from an Outlook or Hotmail address and confirm it arrives in the hello@ inbox. Add `support@` only if wanted. |
| M8 hello@ → Outlook | ⏳ | Paste `Authentication-Results` showing `dkim=pass` and `dmarc=pass`. |
| M9 Resend sign-in code | ⏳ **blocked** | Needs owner access to www (L5 owner-IP update). Then request a code on www. It should arrive from `no-reply@mail.mawica.com` with DKIM `d=mail.mawica.com` passing and DMARC pass. |
| M10 site contact links | ⏳ | The footer (`SiteFooter.tsx:73`) and About (`about/page.tsx:146`) `mailto:hello@mawica.com` must reach the inbox (checked during L6). The delete page and legal pages still have **no** contact address; that is fixed in the B3 content release. |

**Separation is confirmed by DNS.** Zoho handles business correspondence for `@mawica.com` (apex MX, SPF and `zmail` DKIM). Resend handles transactional mail for `@mail.mawica.com` (`send.mail` and `resend._domainkey.mail`). The two record sets don't overlap, and no existing record was changed.

### 8 Dec 2026: owner update and remaining tests (B4 OPEN)
- **Owner reports:**
  - the Zoho Mail Lite subscription is AUD 19.80 a year including GST;
  - MX ×3, SPF and DKIM verified by Zoho;
  - inbound and outbound mail work;
  - mail arrives in Gmail Primary.
- **Not yet evidenced by headers:** SPF/DKIM/DMARC pass. Do not mark them passed until the `Authentication-Results` lines are seen.
- **Aliases to create and test:**
  - `privacy@` (used on the Privacy Policy and deletion page on the release branch);
  - `support@`, `info@`;
  - `billing@` (no billing at launch; optional).

  Each needs one inbound test from an outside address.
- **Outlook test** (M8) and the **Resend sign-in code on www** (M9): L5 is done, so M9 can run now.
- **Website mailto links** (M10): checked on the content-release image during L6.
