-- Splivo 0002: SQL-managed safeguards that Prisma cannot express.
-- Keep this migration hand-written. Do not regenerate it with prisma.
-- Requires PostgreSQL 16+ (gen_random_uuid is core).

-- ─────────────────────────── CHECK constraints ───────────────────────────

ALTER TABLE users ADD CONSTRAINT users_status_ck
  CHECK (status IN ('ACTIVE','SUSPENDED','DELETION_PENDING','ANONYMIZED'));
ALTER TABLE users ADD CONSTRAINT users_display_name_ck
  CHECK (length(btrim(display_name)) BETWEEN 1 AND 80);

ALTER TABLE friendships ADD CONSTRAINT friendships_order_ck CHECK (user_low_id < user_high_id);
ALTER TABLE friendships ADD CONSTRAINT friendships_status_ck
  CHECK (status IN ('ACTIVE','BLOCKED','INACTIVE'));

ALTER TABLE scopes ADD CONSTRAINT scopes_kind_ck CHECK (kind IN ('GROUP','DIRECT'));
ALTER TABLE scopes ADD CONSTRAINT scopes_direct_friendship_ck
  CHECK ((kind = 'DIRECT') = (friendship_id IS NOT NULL));
ALTER TABLE scopes ADD CONSTRAINT scopes_currency_ck CHECK (currency = 'INR');
ALTER TABLE scopes ADD CONSTRAINT scopes_status_ck CHECK (status IN ('ACTIVE','ARCHIVED','FROZEN'));
ALTER TABLE scopes ADD CONSTRAINT scopes_revision_ck CHECK (revision >= 0);

ALTER TABLE groups ADD CONSTRAINT groups_type_ck
  CHECK (group_type IN ('FLAT','TRIP','COUPLE','FAMILY','EVENT','CUSTOM'));
ALTER TABLE groups ADD CONSTRAINT groups_name_ck CHECK (length(btrim(name)) BETWEEN 1 AND 80);

ALTER TABLE memberships ADD CONSTRAINT memberships_role_ck CHECK (role IN ('OWNER','ADMIN','MEMBER'));
ALTER TABLE memberships ADD CONSTRAINT memberships_status_ck CHECK (status IN ('ACTIVE','LEFT','REMOVED'));

ALTER TABLE invites ADD CONSTRAINT invites_kind_ck CHECK (kind IN ('GROUP','FRIEND'));
ALTER TABLE invites ADD CONSTRAINT invites_scope_ck CHECK ((kind = 'GROUP') = (scope_id IS NOT NULL));

ALTER TABLE ownership_transfers ADD CONSTRAINT ownership_transfers_status_ck
  CHECK (status IN ('PENDING','ACCEPTED','CANCELLED'));
ALTER TABLE ownership_transfers ADD CONSTRAINT ownership_transfers_users_ck CHECK (from_user_id <> to_user_id);

ALTER TABLE categories ADD CONSTRAINT categories_kind_ck CHECK (kind IN ('SHARED','PERSONAL','BOTH'));

ALTER TABLE expenses ADD CONSTRAINT expenses_status_ck CHECK (status IN ('ACTIVE','REVERSED'));
ALTER TABLE expenses ADD CONSTRAINT expenses_revision_ck CHECK (revision >= 1);

-- BR-07 (proposed ₹10,00,000 max = 100,000,000 paise), BR-08 title 1–120, BR-13 notes ≤ 1,000.
ALTER TABLE expense_versions ADD CONSTRAINT expense_versions_amount_ck
  CHECK (amount_paise > 0 AND amount_paise <= 100000000);
ALTER TABLE expense_versions ADD CONSTRAINT expense_versions_title_ck
  CHECK (length(btrim(title)) BETWEEN 1 AND 120);
ALTER TABLE expense_versions ADD CONSTRAINT expense_versions_notes_ck
  CHECK (notes IS NULL OR length(notes) <= 1000);
ALTER TABLE expense_versions ADD CONSTRAINT expense_versions_split_ck
  CHECK (split_method IN ('EQUAL','EXACT','PERCENT','SHARES'));
ALTER TABLE expense_versions ADD CONSTRAINT expense_versions_version_ck CHECK (version_no >= 1);

ALTER TABLE expense_payers ADD CONSTRAINT expense_payers_paid_ck CHECK (paid_paise > 0);
ALTER TABLE expense_shares ADD CONSTRAINT expense_shares_share_ck CHECK (share_paise >= 0);
ALTER TABLE expense_shares ADD CONSTRAINT expense_shares_weight_ck CHECK (input_weight >= 0);

ALTER TABLE settlement_claims ADD CONSTRAINT settlement_claims_amount_ck CHECK (amount_paise > 0);
ALTER TABLE settlement_claims ADD CONSTRAINT settlement_claims_parties_ck CHECK (debtor_id <> creditor_id);
ALTER TABLE settlement_claims ADD CONSTRAINT settlement_claims_method_ck CHECK (method IN ('UPI','CASH','BANK'));
ALTER TABLE settlement_claims ADD CONSTRAINT settlement_claims_status_ck CHECK (status IN
  ('INITIATED','PENDING','CONFIRMED','CANCELLED','REJECTED','NEEDS_REVIEW','REVERSED'));

ALTER TABLE claim_reversal_requests ADD CONSTRAINT claim_reversal_requests_status_ck
  CHECK (status IN ('PENDING','EXECUTED','REJECTED','CANCELLED'));
ALTER TABLE claim_reversal_requests ADD CONSTRAINT claim_reversal_requests_reason_ck
  CHECK (length(btrim(reason)) > 0);

ALTER TABLE ledger_events ADD CONSTRAINT ledger_events_kind_ck
  CHECK (kind IN ('EXPENSE','SETTLEMENT','REVERSAL'));
ALTER TABLE ledger_events ADD CONSTRAINT ledger_events_source_ck CHECK (
  (kind = 'EXPENSE'    AND expense_version_id IS NOT NULL AND claim_id IS NULL AND reverses_event_id IS NULL) OR
  (kind = 'SETTLEMENT' AND claim_id IS NOT NULL AND expense_version_id IS NULL AND reverses_event_id IS NULL) OR
  (kind = 'REVERSAL'   AND reverses_event_id IS NOT NULL AND expense_version_id IS NULL AND claim_id IS NULL
                       AND reason IS NOT NULL));
ALTER TABLE ledger_events ADD CONSTRAINT ledger_events_sequence_ck CHECK (sequence_no >= 1);

ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_nonzero_ck CHECK (delta_paise <> 0);
ALTER TABLE event_edges ADD CONSTRAINT event_edges_amount_ck CHECK (amount_paise > 0);
ALTER TABLE event_edges ADD CONSTRAINT event_edges_parties_ck CHECK (debtor_id <> creditor_id);
ALTER TABLE obligation_edges ADD CONSTRAINT obligation_edges_amount_ck CHECK (amount_paise > 0);
ALTER TABLE obligation_edges ADD CONSTRAINT obligation_edges_parties_ck CHECK (debtor_id <> creditor_id);

ALTER TABLE personal_entries ADD CONSTRAINT personal_entries_kind_ck CHECK (kind IN ('INCOME','EXPENSE'));
ALTER TABLE personal_entries ADD CONSTRAINT personal_entries_amount_ck
  CHECK (amount_paise > 0 AND amount_paise <= 100000000);

ALTER TABLE schedules ADD CONSTRAINT schedules_kind_ck CHECK (kind IN ('SHARED','PERSONAL'));
ALTER TABLE schedules ADD CONSTRAINT schedules_scope_ck CHECK ((kind = 'SHARED') = (scope_id IS NOT NULL));
ALTER TABLE schedules ADD CONSTRAINT schedules_frequency_ck
  CHECK (frequency IN ('DAILY','WEEKLY','MONTHLY','YEARLY'));
ALTER TABLE schedules ADD CONSTRAINT schedules_status_ck CHECK (status IN ('ACTIVE','PAUSED','ENDED'));
ALTER TABLE schedules ADD CONSTRAINT schedules_anchor_ck CHECK (anchor_day BETWEEN 1 AND 31);
ALTER TABLE schedules ADD CONSTRAINT schedules_dates_ck CHECK (end_date IS NULL OR end_date >= start_date);

ALTER TABLE occurrences ADD CONSTRAINT occurrences_status_ck CHECK (status IN ('DRAFT','POSTED','SKIPPED'));
ALTER TABLE occurrences ADD CONSTRAINT occurrences_result_ck CHECK (num_nonnulls(expense_id, personal_entry_id) <= 1);
ALTER TABLE occurrences ADD CONSTRAINT occurrences_posted_ck
  CHECK ((status = 'POSTED') = (num_nonnulls(expense_id, personal_entry_id) = 1));

-- BR-12: 5 MB proposed receipt limit (exports may be larger, so purpose-specific).
ALTER TABLE attachments ADD CONSTRAINT attachments_purpose_ck
  CHECK (purpose IN ('RECEIPT','PROOF','AVATAR','EXPORT','SUPPORT'));
ALTER TABLE attachments ADD CONSTRAINT attachments_status_ck
  CHECK (status IN ('STAGED','VERIFIED','QUARANTINED','DELETED'));
ALTER TABLE attachments ADD CONSTRAINT attachments_size_ck CHECK (
  byte_size > 0 AND (purpose = 'EXPORT' OR byte_size <= 5242880));
ALTER TABLE attachments ADD CONSTRAINT attachments_one_target_ck
  CHECK (num_nonnulls(expense_version_id, personal_entry_id, claim_id) <= 1);

ALTER TABLE export_jobs ADD CONSTRAINT export_jobs_status_ck
  CHECK (status IN ('QUEUED','RUNNING','READY','FAILED','EXPIRED'));
ALTER TABLE export_jobs ADD CONSTRAINT export_jobs_dates_ck CHECK (to_date >= from_date);

ALTER TABLE jobs ADD CONSTRAINT jobs_status_ck CHECK (status IN ('QUEUED','RUNNING','DONE','FAILED'));
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_status_ck CHECK (status IN ('QUEUED','SENT','FAILED'));
ALTER TABLE device_tokens ADD CONSTRAINT device_tokens_platform_ck CHECK (platform IN ('ANDROID','IOS'));
ALTER TABLE reminder_events ADD CONSTRAINT reminder_events_parties_ck CHECK (sender_id <> recipient_id);

ALTER TABLE staff ADD CONSTRAINT staff_status_ck CHECK (status IN ('ACTIVE','DISABLED'));
ALTER TABLE tickets ADD CONSTRAINT tickets_status_ck
  CHECK (status IN ('OPEN','IN_PROGRESS','RESOLVED','CLOSED'));
ALTER TABLE disputes ADD CONSTRAINT disputes_status_ck CHECK (status IN ('OPEN','RESOLVED','REJECTED'));
ALTER TABLE disputes ADD CONSTRAINT disputes_target_ck CHECK (num_nonnulls(expense_id, claim_id) = 1);
ALTER TABLE ticket_messages ADD CONSTRAINT ticket_messages_author_ck CHECK (num_nonnulls(user_id, staff_id) = 1);
ALTER TABLE audit_entries ADD CONSTRAINT audit_entries_actor_ck CHECK (num_nonnulls(user_id, staff_id) <= 1);
ALTER TABLE account_requests ADD CONSTRAINT account_requests_kind_ck CHECK (kind IN ('EXPORT','DELETE'));
ALTER TABLE account_requests ADD CONSTRAINT account_requests_status_ck
  CHECK (status IN ('PENDING','IN_REVIEW','COMPLETED','REJECTED'));

-- ─────────────────────────── Partial unique indexes ───────────────────────────

-- Exactly one active owner per scope; at most one pending owner transfer.
CREATE UNIQUE INDEX memberships_one_owner_uq ON memberships (scope_id)
  WHERE role = 'OWNER' AND status = 'ACTIVE';
CREATE UNIQUE INDEX ownership_transfers_one_pending_uq ON ownership_transfers (scope_id)
  WHERE status = 'PENDING';
-- At most one pending reversal request per claim.
CREATE UNIQUE INDEX claim_reversal_requests_one_pending_uq ON claim_reversal_requests (claim_id)
  WHERE status = 'PENDING';
-- One open dispute per expense / claim.
CREATE UNIQUE INDEX disputes_open_expense_uq ON disputes (expense_id) WHERE status = 'OPEN' AND expense_id IS NOT NULL;
CREATE UNIQUE INDEX disputes_open_claim_uq ON disputes (claim_id) WHERE status = 'OPEN' AND claim_id IS NOT NULL;
-- Worker readiness.
CREATE INDEX jobs_ready_idx ON jobs (available_at) WHERE status = 'QUEUED';
CREATE INDEX outbox_pending_idx ON outbox (created_at) WHERE processed_at IS NULL;
CREATE INDEX settlement_claims_open_idx ON settlement_claims (scope_id, created_at, id)
  WHERE status IN ('PENDING','NEEDS_REVIEW');

-- ─────────────────────────── Immutability ───────────────────────────

CREATE FUNCTION splivo_forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'splivo: % on % is not allowed (immutable history)', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'integrity_constraint_violation';
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['expense_versions','expense_payers','expense_shares','ledger_events',
                           'ledger_entries','event_edges','claim_status_history',
                           'claim_reversal_approvals','audit_entries','scope_changes','user_changes']
  LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION splivo_forbid_mutation()', t || '_immutable', t);
  END LOOP;
END $$;

-- ─────────────────────────── Sealing child rows ───────────────────────────
-- Payers/shares may only be inserted by the transaction that inserted their
-- expense version; entries/edges only by the transaction that inserted their
-- ledger event. Prevents appending to a posted snapshot later.

CREATE FUNCTION splivo_seal_expense_child() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM expense_versions v
                 WHERE v.id = NEW.version_id AND v.write_txid = txid_current()) THEN
    RAISE EXCEPTION 'splivo: % rows are sealed to the version''s insert transaction', TG_TABLE_NAME
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER expense_payers_seal BEFORE INSERT ON expense_payers
  FOR EACH ROW EXECUTE FUNCTION splivo_seal_expense_child();
CREATE TRIGGER expense_shares_seal BEFORE INSERT ON expense_shares
  FOR EACH ROW EXECUTE FUNCTION splivo_seal_expense_child();

CREATE FUNCTION splivo_seal_ledger_child() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ledger_events e
                 WHERE e.id = NEW.event_id AND e.write_txid = txid_current()) THEN
    RAISE EXCEPTION 'splivo: % rows are sealed to the event''s insert transaction', TG_TABLE_NAME
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER ledger_entries_seal BEFORE INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION splivo_seal_ledger_child();
CREATE TRIGGER event_edges_seal BEFORE INSERT ON event_edges
  FOR EACH ROW EXECUTE FUNCTION splivo_seal_ledger_child();

-- ─────────────────────────── Deferred financial invariants ───────────────────────────

-- BR-09/BR-11: sum(paid) = amount = sum(shares), checked at commit.
CREATE FUNCTION splivo_check_expense_version() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE paid bigint; shared bigint; amt bigint;
BEGIN
  SELECT amount_paise INTO amt FROM expense_versions WHERE id = NEW.id;
  SELECT coalesce(sum(paid_paise), 0) INTO paid FROM expense_payers WHERE version_id = NEW.id;
  SELECT coalesce(sum(share_paise), 0) INTO shared FROM expense_shares WHERE version_id = NEW.id;
  IF paid <> amt OR shared <> amt THEN
    RAISE EXCEPTION 'splivo: expense version % unbalanced (amount %, paid %, shares %)', NEW.id, amt, paid, shared
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER expense_versions_balanced
  AFTER INSERT ON expense_versions DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION splivo_check_expense_version();

-- BR-20: every ledger event has entries that sum to zero, and its edge vector
-- reproduces each member's delta (creditor +amount, debtor −amount).
CREATE FUNCTION splivo_check_ledger_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE n int; total bigint; bad int;
BEGIN
  SELECT count(*), coalesce(sum(delta_paise), 0) INTO n, total FROM ledger_entries WHERE event_id = NEW.id;
  IF n = 0 OR total <> 0 THEN
    RAISE EXCEPTION 'splivo: ledger event % has % entries summing to %', NEW.id, n, total
      USING ERRCODE = 'check_violation';
  END IF;

  WITH edge_delta AS (
    SELECT creditor_id AS member_id, amount_paise AS d FROM event_edges WHERE event_id = NEW.id
    UNION ALL
    SELECT debtor_id, -amount_paise FROM event_edges WHERE event_id = NEW.id
  ), by_member AS (
    SELECT member_id, sum(d) AS d FROM edge_delta GROUP BY member_id
  ), entries AS (
    SELECT member_id, delta_paise FROM ledger_entries WHERE event_id = NEW.id
  )
  SELECT count(*) INTO bad
  FROM entries le
  FULL JOIN by_member bm USING (member_id)
  WHERE coalesce(le.delta_paise, 0) <> coalesce(bm.d, 0);
  IF bad > 0 THEN
    RAISE EXCEPTION 'splivo: ledger event % edges do not match entries', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER ledger_events_balanced
  AFTER INSERT ON ledger_events DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION splivo_check_ledger_event();

-- A reversal must be in the same scope as, and exactly negate, the original.
CREATE FUNCTION splivo_check_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE bad int;
BEGIN
  IF NEW.kind <> 'REVERSAL' THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT 1 FROM ledger_events o WHERE o.id = NEW.reverses_event_id AND o.scope_id = NEW.scope_id
                 AND o.kind <> 'REVERSAL') THEN
    RAISE EXCEPTION 'splivo: reversal % must target a non-reversal event in the same scope', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO bad
  FROM (SELECT member_id, delta_paise FROM ledger_entries WHERE event_id = NEW.reverses_event_id) o
  FULL JOIN (SELECT member_id, delta_paise FROM ledger_entries WHERE event_id = NEW.id) r
    USING (member_id)
  WHERE coalesce(o.delta_paise, 0) + coalesce(r.delta_paise, 0) <> 0;
  IF bad > 0 THEN
    RAISE EXCEPTION 'splivo: reversal % does not exactly negate %', NEW.id, NEW.reverses_event_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER ledger_events_reversal_exact
  AFTER INSERT ON ledger_events DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION splivo_check_reversal();

-- ─────────────────────────── Claim state machine ───────────────────────────

CREATE FUNCTION splivo_claim_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.scope_id, NEW.debtor_id, NEW.creditor_id, NEW.amount_paise, NEW.method, NEW.created_at)
     IS DISTINCT FROM
     (OLD.scope_id, OLD.debtor_id, OLD.creditor_id, OLD.amount_paise, OLD.method, OLD.created_at) THEN
    RAISE EXCEPTION 'splivo: settlement claim intent is immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'INITIATED'    AND NEW.status IN ('PENDING','CANCELLED')) OR
       (OLD.status = 'PENDING'      AND NEW.status IN ('CONFIRMED','REJECTED','CANCELLED','NEEDS_REVIEW')) OR
       (OLD.status = 'NEEDS_REVIEW' AND NEW.status IN ('PENDING','CANCELLED','REJECTED')) OR
       (OLD.status = 'CONFIRMED'    AND NEW.status = 'REVERSED')) THEN
    RAISE EXCEPTION 'splivo: claim transition % -> % not allowed', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'CONFIRMED' AND OLD.status <> 'CONFIRMED'
     AND NOT EXISTS (SELECT 1 FROM ledger_events e WHERE e.claim_id = NEW.id) THEN
    -- The SETTLEMENT event must be inserted earlier in the same transaction.
    RAISE EXCEPTION 'splivo: confirming claim % requires its settlement event', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.revision <= OLD.revision THEN
    RAISE EXCEPTION 'splivo: claim revision must increase' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER settlement_claims_transition BEFORE UPDATE ON settlement_claims
  FOR EACH ROW EXECUTE FUNCTION splivo_claim_transition();
CREATE TRIGGER settlement_claims_no_delete BEFORE DELETE ON settlement_claims
  FOR EACH ROW EXECUTE FUNCTION splivo_forbid_mutation();

-- ─────────────────────────── Helper views (3) ───────────────────────────

-- Confirmed net per member, derived from immutable entries.
CREATE VIEW ledger_net AS
  SELECT scope_id, member_id, sum(delta_paise)::bigint AS net_paise
  FROM ledger_entries GROUP BY scope_id, member_id;

-- Projection drift: any row here means freeze the scope and rebuild.
CREATE VIEW balance_mismatches AS
  SELECT coalesce(n.scope_id, b.scope_id) AS scope_id,
         coalesce(n.member_id, b.member_id) AS member_id,
         coalesce(n.net_paise, 0) AS ledger_net_paise,
         coalesce(b.net_paise, 0) AS projected_net_paise
  FROM ledger_net n
  FULL JOIN scope_balances b ON b.scope_id = n.scope_id AND b.member_id = n.member_id
  WHERE coalesce(n.net_paise, 0) <> coalesce(b.net_paise, 0);

-- Active (non-reversed) expense versions: those whose EXPENSE event has no reversal.
CREATE VIEW active_expense_versions AS
  SELECT v.*
  FROM expense_versions v
  JOIN ledger_events e ON e.expense_version_id = v.id
  WHERE NOT EXISTS (SELECT 1 FROM ledger_events r WHERE r.reverses_event_id = e.id);
