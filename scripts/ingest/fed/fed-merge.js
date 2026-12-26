/**
 * fed-merge.js — additive refresh of fed.grants_contributions from the
 * cached CKAN batches (run `npm run fetch` first, from the upstream FED module).
 *
 * Why not the upstream 04-import-data.js: the CKAN datastore renumbers `_id`
 * on every government re-upload (loaded corpus: 364,653,925–365,929,445;
 * live feed on 2026-09-24: ~489M), and general.entity_source_links references
 * fed rows by `_id`. A full replace would orphan 1.27M entity links; an
 * `ON CONFLICT (_id) DO NOTHING` import would duplicate the whole corpus.
 *
 * So: stage every live row in an UNLOGGED table, then INSERT only rows whose
 * natural agreement key is not already present. Existing rows (and their
 * `_id`s / entity links) are untouched. Removed-upstream rows are counted
 * and logged, not deleted.
 *
 * Usage (from upstream FED/ dir, DB_CONNECTION_STRING in .env):
 *   node scripts/fed-merge.js
 */
const db = require('../lib/db');
const log = require('../lib/logger');
const { readBatches } = require('../lib/api-client');
const { parseDecimal, parseInteger, parseDate, cleanString } = require('../lib/transformers');

const TARGET = 'fed.grants_contributions';
const STAGE = 'fed.grants_contributions_incoming';
const INSERT_BATCH_SIZE = 500;

const COLUMNS = [
  '_id', 'ref_number', 'amendment_number', 'amendment_date', 'agreement_type', 'agreement_number',
  'recipient_type', 'recipient_business_number', 'recipient_legal_name', 'recipient_operating_name',
  'research_organization_name', 'recipient_country', 'recipient_province', 'recipient_city',
  'recipient_postal_code', 'federal_riding_name_en', 'federal_riding_name_fr', 'federal_riding_number',
  'prog_name_en', 'prog_name_fr', 'prog_purpose_en', 'prog_purpose_fr', 'agreement_title_en',
  'agreement_title_fr', 'agreement_value', 'foreign_currency_type', 'foreign_currency_value',
  'agreement_start_date', 'agreement_end_date', 'coverage', 'description_en', 'description_fr',
  'expected_results_en', 'expected_results_fr', 'additional_information_en', 'additional_information_fr',
  'naics_identifier', 'owner_org', 'owner_org_title',
];
const DATE_COLS = new Set(['amendment_date', 'agreement_start_date', 'agreement_end_date']);
const NUM_COLS = new Set(['agreement_value', 'foreign_currency_value']);

function processRow(rec) {
  const id = parseInteger(rec._id);
  if (!id) return null;
  const out = { _id: id };
  for (const c of COLUMNS) {
    if (c === '_id') continue;
    out[c] = DATE_COLS.has(c) ? parseDate(rec[c]) : NUM_COLS.has(c) ? parseDecimal(rec[c]) : cleanString(rec[c]);
  }
  return out;
}

async function main() {
  const client = await db.getClient();
  const t0 = Date.now();
  try {
    log.section('Federal G&C additive merge');
    await client.query(`DROP TABLE IF EXISTS ${STAGE}`);
    await client.query(`CREATE UNLOGGED TABLE ${STAGE} (LIKE ${TARGET} INCLUDING DEFAULTS)`);
    await client.query(`ALTER TABLE ${STAGE} ADD PRIMARY KEY (_id)`);

    let staged = 0, skipped = 0;
    const colList = COLUMNS.join(', ');
    for (const batch of readBatches()) {
      const rows = batch.records.map(processRow).filter(Boolean);
      skipped += batch.records.length - rows.length;
      for (let i = 0; i < rows.length; i += INSERT_BATCH_SIZE) {
        const chunk = rows.slice(i, i + INSERT_BATCH_SIZE);
        const params = [];
        const tuples = chunk.map((r) => {
          const ph = COLUMNS.map((c) => { params.push(r[c]); return `$${params.length}`; });
          return `(${ph.join(',')})`;
        });
        await client.query(
          `INSERT INTO ${STAGE} (${colList}) VALUES ${tuples.join(',')} ON CONFLICT (_id) DO NOTHING`,
          params,
        );
        staged += chunk.length;
      }
      if (batch.offset % 100000 === 0) log.info(`  staged ${staged.toLocaleString()} (offset ${batch.offset})`);
    }
    log.info(`Staged ${staged.toLocaleString()} rows (${skipped} without _id skipped)`);

    await client.query(`ANALYZE ${STAGE}`);
    const before = Number((await client.query(`SELECT COUNT(*) AS n FROM ${TARGET}`)).rows[0].n);

    // Natural key: the same agreement/amendment from the same publisher for the
    // same recipient at the same value. Existing rows were cleaned with the
    // same transformers, so string comparison is apples to apples.
    // Every column is an equality on a COALESCEd value so the planner can hash
    // on all five. With IS NOT DISTINCT FROM it hashed on amendment_number
    // alone (~10 distinct values) and filtered the rest: effectively O(N^2),
    // 35+ minutes with no end in sight on 1.3M x 1.3M rows.
    const KEY = `
      COALESCE(g.ref_number,'') = COALESCE(i.ref_number,'')
      AND COALESCE(g.amendment_number,'') = COALESCE(i.amendment_number,'')
      AND COALESCE(g.owner_org,'') = COALESCE(i.owner_org,'')
      AND COALESCE(g.recipient_legal_name,'') = COALESCE(i.recipient_legal_name,'')
      AND COALESCE(g.agreement_value, -1) = COALESCE(i.agreement_value, -1)`;

    log.info('Merging new rows (anti-join on natural key)...');
    await client.query('BEGIN');
    // RDS default work_mem is 4MB; the 1.3M x 1.3M anti-join spills to disk without this.
    await client.query("SET LOCAL work_mem = '512MB'");
    const ins = await client.query(
      `INSERT INTO ${TARGET} (${colList})
         SELECT ${COLUMNS.map((c) => 'i.' + c).join(', ')} FROM ${STAGE} i
          WHERE NOT EXISTS (SELECT 1 FROM ${TARGET} g WHERE ${KEY})
       ON CONFLICT (_id) DO NOTHING`,
    );
    const removed = await client.query(
      `SELECT COUNT(*) AS n FROM ${TARGET} g WHERE NOT EXISTS (SELECT 1 FROM ${STAGE} i WHERE ${KEY})`,
    );
    await client.query(`CREATE SCHEMA IF NOT EXISTS app`);
    await client.query(`CREATE TABLE IF NOT EXISTS app.data_refresh_log (
        id serial PRIMARY KEY, run_at timestamptz NOT NULL DEFAULT now(), source text NOT NULL,
        source_total integer, rows_before integer, rows_inserted integer, rows_missing_upstream integer,
        duration_ms integer, note text)`);
    await client.query(
      `INSERT INTO app.data_refresh_log (source, source_total, rows_before, rows_inserted, rows_missing_upstream, duration_ms, note)
       VALUES ('fed.grants_contributions', $1, $2, $3, $4, $5, $6)`,
      [staged, before, ins.rowCount, Number(removed.rows[0].n), Date.now() - t0,
       'additive merge on (ref_number, amendment_number, owner_org, recipient_legal_name, agreement_value); _id renumbered upstream so existing rows kept'],
    );
    await client.query('COMMIT');
    const after = Number((await client.query(`SELECT COUNT(*) AS n FROM ${TARGET}`)).rows[0].n);
    log.info(`Rows before ${before.toLocaleString()} → after ${after.toLocaleString()} (+${ins.rowCount.toLocaleString()} inserted); ${Number(removed.rows[0].n).toLocaleString()} existing rows no longer in upstream feed (kept)`);
    await client.query(`DROP TABLE ${STAGE}`);
    log.info('Next: npm run fix-quality (normalises new rows + sets is_amendment)');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    log.error(`merge failed: ${err.message}`);
    process.exitCode = 1;
  } finally {
    client.release();
    await db.end();
  }
}
main();
