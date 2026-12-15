-- PG2C: durable financial audit (PS-2). Additive: one new table, its constraints and append-only triggers. No data rewrite.

-- CreateTable
CREATE TABLE "FinancialAuditEvent" (
    "id" BIGSERIAL NOT NULL,
    "occurredAt" TIMESTAMPTZ(3) NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "action" VARCHAR(40) NOT NULL,
    "subjectType" VARCHAR(30) NOT NULL,
    "subjectId" VARCHAR(80) NOT NULL,
    "amountMinor" INTEGER,
    "currency" CHAR(3),
    "actorType" "AuditActorType" NOT NULL,
    "actorId" VARCHAR(80) NOT NULL,
    "actorRole" VARCHAR(20),
    "operatorOid" VARCHAR(36),
    "evidenceMode" VARCHAR(20),
    "tokenIdHash" CHAR(64),
    "correlationId" VARCHAR(80),
    "reason" VARCHAR(300),
    "evidenceRef" VARCHAR(200),
    "detail" JSONB,
    "idempotencyKey" VARCHAR(160) NOT NULL,

    CONSTRAINT "FinancialAuditEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "FinancialAuditEvent_idempotencyKey_key" ON "FinancialAuditEvent"("idempotencyKey");

-- CreateIndex
CREATE INDEX "FinancialAuditEvent_subjectType_subjectId_id_idx" ON "FinancialAuditEvent"("subjectType", "subjectId", "id");

-- CreateIndex
CREATE INDEX "FinancialAuditEvent_action_occurredAt_idx" ON "FinancialAuditEvent"("action", "occurredAt");

-- Known actions and subjects only; amounts are non-negative AUD minor units; refunds carry an amount.
ALTER TABLE "FinancialAuditEvent" ADD CONSTRAINT financial_audit_action_known CHECK (action IN (
  'refund.requested','refund.opened_exceptional','refund.approved','refund.rejected','refund.cancelled',
  'refund.submit.intent','refund.submit.resumed','refund.submit.sent','refund.submit.adopted','refund.submit.failed',
  'billing.mode.set_live'));
ALTER TABLE "FinancialAuditEvent" ADD CONSTRAINT financial_audit_subject_known CHECK ("subjectType" IN ('REFUND','BILLING_ENVIRONMENT'));
ALTER TABLE "FinancialAuditEvent" ADD CONSTRAINT financial_audit_amount CHECK ("amountMinor" IS NULL OR "amountMinor" >= 0);
ALTER TABLE "FinancialAuditEvent" ADD CONSTRAINT financial_audit_refund_amount CHECK ("subjectType" <> 'REFUND' OR ("amountMinor" IS NOT NULL AND currency = 'aud'));
ALTER TABLE "FinancialAuditEvent" ADD CONSTRAINT financial_audit_token_hash CHECK ("tokenIdHash" IS NULL OR "tokenIdHash" ~ '^[0-9a-f]{64}$');

-- Append-only (financial audit, 7-year retention, never purged automatically).
CREATE FUNCTION financial_audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'FinancialAuditEvent is append-only (% blocked)', TG_OP USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER financial_audit_no_mutation BEFORE UPDATE OR DELETE ON "FinancialAuditEvent" FOR EACH ROW EXECUTE FUNCTION financial_audit_append_only();
CREATE TRIGGER financial_audit_no_truncate BEFORE TRUNCATE ON "FinancialAuditEvent" FOR EACH STATEMENT EXECUTE FUNCTION financial_audit_append_only();
