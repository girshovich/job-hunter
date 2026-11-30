/**
 * The admin Agency lock (manual-agency-state.md AC3): enrichment still fills description and size
 * for a locked company, but never changes its `is_agency`.
 *
 * The OpenAI Responses call is stubbed on the prototype, so nothing leaves the machine. The DB is
 * the throwaway one `npm run test:unit` points DATABASE_PATH at.
 *
 *   npm run test:unit
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Responses } from 'openai/resources/responses/responses';
import { getDb, type SettingsRow } from '../src/db';
import { enrichCompanies } from '../src/pipeline/companyEnrichment';
import type { JobPosting } from '../src/pipeline/types';

// Every company comes back as an agency with a description.
(Responses.prototype as unknown as { create: unknown }).create = async () => ({
  output_text: JSON.stringify({
    short_description: 'Stub description.',
    employee_count: null,
    employee_range: '11-50',
    is_agency: true,
    source_note: 'stub',
  }),
  usage: { input_tokens: 1, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } },
});

test('a locked company keeps its Agency state; an unlocked one takes the model answer', async () => {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO companies (company, display_name, is_agency, agency_locked, fetched_at) VALUES (?, ?, 0, 1, ?)`)
    .run('locked co', 'Locked Co', now);

  const jobs = [{ company: 'Locked Co' }, { company: 'Open Co' }] as unknown as JobPosting[];
  const out = await enrichCompanies(db, jobs, { ai_model: 'stub-model' } as SettingsRow, 'sk-stub');
  assert.equal(out.enriched, 2);

  const row = (key: string) => db.prepare<{ is_agency: number | null; short_description: string | null; enrich_status: string }>(
    'SELECT is_agency, short_description, enrich_status FROM companies WHERE company = ?',
  ).get(key)!;

  assert.equal(row('locked co').is_agency, 0);
  assert.equal(row('locked co').short_description, 'Stub description.');
  assert.equal(row('locked co').enrich_status, 'complete');
  assert.equal(row('open co').is_agency, 1);
});
