/**
 * GH & Ashby discovery (fix-ATS-disco.md): slug filter, paging, retries, and the run record.
 *
 * `fetch` is replaced with a fake Common Crawl index, so nothing leaves the machine; retry and page
 * waits are zeroed. The DB is the throwaway one `npm run test:unit` points DATABASE_PATH at.
 *
 *   npm run test:unit
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getDb, createProfile } from '../src/db';
import { extractSlug, runDiscovery, cdxTiming } from '../src/pipeline/atsDiscovery';

cdxTiming.retryDelaysMs = [0, 0, 0, 0];
cdxTiming.pageGapMs = 0;

const db = getDb();
const admin = createProfile(db, 'admin@example.test');
db.prepare('UPDATE profiles SET is_admin = 1 WHERE id = ?').run(admin.id);

test('extractSlug: v-names, encoded spaces and junk', () => {
  const gh = 'job-boards.greenhouse.io';
  const ok = (seg: string) => extractSlug(`https://${gh}/${seg}/jobs/1`, gh);
  assert.equal(ok('vercel'), 'vercel');
  assert.equal(ok('Foo-Bar'), 'foo-bar');
  assert.equal(ok('flock%20safety'), 'flock%20safety');
  for (const bad of ['v1', 'v2', '%', '=', "dash0'", 'embed', 'job_app', '%7byour_company%7d']) {
    assert.equal(ok(bad), null, bad);
  }
  assert.equal(extractSlug('https://other.example/vercel', gh), null);
});

/**
 * One snapshot. Ashby has 3 pages (page index 1 answers 504 `flakyFails` times first); every other
 * domain is empty. `alwaysFail` makes Ashby page index 2 fail on every attempt.
 */
function fakeIndex(opts: { flakyFails: number; alwaysFail: boolean }) {
  const calls: string[] = [];
  let flaky = opts.flakyFails;
  const pages: Record<string, string[]> = {
    '0': ['https://jobs.ashbyhq.com/alpha/1', 'https://jobs.ashbyhq.com/beta/2'],
    '1': ['https://jobs.ashbyhq.com/vanta/3'],
    '2': ['https://jobs.ashbyhq.com/zeta/4', 'https://jobs.ashbyhq.com/v1/x'],
  };
  const fake = async (input: string | URL): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith('collinfo.json')) {
      return new Response(JSON.stringify([{ id: 'CC-TEST', from: '2026-11-01T00:00:00' }]));
    }
    const u = new URL(url);
    const isAshby = (u.searchParams.get('url') || '').startsWith('jobs.ashbyhq.com');
    if (u.searchParams.get('showNumPages')) {
      return new Response(JSON.stringify({ pages: isAshby ? 3 : 0 }));
    }
    const page = u.searchParams.get('page')!;
    if (!isAshby) return new Response('', { status: 404 });
    if (page === '1' && flaky > 0) { flaky--; return new Response('busy', { status: 504 }); }
    if (page === '2' && opts.alwaysFail) return new Response('busy', { status: 504 });
    return new Response(pages[page].map((x) => JSON.stringify({ url: x })).join('\n'));
  };
  return { calls, fake };
}

const lastRun = () => db.prepare<{ ats_disc_last_run_at: string | null; ats_disc_last_result: string | null; ats_disc_last_error: string | null }>(
  'SELECT ats_disc_last_run_at, ats_disc_last_result, ats_disc_last_error FROM settings WHERE profile_id = ?',
).get(admin.id)!;

test('reads every page once, retries a flaky page, and records the run', async () => {
  const { calls, fake } = fakeIndex({ flakyFails: 2, alwaysFail: false });
  globalThis.fetch = fake as typeof fetch;

  const r = await runDiscovery(db);
  assert.deepEqual(r, { inserted: 4, skipped: 0, pagesOk: 3, pagesFailed: 0 });   // alpha, beta, vanta, zeta

  const ashbyPageCalls = calls.filter((c) => c.includes('jobs.ashbyhq.com') && c.includes('&page='));
  assert.equal(ashbyPageCalls.filter((c) => c.endsWith('page=0')).length, 1);
  assert.equal(ashbyPageCalls.filter((c) => c.endsWith('page=1')).length, 3);   // 2 × 504, then 200
  assert.equal(ashbyPageCalls.filter((c) => c.endsWith('page=2')).length, 1);
  assert.ok(!calls.some((c) => c.includes('offset=')));

  const rec = lastRun();
  assert.ok(rec.ats_disc_last_run_at);
  assert.equal(rec.ats_disc_last_error, null);
  assert.deepEqual(JSON.parse(rec.ats_disc_last_result!), {
    inserted: 4, skipped: 0, pages_ok: 3, pages_failed: 0, snapshots: ['CC-TEST'], cancelled: false,
  });
});

test('a page that never answers is counted as failed; the run still completes', async () => {
  const { fake } = fakeIndex({ flakyFails: 0, alwaysFail: true });
  globalThis.fetch = fake as typeof fetch;

  const r = await runDiscovery(db);
  assert.deepEqual(r, { inserted: 0, skipped: 3, pagesOk: 2, pagesFailed: 1 });   // all already known
  assert.equal(JSON.parse(lastRun().ats_disc_last_result!).pages_failed, 1);
});

test('a fatal error is recorded and rethrown', async () => {
  globalThis.fetch = (async () => new Response('down', { status: 503 })) as typeof fetch;
  await assert.rejects(runDiscovery(db), /collinfo\.json fetch failed: 503/);
  assert.match(lastRun().ats_disc_last_error!, /503/);
});
