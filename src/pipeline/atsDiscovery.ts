import type { Database } from '../db';
import { emitToRun, isCancelled } from './atsRunState';

// Greenhouse serves new boards from job-boards.* (EU-hosted ones from job-boards.eu.*); the old
// boards.* host still holds older captures. All three map to the same boards-api.greenhouse.io slug.
const ATS_DOMAINS: Record<string, string> = {
  'boards.greenhouse.io':        'greenhouse',
  'job-boards.greenhouse.io':    'greenhouse',
  'job-boards.eu.greenhouse.io': 'greenhouse',
  'jobs.ashbyhq.com':            'ashby',
};

const GENERIC_SEGMENTS = new Set([
  'api', 'embed', 'job_app', 'static', 'assets', 'images', 'js', 'css',
  'favicon.ico', 'robots.txt',
]);

// Kept URL-encoded: Ashby slugs with spaces are real ("flock%20safety") and the pool fetcher and
// validation put the stored slug into URLs as-is.
const SLUG_RE = /^[a-z0-9][a-z0-9_-]*(%20[a-z0-9_-]+)*$/;

/** Waits between CDX attempts and pages. Mutable only so the unit test can zero them. */
export const cdxTiming = {
  retryDelaysMs: [5_000, 15_000, 45_000, 90_000],
  pageGapMs: 1_000,
  timeoutMs: 120_000,
};

interface CdxRecord {
  url: string;
}

interface CollInfo {
  id: string;
  from: string;
}

export interface DiscoveryResult {
  inserted: number;
  skipped: number;
  pagesOk: number;
  pagesFailed: number;
}

export function extractSlug(url: string, atsDomain: string): string | null {
  try {
    const u = new URL(url);
    if (u.hostname !== atsDomain) return null;
    const seg = u.pathname.split('/').filter(Boolean)[0]?.toLowerCase();
    if (!seg) return null;
    if (/^v\d+$/.test(seg)) return null;   // API version paths (v1, v2…), not companies
    if (GENERIC_SEGMENTS.has(seg)) return null;
    if (!SLUG_RE.test(seg)) return null;
    return seg;
  } catch {
    return null;
  }
}

async function fetchSnapshots(): Promise<CollInfo[]> {
  const res = await fetch('https://index.commoncrawl.org/collinfo.json');
  if (!res.ok) throw new Error(`collinfo.json fetch failed: ${res.status}`);
  const all = await res.json() as CollInfo[];
  return all
    .filter((c) => c.from)
    .sort((a, b) => b.from.localeCompare(a.from))
    .slice(0, 3);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * GET with retries on network errors, timeouts, 429 and 5xx. Returns the body text, `''` for
 * 400/404 (no data), or `null` when every attempt failed — "failed" must never look like "empty".
 */
async function fetchWithRetry(url: string, what: string, runId?: string): Promise<string | null> {
  for (let attempt = 0; ; attempt++) {
    let reason: string;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(cdxTiming.timeoutMs) });
      if (res.ok) return await res.text();
      if (res.status === 404 || res.status === 400) return '';
      if (res.status !== 429 && res.status < 500) throw new Error(`CDX error ${res.status} for ${what}`);
      reason = `HTTP ${res.status}`;
    } catch (err) {
      if ((err as Error).message.startsWith('CDX error')) throw err;
      reason = (err as Error).name === 'TimeoutError' ? 'timeout' : (err as Error).message;
    }
    const delay = cdxTiming.retryDelaysMs[attempt];
    if (delay === undefined || (runId && isCancelled(runId))) {
      console.warn(`[ats-discovery] ${what} failed after ${attempt + 1} attempts (${reason})`);
      return null;
    }
    console.warn(`[ats-discovery] ${what}: ${reason}, retry ${attempt + 1} in ${delay / 1000}s`);
    // Keeps the run's lastEmitAt fresh, so the watchdog never clears a run that is only waiting.
    if (runId) emitToRun(runId, { msg: `  ${what}: ${reason}, retrying in ${delay / 1000}s` });
    await sleep(delay);
  }
}

function cdxUrl(snapshotId: string, domain: string, query: string): string {
  return `https://index.commoncrawl.org/${snapshotId}-index?url=${encodeURIComponent(domain + '/*')}&output=json&${query}`;
}

/** Page count for this domain in this snapshot; 0 if it has no captures, null if unreachable. */
async function fetchNumPages(snapshotId: string, domain: string, runId?: string): Promise<number | null> {
  const text = await fetchWithRetry(cdxUrl(snapshotId, domain, 'showNumPages=true'), `${domain} page count`, runId);
  if (text === null) return null;
  if (!text.trim()) return 0;
  try {
    const pages = Number((JSON.parse(text) as { pages?: number }).pages);
    return Number.isFinite(pages) && pages > 0 ? pages : 0;
  } catch {
    return null;
  }
}

async function fetchCdxPage(snapshotId: string, domain: string, page: number, runId?: string): Promise<CdxRecord[] | null> {
  const text = await fetchWithRetry(cdxUrl(snapshotId, domain, `fl=url&page=${page}`), `${domain} page ${page + 1}`, runId);
  if (text === null) return null;
  if (!text.trim()) return [];
  return text.trim().split('\n').map((line) => {
    try { return JSON.parse(line) as CdxRecord; } catch { return null; }
  }).filter(Boolean) as CdxRecord[];
}

/** Last-run record on the admin's settings row, shown in the admin ATS panel. */
function recordDiscoveryRun(db: Database, result: DiscoveryResult, snapshots: string[], cancelled: boolean, error: string | null): void {
  try {
    const admin = db.prepare<{ id: number }>('SELECT id FROM profiles WHERE is_admin = 1 LIMIT 1').get();
    if (!admin) return;
    db.prepare(`
      UPDATE settings SET ats_disc_last_run_at = ?, ats_disc_last_result = ?, ats_disc_last_error = ?
       WHERE profile_id = ?
    `).run(
      new Date().toISOString(),
      JSON.stringify({
        inserted: result.inserted, skipped: result.skipped,
        pages_ok: result.pagesOk, pages_failed: result.pagesFailed,
        snapshots, cancelled,
      }),
      error,
      admin.id,
    );
  } catch (err) {
    console.error('[ats-discovery] Failed to record run:', (err as Error).message);
  }
}

export async function runDiscovery(db: Database, runId?: string): Promise<DiscoveryResult> {
  console.log('[ats-discovery] Starting discovery run');
  const result: DiscoveryResult = { inserted: 0, skipped: 0, pagesOk: 0, pagesFailed: 0 };
  let snapshotIds: string[] = [];

  try {
    const snapshots = await fetchSnapshots();
    snapshotIds = snapshots.map((s) => s.id);

    console.log(`[ats-discovery] Using snapshots: ${snapshotIds.join(', ')}`);
    if (runId) emitToRun(runId, { msg: `Snapshots: ${snapshotIds.join(', ')}` });

    const upsert = db.prepare<{ lastInsertRowid: number; changes: number }>(`
      INSERT INTO ats_boards (ats, slug, is_active, discovered_at)
      VALUES (?, ?, 1, ?)
      ON CONFLICT (ats, slug) DO NOTHING
    `);
    const now = new Date().toISOString();

    outer: for (const snapshot of snapshots) {
      for (const [domain, ats] of Object.entries(ATS_DOMAINS)) {
        if (runId && isCancelled(runId)) break outer;

        const numPages = await fetchNumPages(snapshot.id, domain, runId);
        if (numPages === null) {
          result.pagesFailed++;
          if (runId) emitToRun(runId, { msg: `${snapshot.id} / ${domain}: page count unavailable — skipped` });
          continue;
        }

        for (let page = 0; page < numPages; page++) {
          if (runId && isCancelled(runId)) break outer;
          await sleep(cdxTiming.pageGapMs);

          console.log(`[ats-discovery] ${snapshot.id} / ${domain} page ${page + 1}/${numPages}`);
          if (runId) emitToRun(runId, { msg: `${domain} page ${page + 1}/${numPages}`, inserted: result.inserted, skipped: result.skipped });

          const records = await fetchCdxPage(snapshot.id, domain, page, runId);
          if (records === null) {
            result.pagesFailed++;
            if (runId) emitToRun(runId, { msg: `  page ${page + 1} failed — skipped` });
            continue;
          }
          result.pagesOk++;

          let pageInserted = 0;
          for (const record of records) {
            const slug = extractSlug(record.url, domain);
            if (!slug) continue;
            const r = upsert.run(ats, slug, now);
            if (r.changes > 0) { result.inserted++; pageInserted++; }
            else result.skipped++;
          }
          console.log(`[ats-discovery]   → ${records.length} URLs, ${pageInserted} new slugs`);
          if (runId) emitToRun(runId, { msg: `  ${records.length} URLs → ${pageInserted} new`, inserted: result.inserted, skipped: result.skipped });
        }
      }
    }
  } catch (err) {
    const msg = (err as Error).message;
    recordDiscoveryRun(db, result, snapshotIds, false, msg);
    if (runId) emitToRun(runId, { msg: `Failed: ${msg}`, done: true });
    throw err;
  }

  const cancelled = runId ? isCancelled(runId) : false;
  recordDiscoveryRun(db, result, snapshotIds, cancelled, null);
  console.log(`[ats-discovery] Done. inserted=${result.inserted} skipped=${result.skipped} pagesOk=${result.pagesOk} pagesFailed=${result.pagesFailed}`);
  if (runId) emitToRun(runId, {
    msg: `Done — ${result.inserted} new, ${result.skipped} already known, ${result.pagesFailed} failed pages`,
    done: true, cancelled, inserted: result.inserted, skipped: result.skipped,
  });
  return result;
}
