# Mawica: final owner approval checklist (free-only public launch)

Prepared 8 December 2026. One consolidated list of what is still open. **Nothing has been deployed or pushed.** The release branch `release/public-launch-free-v1` is local only.

Effort is Claude's engineering time after your decision: XS < 1 h, S ≈ ½ day, M ≈ 1 day, L > 1 day. "Blocks" means public launch cannot go ahead until the item is done.

## A. Blockers

| # | Blocker | Current status | Evidence | Proposed resolution | Your decision | Effort | Blocks |
|---|---|---|---|---|---|---|---|
| 1 | **Business identity** | Discrepancy | ABN Lookup: entity "T.L HETTIGE DON & S.U LIYANAARACHCHI", Family Partnership, no business name listed (`MAWICA-LEGAL-COMPLIANCE-REPORT.md` §1) | Show "Mawica (ABN …)" plus a legal entity line; register "Mawica" with ASIC if it isn't registered | How to name the operator on the site; whether "Mawica" is ASIC-registered; whether the postal address may be published | XS | **Yes** |
| 2 | **Legal pages (B3)** | Drafted (`67e95f7`), draft banner kept | Rewritten from the code; no placeholders visible | You and your lawyer review, then remove the banner and set the dates | Approve the text, or send changes | XS after approval | **Yes** |
| 3 | **Age and market scope** | 13+ checkbox enforced (server and UI, `cb85977`) | Country file: AU ready; US optional; UK, SE, FI, UAE, LK not ready | Option A: 13+, market Australia (and optionally the US) | Choose A/B/C/D; decide on legal review of the Australian under-16 assessment | XS | **Yes** |
| 4 | **B12: production operator path** (reports, card removal, purges, account deletion) | Missing | Private database; no admin image or job; deletion registry not configured (`registry.ts`) | Option 1: a manual admin job using the existing `jobs` image target, plus a deletion operator script and a minimal registry | Choose option 1, 2 or 3 (compliance report §7) | M–L | **Yes** |
| 5 | **Retention periods** | Proposals in the matrix | `MAWICA-DATA-RETENTION-MATRIX.md` | Adopt the proposed periods; weekly manual purges once B12 exists | Approve the periods | XS | **Yes** (the policy text depends on it) |
| 6 | **Moderation** | Workflow drafted | `docs/launch/moderation-workflow.md` | Daily manual review | Name the responsible person and a backup; set response times (reports, privacy, deletion) | XS | **Yes** |
| 7 | **B9: scheduling** | Gated off (`3b8dade`) | Create, reschedule and send-now return 404; list and cancel kept; UI hidden; tests pass | — | Approve. Also approve a **read-only** count of existing production schedules (a one-off job run), then decide whether to cancel any (refunds credit; a data change) | S | Yes (the audit) |
| 8 | **B7: media rights** | Hidden pending evidence (`2b4b5d5` music off; `18f331e` poster-only hero and own-render CTA image) | Register: music is Suno (2025 creation dates); hero videos are BytePlus ModelArk Seedance 2.0 (2026-11-20); CTA image has no provenance | Launch without them (droppable commits), **or** supply evidence and drop the commits | Per asset: provide evidence (Suno paid plan on the creation dates; ModelArk account, invoice and terms; CTA source and licence) or accept hiding | XS | **Yes** (either way) |
| 9 | **Brand logo and icons** | Unverified | No provenance in the repo | Ship after confirmation | Confirm who created them, how, and their rights; consider a trademark search | — | **Yes** |
| 10 | **CC BY attribution** | Done on the card page (`ed31c31`) | Credit line with title, author, source and licence links, and `/terms#credits` | Also commit the two `license.txt` copies (they're currently git-ignored) | Accept the placement (bottom of the card page; it can't appear inside iOS Quick Look) | XS | Yes |
| 11 | **Marketing claims** | Replaced (`23ef004`) | "Based in Victoria, Australia"; worldwide browser availability | Keep, or use "Designed and built in Victoria, Australia by a small family-owned business" | Approve the wording; confirm "family-owned" | XS | **Yes** |
| 12 | **Hero slides and Plus teaser** | Hidden (`4981237`, `0412a36`) | Birthday/Wedding and the Plus teaser removed; data kept | — | Approve | — | Yes |
| 13 | **B4: mailbox** | M1–M5, M7 pass (DNS; your delivery tests) | Header evidence not yet seen | Send tests; paste `Authentication-Results` | Create aliases `privacy@`, `support@`, `info@`, and `billing@` (not used while free-only); confirm delivery | XS | **Yes** (privacy@ is used on the pages) |
| 14 | **Release checks** | ✅ tsc, lint, 1239/1239 tests, build. ⚠️ Audit: 4 Prisma-CLI-chain findings (non-blocking) | Readiness report §B11 | Prisma patch/override in a later PR; layout and accessibility in L6 | — | — | No |
| 15 | **Content-release deploy and L6** | Not started | Needs items 1–14 | PR → CI → build-only → private deploy → L6 acceptance | Approve each step | M | **Yes** |
| 16 | **Public launch (L7)** | Prepared | Launch What-If clean (7 Dec) | Runbook L7-3 | Final GO | XS | — |

## B. Single list of your remaining decisions
1. Operator identity line, and the ASIC business-name status of "Mawica" (§A1).
2. Whether the postal address may be published (it stays private until you say so).
3. Approve the Terms and Privacy Policy text, ideally after a lawyer's review.
4. Age and market scope option (A recommended), and whether to get legal advice on the Australian under-16 assessment.
5. B12 production operator path: option 1, 2 or 3.
6. Retention periods (matrix).
7. Moderation: responsible person, backup, response times; deletion processing time.
8. Approve the scheduling gate, and a read-only production schedule count; then cancel any or leave them.
9. Media: evidence, or hiding, for the music, hero videos and CTA image; the brand logo provenance.
10. CC BY credit placement.
11. Marketing wording ("Based in Victoria, Australia", or the family-owned version).
12. Create and test the mailbox aliases; paste the authentication headers.
13. Temporary-artwork notice on the 6 free cards: keep or remove (a product decision; unchanged on the branch).
14. Approve pushing `release/public-launch-free-v1` and opening the PR. Merge only after review and CI.

## C. Final recommendation
**NO-GO for public launch.** Items A1–A15 are open. The engineering for B3, B9, B7, the claims and age eligibility is done on the release branch.
- Critical path: your decisions (B), then B12 (operator path, about 1–2 days), then the content-release deploy and L6 acceptance (about 1 day).
- **GO now** for: reviewing the legal drafts, the asset review board (`docs/asset-review/index.html`), the country file, and pushing the release branch as a PR for review.
