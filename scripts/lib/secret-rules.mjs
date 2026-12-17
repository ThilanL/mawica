/**
 * PG2D: shared detection rules for Mawica's own scanners (build artifacts, container image layers, public-repository safety).
 * Gitleaks (CI, .gitleaks.toml) is the primary repository and history scanner; these rules add Mawica-specific checks and run
 * without any third-party binary. Every finding is SANITISED: rule id, location and a short one-way fingerprint, never the value.
 */
import { createHash } from "node:crypto";

/** Credentials: a match is always a finding (unless a narrowly allow-listed synthetic test value). */
export const SECRET_RULES = [
  { id: "stripe-secret-key", re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}/g },
  { id: "stripe-webhook-secret", re: /\bwhsec_[A-Za-z0-9+/=]{24,}/g },
  // Key MATERIAL, not the bare PEM label (libraries test for the label, e.g. jose's PKCS#8 import): the header must be followed by
  // base64, also with escaped newlines inside a JS / JSON bundle.
  // base64 in PEM line structure (a full 64-character line, then more), also with escaped newlines inside a JS / JSON bundle. Library
  // string tables that merely contain the label (GnuTLS, OpenSSL) do not have that structure.
  { id: "private-key", re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----(?:\s|\\[rn])*(?:[A-Za-z0-9+/]{64}(?:\r?\n|(?:\\r)?\\n))+[A-Za-z0-9+/=]{4,}/g },
  { id: "azure-storage-key", re: /AccountKey=[A-Za-z0-9+/]{40,}={0,2}/g },
  { id: "azure-sas-or-sb-key", re: /(?:SharedAccessKey|SharedAccessSignature)=[A-Za-z0-9%+/]{30,}={0,2}/g },
  { id: "github-token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})/g },
  { id: "aws-access-key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: "resend-api-key", re: /\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}/g },
  { id: "slack-token", re: /\bxox[abpor]-[A-Za-z0-9-]{20,}/g },
  { id: "npm-token", re: /\bnpm_[A-Za-z0-9]{36}\b|_authToken\s*=\s*(?!\$\{)[^\s'"]{10,}/g },
  { id: "database-url-with-password", re: /\bpostgres(?:ql)?:\/\/[^:\s/@'"`]+:([^@\s'"`]{6,})@[^\s'"`]+/g, value: 1 },
];

/** Synthetic or placeholder values that are deliberately public (CI-only dummies, documented placeholders, test fixtures). */
export const ALLOWED_VALUES = [
  /^ci_only_password$/, /^CHANGE_ME$/, /^<[^>]+>$/, /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/, /^\*+$/, /^password$/, /^local-only-/,
  /^whsec_vitest_only_/, /^(?:sk|rk)_(?:live|test)_L{20,}$/, /^(?:sk|rk)_(?:live|test)_(?:x|X|0){20,}$/,
];

/** Files that must never be published or shipped in an image, whatever their content. */
export const FORBIDDEN_PATHS = [
  { id: "env-file", re: /(^|\/)\.env(?!\.example$)(\.[^/]*)?$/ },
  { id: "key-material", re: /\.(pem|key|p12|pfx|jks|keystore|ppk)$|(^|\/)id_(rsa|ecdsa|ed25519)(\.pub)?$/i },
  // (.npmrc is checked by content: npm-token. npm ships its own harmless .npmrc inside its package.)
  { id: "local-credential", re: /(^|\/)\.(app_pw|admin_pw|pgpass|netrc|git-credentials)$|(^|\/)\.azure\/|(^|\/)\.docker\/config\.json$/ },
  { id: "cloud-export", re: /(^|\/)(az|azure|arm)-export[^/]*\.json$|\.publishsettings$|\.tfstate(\.backup)?$/i },
  { id: "stripe-export", re: /(^|\/)stripe-(account|export|config)[^/]*\.json$/i },
  { id: "database-dump", re: /\.(bacpac|dump|pgdump|sql\.gz)$|(^|\/)(backup|dump)[^/]*\.sql$/i },
  { id: "private-report", re: /(^|\/)docs\/launch\/(?!commercial\/(P2C-PURCHASE-KILL-SWITCH|P2D-BILLING-OPERATIONS-DESIGN|RC-INFRA-COMMANDS|STRIPE-CHECKOUT-STUDIO-ALIGNMENT)\.md$|(moderation-workflow|operator-runbook|public-registration-runbook|turnstile-deferral)\.md$)[^]*\.md$/ },
  { id: "private-report", re: /(^|\/)[^/]*(PRIVATE|INCIDENT|VULNERABILITY|SECURITY-REVIEW|PENTEST)[^/]*\.(md|pdf|docx|txt)$/i },
  { id: "git-metadata", re: /(^|\/)\.git\/(config|HEAD|index)$/ },
];

/** Private business or customer information in a file meant to be public. */
export const PRIVATE_CONTENT_RULES = [
  { id: "private-marker", re: /mawica[:]private|PRIVATE[ –—-]+DO NOT PUBLISH|Classification:\s*(?:Private|Confidential)/gi },
  { id: "business-registration", re: /\b(?:ABN|ACN|TFN)\b\W{0,5}\d{2,3}\s?\d{3}\s?\d{3}(?:\s?\d{3})?\b/g },
  { id: "bank-account", re: /\bBSB\b\W{0,5}\d{3}-?\d{3}\b/g },
  // Detection, deliberately broad (any acct_ reference of 4+ characters); the one account-id VALIDATOR stays
  // src/modules/billing/account-id.ts (PG2B N-2). Synthetic ids pass via ALLOWED_ACCOUNT_IDS.
  { id: "stripe-account-id", re: /\bacct_[A-Za-z0-9]{4,}/g },
  { id: "azure-subscription-path", re: /\/subscriptions\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi },
  { id: "stripe-account-export", re: /"object"\s*:\s*"account"[\s\S]{0,4000}?"business_profile"/g },
];
/** Only structurally obvious synthetic ids pass; every other account id is a finding (existing ones are in the reviewed baseline). */
export const ALLOWED_ACCOUNT_IDS = /^acct_(?:fake|test)[A-Za-z0-9]*$/i;

/** Personal data: email addresses outside reserved, test and Mawica domains. A few is a contact; many in one file is customer data. */
export const EMAIL_RE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
export const ALLOWED_EMAIL_DOMAINS = /(?:^|\.)(?:example\.(?:com|org|net)|test|invalid|example|localhost|mawica\.com|users\.noreply\.github\.com)$/i;
export const CUSTOMER_EMAIL_THRESHOLD = 3;

export const fingerprint = (rule, file, value) => createHash("sha256").update(`${rule}\0${file}\0${value}`).digest("hex").slice(0, 16);

const lineOf = (text, index) => { let n = 1; for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) n++; return n; };

/** Credential findings in `text` (sanitised). */
export function scanSecrets(text, file) {
  const out = [];
  for (const r of SECRET_RULES) {
    r.re.lastIndex = 0;
    for (const m of text.matchAll(r.re)) {
      const value = r.value ? m[r.value] : m[0];
      if (ALLOWED_VALUES.some((a) => a.test(value))) continue;
      out.push({ rule: r.id, file, line: lineOf(text, m.index), fingerprint: fingerprint(r.id, file, value) });
    }
  }
  return out;
}

/** Private-information findings in a file meant to be public (sanitised). */
export function scanPrivateContent(text, file) {
  const out = [];
  for (const r of PRIVATE_CONTENT_RULES) {
    r.re.lastIndex = 0;
    for (const m of text.matchAll(r.re)) {
      if (r.id === "stripe-account-id" && ALLOWED_ACCOUNT_IDS.test(m[0])) continue;
      out.push({ rule: r.id, file, line: lineOf(text, m.index), fingerprint: fingerprint(r.id, file, m[0]) });
    }
  }
  const foreign = new Set();
  EMAIL_RE.lastIndex = 0;
  for (const m of text.matchAll(EMAIL_RE)) if (!ALLOWED_EMAIL_DOMAINS.test(m[1]) && !/\.(png|jpe?g|webp|svg|gif|avif)$/i.test(m[1])) foreign.add(m[0].toLowerCase());
  if (foreign.size >= CUSTOMER_EMAIL_THRESHOLD) out.push({ rule: "customer-emails", file, line: 0, fingerprint: fingerprint("customer-emails", file, [...foreign].sort().join(",")), count: foreign.size });
  return out;
}

export function forbiddenPath(file) {
  const hit = FORBIDDEN_PATHS.find((r) => r.re.test(file));
  return hit ? { rule: hit.id, file, line: 0, fingerprint: fingerprint(hit.id, file, file) } : null;
}

/** Print sanitised findings: never a matched value. */
export function report(findings, label) {
  for (const f of findings) console.log(`FINDING ${label}: rule=${f.rule} file=${f.file}${f.line ? `:${f.line}` : ""}${f.count ? ` count=${f.count}` : ""} fp=${f.fingerprint}${f.note ? ` (${f.note})` : ""}`);
}
