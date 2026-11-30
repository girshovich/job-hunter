import cron from 'node-cron';
import { runDiscovery } from './atsDiscovery';
import { runLeverDiscovery } from './leverDiscovery';
import { runValidation } from './atsValidation';
import { fetchGreenhousePool, fetchAshbyPool, fetchLeverPool } from './atsPoolFetcher';
import { acquirePoolLock, releasePoolLock } from './poolLock';
import { runTelegramIngest } from './telegramIngest';
import { sendDiscoveryEmptyAlert } from './emailReport';
import { tryStartRun, createRun, endRun, emitToRun } from './atsRunState';
import { config } from '../config';
import { getDb } from '../db';

// Schedules for the ATS crons. Single source of truth — startup (index.ts), the admin
// toggle (api.ts), and the admin panel labels (via getAtsSchedules) all read these, so a
// time change ships via git push alone. The matching settings.ats_*_cron columns are
// vestigial (never drive scheduling) and are ignored.
export const ATS_DISCOVERY_CRON  = '30 0 1 * *';
export const ATS_LEVER_CRON      = '0 2 1 * *';
export const ATS_VALIDATION_CRON = '0 4 * * 0';

// Render a cron expression into the prose the admin panel shows, so the labels can never
// drift from the real schedule. Only the patterns these crons actually use are handled.
function describeCron(expr: string): { cadence: string; when: string } {
  const [min, hour, dom, , dow] = expr.split(' ');
  const time = `${hour.padStart(2, '0')}:${min.padStart(2, '0')}`;
  if (dom !== '*' && dow === '*') {
    const n = Number(dom);
    const suffix = n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th';
    return { cadence: 'monthly', when: `${n}${suffix} of month · ${time}` };
  }
  if (dom === '*' && dow !== '*') {
    const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    return { cadence: 'weekly', when: `Every ${days[Number(dow) % 7]} · ${time}` };
  }
  return { cadence: 'daily', when: `Daily · ${time}` };
}

export function getAtsSchedules() {
  return {
    discovery:  describeCron(ATS_DISCOVERY_CRON),
    lever:      describeCron(ATS_LEVER_CRON),
    validation: describeCron(ATS_VALIDATION_CRON),
  };
}

let discoveryTask:        ReturnType<typeof cron.schedule> | null = null;
let leverDiscoveryTask:   ReturnType<typeof cron.schedule> | null = null;
let validationTask:       ReturnType<typeof cron.schedule> | null = null;
let ghPoolTask:           ReturnType<typeof cron.schedule> | null = null;
let ashbyPoolTask:        ReturnType<typeof cron.schedule> | null = null;
let leverPoolTask:        ReturnType<typeof cron.schedule> | null = null;
let telegramIngestTask:   ReturnType<typeof cron.schedule> | null = null;

// A scheduled discovery that returns neither new nor already-known companies has almost
// certainly broken upstream (dataset moved/emptied/changed schema). Alert the admin — a
// genuine no-op always reports the existing companies as "skipped". GH & Ashby discovery also
// alerts when the run threw or most index pages failed (`reason`, with the run's counts).
async function alertIfDiscoveryEmpty(
  label: string,
  result: { inserted: number; skipped: number; pagesOk?: number; pagesFailed?: number } | null,
  reason?: string,
): Promise<void> {
  if (!reason && result && (result.inserted !== 0 || result.skipped !== 0)) return;
  try {
    const db = getDb();
    const admin = db.prepare('SELECT id, email FROM profiles WHERE is_admin = 1 LIMIT 1').get() as { id: number; email?: string } | undefined;
    const settings = admin
      ? db.prepare('SELECT resend_api_key, email_from, app_url FROM settings WHERE profile_id = ?').get(admin.id) as { resend_api_key?: string; email_from?: string; app_url?: string } | undefined
      : undefined;
    const email       = admin?.email;
    const resendApiKey = settings?.resend_api_key?.trim() || config.resendApiKey;
    const emailFrom    = settings?.email_from?.trim() || config.emailFrom;
    if (!email || !resendApiKey || !emailFrom) {
      console.warn(`[${label}] Needs an alert but admin email/Resend not configured — alert skipped`);
      return;
    }
    const counts = result && result.pagesOk !== undefined && result.pagesFailed !== undefined
      ? { inserted: result.inserted, skipped: result.skipped, pagesOk: result.pagesOk, pagesFailed: result.pagesFailed }
      : undefined;
    await sendDiscoveryEmptyAlert(email, label, resendApiKey, emailFrom, settings?.app_url?.trim() || '', reason, counts);
  } catch (err) {
    console.error(`[${label}] Failed to send discovery alert:`, err);
  }
}

export function startAtsDiscoveryCron(expression: string, timezone = 'UTC'): void {
  discoveryTask?.stop();
  if (!cron.validate(expression)) {
    console.warn(`[ats-discovery] Invalid cron expression "${expression}" — using fallback "0 8 1 * *"`);
    expression = '0 8 1 * *';
  }
  discoveryTask = cron.schedule(expression, async () => {
    const runId = tryStartRun({ kind: 'discover', label: 'Discovery (GH & Ashby) — scheduled', unit: 'boards', cancellable: true });
    if (!runId) { console.log('[ats-discovery] Skipped — discovery already running'); return; }
    console.log('[ats-discovery] Starting scheduled discovery run');
    try {
      const result = await runDiscovery(getDb(), runId);
      console.log('[ats-discovery] Done:', result);
      if (result.inserted === 0 && result.skipped === 0) {
        await alertIfDiscoveryEmpty('ATS discovery', result,
          result.pagesFailed > 0 ? `returned no companies (${result.pagesFailed} index pages failed)` : 'returned no companies');
      } else if (result.pagesFailed > result.pagesOk) {
        await alertIfDiscoveryEmpty('ATS discovery', result,
          `finished with ${result.pagesFailed} of ${result.pagesOk + result.pagesFailed} index pages failed`);
      }
    } catch (err) {
      console.error('[ats-discovery] Error:', err);
      await alertIfDiscoveryEmpty('ATS discovery', null, `failed: ${(err as Error).message}`);
    } finally {
      endRun(runId);
    }
  }, { timezone });
  console.log(`[ats-discovery] Cron scheduled: "${expression}" (${timezone})`);
}

export function stopAtsDiscoveryCron(): void {
  discoveryTask?.stop();
  discoveryTask = null;
  console.log('[ats-discovery] Cron stopped');
}

export function startLeverDiscoveryCron(expression: string, timezone = 'UTC'): void {
  leverDiscoveryTask?.stop();
  if (!cron.validate(expression)) {
    console.warn(`[lever-discovery] Invalid cron expression "${expression}" — using fallback "0 8 1 * *"`);
    expression = '0 8 1 * *';
  }
  leverDiscoveryTask = cron.schedule(expression, async () => {
    const runId = tryStartRun({ kind: 'discover-lever', label: 'Discovery (Lever) — scheduled', unit: 'boards', cancellable: true });
    if (!runId) { console.log('[lever-discovery] Skipped — lever discovery already running'); return; }
    console.log('[lever-discovery] Starting scheduled discovery run');
    try {
      const result = await runLeverDiscovery(getDb(), runId);
      console.log('[lever-discovery] Done:', result);
      await alertIfDiscoveryEmpty('Lever discovery', result);
    } catch (err) {
      console.error('[lever-discovery] Error:', err);
    } finally {
      endRun(runId);
    }
  }, { timezone });
  console.log(`[lever-discovery] Cron scheduled: "${expression}" (${timezone})`);
}

export function stopLeverDiscoveryCron(): void {
  leverDiscoveryTask?.stop();
  leverDiscoveryTask = null;
  console.log('[lever-discovery] Cron stopped');
}

export function startAtsValidationCron(expression: string, timezone = 'UTC'): void {
  validationTask?.stop();
  if (!cron.validate(expression)) {
    console.warn(`[ats-validation] Invalid cron expression "${expression}" — using fallback "0 8 * * 0"`);
    expression = '0 8 * * 0';
  }
  validationTask = cron.schedule(expression, async () => {
    const runId = tryStartRun({ kind: 'validate', label: 'Validation — scheduled', unit: 'boards', cancellable: true });
    if (!runId) { console.log('[ats-validation] Skipped — validation already running'); return; }
    console.log('[ats-validation] Starting scheduled validation run');
    try {
      const result = await runValidation(getDb(), runId);
      console.log('[ats-validation] Done:', result);
    } catch (err) {
      console.error('[ats-validation] Error:', err);
    } finally {
      endRun(runId);
    }
  }, { timezone });
  console.log(`[ats-validation] Cron scheduled: "${expression}" (${timezone})`);
}

export function stopAtsValidationCron(): void {
  validationTask?.stop();
  validationTask = null;
  console.log('[ats-validation] Cron stopped');
}

export function startGhPoolCron(expression: string, timezone = 'UTC'): void {
  ghPoolTask?.stop();
  if (!cron.validate(expression)) {
    console.warn(`[gh-pool] Invalid cron expression "${expression}" — using fallback "0 5 * * *"`);
    expression = '0 5 * * *';
  }
  ghPoolTask = cron.schedule(expression, async () => {
    console.log('[gh-pool] Starting scheduled Greenhouse pool fetch');
    await acquirePoolLock('Greenhouse');
    const runId = createRun({ kind: 'pool-gh', label: 'Greenhouse pool fetch — scheduled', unit: 'boards', cancellable: true });
    try {
      const result = await fetchGreenhousePool(getDb(), runId);
      console.log('[gh-pool] Done:', result);
    } catch (err) {
      console.error('[gh-pool] Error:', err);
    } finally {
      releasePoolLock();
      endRun(runId);
    }
  }, { timezone });
  console.log(`[gh-pool] Cron scheduled: "${expression}" (${timezone})`);
}

export function stopGhPoolCron(): void {
  ghPoolTask?.stop();
  ghPoolTask = null;
  console.log('[gh-pool] Cron stopped');
}

export function startAshbyPoolCron(expression: string, timezone = 'UTC'): void {
  ashbyPoolTask?.stop();
  if (!cron.validate(expression)) {
    console.warn(`[ashby-pool] Invalid cron expression "${expression}" — using fallback "0 5 * * *"`);
    expression = '0 5 * * *';
  }
  ashbyPoolTask = cron.schedule(expression, async () => {
    console.log('[ashby-pool] Starting scheduled Ashby pool fetch');
    await acquirePoolLock('Ashby');
    const runId = createRun({ kind: 'pool-ashby', label: 'Ashby pool fetch — scheduled', unit: 'boards', cancellable: true });
    try {
      const result = await fetchAshbyPool(getDb(), runId);
      console.log('[ashby-pool] Done:', result);
    } catch (err) {
      console.error('[ashby-pool] Error:', err);
    } finally {
      releasePoolLock();
      endRun(runId);
    }
  }, { timezone });
  console.log(`[ashby-pool] Cron scheduled: "${expression}" (${timezone})`);
}

export function stopAshbyPoolCron(): void {
  ashbyPoolTask?.stop();
  ashbyPoolTask = null;
  console.log('[ashby-pool] Cron stopped');
}

export function startLeverPoolCron(expression: string, timezone = 'UTC'): void {
  leverPoolTask?.stop();
  if (!cron.validate(expression)) {
    console.warn(`[lever-pool] Invalid cron expression "${expression}" — using fallback "45 5 * * *"`);
    expression = '45 5 * * *';
  }
  leverPoolTask = cron.schedule(expression, async () => {
    console.log('[lever-pool] Starting scheduled Lever pool fetch');
    await acquirePoolLock('Lever');
    const runId = createRun({ kind: 'pool-lever', label: 'Lever pool fetch — scheduled', unit: 'boards', cancellable: true });
    try {
      const result = await fetchLeverPool(getDb(), runId);
      console.log('[lever-pool] Done:', result);
    } catch (err) {
      console.error('[lever-pool] Error:', err);
    } finally {
      releasePoolLock();
      endRun(runId);
    }
  }, { timezone });
  console.log(`[lever-pool] Cron scheduled: "${expression}" (${timezone})`);
}

export function stopLeverPoolCron(): void {
  leverPoolTask?.stop();
  leverPoolTask = null;
  console.log('[lever-pool] Cron stopped');
}

export function startTelegramIngestCron(expression: string, timezone = 'UTC'): void {
  telegramIngestTask?.stop();
  if (!cron.validate(expression)) {
    console.warn(`[telegram-ingest] Invalid cron expression "${expression}" — using fallback "0 5 * * *"`);
    expression = '0 5 * * *';
  }
  telegramIngestTask = cron.schedule(expression, async () => {
    console.log('[telegram-ingest] Starting scheduled ingest run');
    await acquirePoolLock('Telegram');
    const runId = createRun({ kind: 'telegram', label: 'Telegram fetch — scheduled', cancellable: false });
    emitToRun(runId, { msg: 'Telegram fetch started…' });
    try {
      const result = await runTelegramIngest(getDb());
      console.log('[telegram-ingest] Done:', result);
      emitToRun(runId, { msg: `Done: ${JSON.stringify(result)}`, done: true });
    } catch (err) {
      console.error('[telegram-ingest] Error:', err);
      emitToRun(runId, { msg: `Failed: ${(err as Error).message}`, done: true });
    } finally {
      releasePoolLock();
      endRun(runId);
    }
  }, { timezone });
  console.log(`[telegram-ingest] Cron scheduled: "${expression}" (${timezone})`);
}

export function stopTelegramIngestCron(): void {
  telegramIngestTask?.stop();
  telegramIngestTask = null;
  console.log('[telegram-ingest] Cron stopped');
}

export function startPoolCleanupCron(): void {
  // Always-on: delete unclaimed pool jobs older than 30 days
  cron.schedule('0 3 * * *', () => {
    try {
      const db = getDb();
      const result = db.prepare(`
        DELETE FROM jobs
        WHERE job_source IN ('Greenhouse', 'Ashby', 'Lever', 'Telegram')
          AND fetched_at < datetime('now', '-30 days')
          AND id NOT IN (SELECT job_id FROM job_profile_states)
      `).run() as { changes: number };
      if (result.changes > 0)
        console.log(`[pool-cleanup] Deleted ${result.changes} stale pool jobs`);

      const postsResult = db.prepare(`
        DELETE FROM telegram_posts
        WHERE last_seen_at < datetime('now', '-5 days')
      `).run() as { changes: number };
      if (postsResult.changes > 0)
        console.log(`[pool-cleanup] Deleted ${postsResult.changes} stale telegram posts`);
    } catch (err) {
      console.error('[pool-cleanup] Error:', err);
    }
  }, { timezone: 'UTC' });
  console.log('[pool-cleanup] Cleanup cron scheduled: daily at 03:00 UTC');
}
