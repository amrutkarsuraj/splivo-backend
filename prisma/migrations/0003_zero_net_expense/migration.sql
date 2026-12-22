-- BR Example C: an expense whose sole payer is its sole beneficiary nets to
-- zero but must still be recorded. Allow EXPENSE events (and their REVERSALs)
-- with no entries; SETTLEMENT events still need entries. Hand-written.

CREATE OR REPLACE FUNCTION splivo_check_ledger_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE n int; total bigint; bad int;
BEGIN
  SELECT count(*), coalesce(sum(delta_paise), 0) INTO n, total FROM ledger_entries WHERE event_id = NEW.id;
  IF total <> 0 OR (n = 0 AND NEW.kind = 'SETTLEMENT') THEN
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
