/**
 * fetch-grants.js - fetch the whole federal Grants & Contributions feed into the batch cache that
 * fed-merge.js reads. Replaces the upstream `npm run fetch`: open.canada.ca now returns at most 1,000
 * records a page whatever the limit asks for, and the upstream loader takes a short page for the end
 * (on 2026-12-26 it reported "complete" after 2 of 139 batches). Fails unless every record arrives once.
 * Run from the upstream FED/ directory: node scripts/fetch-grants.js
 */
const fs = require('fs'), path = require('path');
const { RESOURCE_ID } = require('../config/datasets');
const API = 'https://open.canada.ca/data/en/api/3/action/datastore_search';
const DIR = path.join(__dirname, '..', 'data', 'cache', 'grants');
const PAGE = 1000, WORKERS = 5;

async function page(offset) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(`${API}?resource_id=${RESOURCE_ID}&limit=${PAGE}&offset=${offset}&sort=_id`, { signal: AbortSignal.timeout(120000) });
      const j = await r.json();
      if (!j.success) throw new Error(`HTTP ${r.status}`);
      return j.result;
    } catch (e) { if (i >= 8) throw new Error(`offset ${offset}: ${e.message}`); await new Promise((s) => setTimeout(s, 2000 * i)); }
  }
}

(async () => {
  fs.rmSync(DIR, { recursive: true, force: true }); fs.mkdirSync(DIR, { recursive: true });
  const total = (await page(0)).total, ids = new Set(), done = [];
  let next = 0;
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    while (next < total) {
      const offset = next; next += PAGE;
      const r = await page(offset);
      if (r.total !== total) throw new Error(`the feed changed while reading (${total} -> ${r.total} records); run again`);
      if (r.records.length !== Math.min(PAGE, total - offset)) throw new Error(`offset ${offset}: ${r.records.length} records`);
      for (const x of r.records) ids.add(x._id);
      fs.writeFileSync(path.join(DIR, `batch_${offset}.json`), JSON.stringify({ resourceId: RESOURCE_ID, offset, count: r.records.length, savedAt: new Date().toISOString(), records: r.records }));
      done.push(offset);
      if (done.length % 100 === 0) console.log(`${done.length * PAGE} of ${total}`);
    }
  }));
  if (ids.size !== total) throw new Error(`${ids.size} distinct records of ${total}`);
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(DIR, 'progress.json'), JSON.stringify({ completedBatches: done.sort((a, b) => a - b), totalRecords: total }));
  fs.writeFileSync(path.join(DIR, 'metadata.json'), JSON.stringify({ resourceId: RESOURCE_ID, totalRecords: total, totalBatches: done.length, fetchedAt: now, completedAt: now }));
  console.log(`complete: ${total} records in ${done.length} pages`);
})().catch((e) => { console.error(`fetch failed: ${e.message}`); process.exit(1); });
