-- Run after every fed-merge.js, before refresh-derived.ts.
--
-- Indigenous Services Canada (isc-sac) and Crown-Indigenous Relations (aandc-aadnc) publish every amendment
-- under a new reference number. Up to 2025-26 Q4 the value was the amount that amendment added, so adding the
-- records gives the agreement's value. From 2026-27 Q1 the value is the agreement's running total: for the 843
-- ISC agreements with earlier records, the median new value is 1.03 times the sum of everything published
-- before (0.002 to 0.006 in the eight quarters before). Adding both counts about $80B twice.
--
-- Those records move, unaltered, to fed.grants_contributions_held, so these agreements stand at the value
-- published through 2025-26 Q4. Amendments with no earlier record stay: nothing is counted twice.
-- Undo: INSERT the held rows back (all columns but held_at and held_reason) and DELETE them here.
BEGIN;
CREATE TABLE IF NOT EXISTS fed.grants_contributions_held (LIKE fed.grants_contributions INCLUDING DEFAULTS);
ALTER TABLE fed.grants_contributions_held ADD COLUMN IF NOT EXISTS held_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE fed.grants_contributions_held ADD COLUMN IF NOT EXISTS held_reason text;

CREATE TEMP TABLE hold ON COMMIT DROP AS
SELECT c._id FROM fed.grants_contributions c
 WHERE c.owner_org IN ('isc-sac', 'aandc-aadnc') AND c.agreement_number <> '' AND c.amendment_number <> '0'
   AND substring(c.ref_number FROM '-(20[0-9]{2})-20[0-9]{2}-')::int >= 2026
   AND EXISTS (SELECT 1 FROM fed.grants_contributions e
                WHERE e.owner_org = c.owner_org AND e.agreement_number = c.agreement_number
                  AND substring(e.ref_number FROM '-(20[0-9]{2})-20[0-9]{2}-')::int < 2026);

-- The merge brings held records back from the feed each time: keep one copy.
DELETE FROM fed.grants_contributions_held h USING fed.grants_contributions c JOIN hold USING (_id)
 WHERE h.ref_number = c.ref_number AND h.amendment_number = c.amendment_number AND h.owner_org = c.owner_org;
INSERT INTO fed.grants_contributions_held
SELECT c.*, now(), 'running total published under a new reference number' FROM fed.grants_contributions c JOIN hold USING (_id);
DELETE FROM fed.grants_contributions c USING hold WHERE c._id = hold._id;

SELECT owner_org, count(*) AS held, sum(agreement_value)::bigint AS value FROM fed.grants_contributions_held GROUP BY 1 ORDER BY 1;
COMMIT;
