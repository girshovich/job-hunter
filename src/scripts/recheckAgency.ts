/**
 * One-off: re-check `companies.is_agency` with the current enrichment prompt (manual-agency-state.md §3.5).
 * Run with: npx ts-node --transpile-only src/scripts/recheckAgency.ts [--dry-run] [--all]
 *
 * - Default scope: enriched companies currently flagged is_agency = 1. `--all`: every enriched one.
 * - Never touches admin-locked rows (agency_locked = 1). Writes only is_agency.
 * - Uses the admin's OpenAI key and scoring model. Costs one small call per company.
 * - `--dry-run` prints the proposed changes and writes nothing.
 */

import pLimit from 'p-limit';
import { getDb, resolveSpendKeys } from '../db';
import { recheckAgency } from '../pipeline/companyEnrichment';

const CONCURRENCY = 3;   // same as enrichment's own limiter

interface Row {
  company: string;
  display_name: string | null;
  short_description: string | null;
  employee_count: number | null;
  employee_range: string | null;
  is_agency: number | null;
}

const label = (v: number | null) => (v == null ? 'unknown' : v ? 'agency' : 'not agency');

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const all = process.argv.includes('--all');
  const db = getDb();

  const admin = db.prepare<{ id: number }>('SELECT id FROM profiles WHERE is_admin = 1 LIMIT 1').get();
  if (!admin) throw new Error('No admin profile.');
  const { openAiKey } = resolveSpendKeys(db, admin.id);
  const model = db.prepare<{ ai_model: string }>('SELECT ai_model FROM settings WHERE profile_id = ?').get(admin.id)?.ai_model;
  if (!openAiKey || !model) throw new Error('Admin has no OpenAI key or model.');

  const rows = db.prepare<Row>(`
    SELECT company, display_name, short_description, employee_count, employee_range, is_agency
      FROM companies
     WHERE enrich_status = 'complete' AND agency_locked = 0 ${all ? '' : 'AND is_agency = 1'}
  `).all();
  console.log(`[recheck-agency] ${rows.length} companies, model ${model}${dryRun ? ' (dry run)' : ''}`);

  const update = db.prepare('UPDATE companies SET is_agency = ? WHERE company = ? AND agency_locked = 0');
  const limit = pLimit(CONCURRENCY);
  let changed = 0;
  let failed = 0;

  await Promise.all(rows.map((r) => limit(async () => {
    try {
      const v = await recheckAgency(r.display_name || r.company, {
        description: r.short_description || undefined,
        employeeCount: r.employee_count ?? undefined,
        employeeRange: r.employee_range || undefined,
      }, model, openAiKey);
      const next = v == null ? null : (v ? 1 : 0);
      if (next === r.is_agency) return;
      changed++;
      console.log(`  ${r.display_name || r.company}: ${label(r.is_agency)} → ${label(next)}`);
      if (!dryRun) update.run(next, r.company);
    } catch (err) {
      failed++;
      console.error(`  ${r.company} failed:`, (err as Error).message);
    }
  })));

  console.log(`[recheck-agency] Done. ${changed} ${dryRun ? 'would change' : 'changed'}, ${failed} failed.`);
}

main().catch((err) => { console.error(err); process.exit(1); });
