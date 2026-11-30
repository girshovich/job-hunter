/**
 * API Routes — Manual run trigger, test email, status, group CRUD.
 */

import { randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { runPipeline, getIsRunning, getRunStatus, requestStop, isStopRequested, calcOpenAiCost, type RunOptions } from '../pipeline/runner';
import type { DateRange } from '../pipeline/fetcher';
import { sendTestEmail, sendTopUpRequest } from '../pipeline/emailReport';
import { JOB_TYPES } from '../pipeline/types';
import { startSchedule, stopSchedule, getScheduleStatus } from '../pipeline/scheduler';
import { runDiscovery } from '../pipeline/atsDiscovery';
import { runLeverDiscovery } from '../pipeline/leverDiscovery';
import { runValidation } from '../pipeline/atsValidation';
import { startAtsDiscoveryCron, stopAtsDiscoveryCron, startLeverDiscoveryCron, stopLeverDiscoveryCron, startAtsValidationCron, stopAtsValidationCron, startGhPoolCron, stopGhPoolCron, startAshbyPoolCron, stopAshbyPoolCron, startLeverPoolCron, stopLeverPoolCron, startTelegramIngestCron, stopTelegramIngestCron, ATS_DISCOVERY_CRON, ATS_LEVER_CRON, ATS_VALIDATION_CRON } from '../pipeline/atsScheduler';
import { fetchGreenhousePool, fetchAshbyPool, fetchLeverPool, resolvePoolCountries, unresolvedPoolElements } from '../pipeline/atsPoolFetcher';
import { tryAcquirePoolLock, releasePoolLock, getActivePoolFetch } from '../pipeline/poolLock';
import { runTelegramIngest } from '../pipeline/telegramIngest';
import { FIXED_SCHEMA_PROMPT } from '../pipeline/telegramExtract';
import { activeRuns, tryStartRun, createRun, endRun, cancelRun, listActiveRuns, emitToRun } from '../pipeline/atsRunState';
import { refreshApifyLimits } from '../pipeline/apifyLimits';
import { refreshOpenAiLimits } from '../pipeline/openAiLimits';
import { getDb, getMatchesCount, createProfile, MIN_RUN_CREDITS, TOPUP_ENABLED, isPaymentReady, resolveSpendKeys, resolveLimits, PaymentError, type SettingsRow, type SearchGroupRow, type BlacklistedCompanyRow, type RunJobLogRow, type JobWithState, type CvRow, DEFAULT_CV_COMPARISON_PROMPT, DEFAULT_PROVIDER_SELECTION, DEFAULT_PROVIDER_SELECTION_JSON, type ProfileRow } from '../db';
import { resolveCountries, getCanonicalCountries, loadLocationData, labelsToCountrySet, lookupCountry, canonicalRegion, isSourceCountry, isRegionLabel } from '../pipeline/locationNormalizer';
import { acquirePoolLock } from '../pipeline/poolLock';
import { INDEED_CODE } from '../pipeline/providers/indeed';
import { config } from '../config';
import { checkOpenAiBalance } from '../utils/openaiBalance';
import { companyKey } from '../uiHelpers';
import { groupOrDrop } from '../pipeline/locationGrouping';
import { fetchCompanyLogos } from '../pipeline/companyLogos';
import { checkAndProfileCompany, type EnrichmentOutput } from '../pipeline/companyEnrichment';
import { invalidateJobsDatesCache } from './jobs';
import { getCompanyProfile, getCompanyUserContext, buildCompanyLinks } from './company';
import { newStatusId, incomingStatusId, todayIn, profileTimezone, daysSince, listStatuses, statusMap, setJobStatus, recomputeCurrent,
         jobHistory, shortcuts, idsOfTypes, legacyApplied, MAX_STATUSES, MAX_STATUS_NAME, STATUS_TYPES, ASSIGNABLE_TYPES, TYPE_META, type StatusType, type StatusRow } from '../statuses';
import OpenAI from 'openai';

const router = Router();

// Pre-flight check — validates everything required to run the pipeline
router.get('/preflight', (req: Request, res: Response) => {
  try {
    const db = getDb();
    const profileId = req.profile.id;
    const settings = db.prepare('SELECT * FROM settings WHERE profile_id = ?').get(profileId) as SettingsRow;
    const activeGroups = db
      .prepare('SELECT * FROM search_groups WHERE profile_id = ? AND is_active = 1 ORDER BY id ASC')
      .all(profileId) as SearchGroupRow[];

    const errors: string[] = [];

    const useJhCredits = (settings?.use_jh_credits ?? 1) !== 0;
    if (useJhCredits) {
      // Resolving through the chokepoint keeps this advisory check on exactly the same rule the
      // runner enforces, so the UI can never green-light a run the pipeline will refuse.
      try {
        const { openAiKey, apifyToken } = resolveSpendKeys(db, profileId);
        if (!openAiKey)  errors.push('Global OpenAI API key is not configured — ask admin to add it in Settings → Admin → Global API Keys.');
        if (!apifyToken) errors.push('Global Apify API token is not configured — ask admin to add it in Settings → Admin → Global API Keys.');
      } catch (err) {
        errors.push((err as Error).message);
      }
    } else {
      // No config.* fallback here: own-keys means the profile's own keys. Falling back to the
      // instance env vars let a profile run the pipeline on the operator's accounts, unmetered —
      // credit deduction only happens in credits mode, so that spend left no trace anywhere.
      const openAiKey = settings?.user_openai_api_key?.trim();
      const apifyKey  = settings?.user_apify_api_token?.trim();
      if (!openAiKey) errors.push('OpenAI API key is not set — add it in Settings → AI Setup → Use my own API keys.');
      if (!apifyKey)  errors.push('Apify API token is not set — add it in Settings → AI Setup → Use my own API keys.');
    }

    if (activeGroups.length === 0) {
      errors.push('No active Roles configured — add at least one Role in Settings.');
    } else {
      for (const g of activeGroups) {
        const effectiveProfileDesc = g.use_main_profile_description
          ? settings?.profile_description?.trim()
          : g.profile_description?.trim();
        if (!effectiveProfileDesc || !g.scoring_criteria?.trim()) {
          const name = g.group_name ? `"${g.group_name}"` : `#${g.id}`;
          errors.push(`Role ${name} is missing Profile Description or Scoring Criteria — edit the Role in Settings.`);
        }
      }
    }

    if (!settings?.dedup_system_prompt?.trim())
      errors.push('Deduplication prompt is empty — fill it in Settings → AI Settings.');
    if (!settings?.summary_prompt?.trim())
      errors.push('Summary prompt is empty — fill it in Settings → AI Settings.');

    res.json({ ok: errors.length === 0, errors });
  } catch (err) {
    res.json({ ok: false, errors: ['Failed to check configuration: ' + (err as Error).message] });
  }
});

// Trigger a manual pipeline run
router.post('/run', async (req: Request, res: Response) => {
  const profileId = req.profile.id;
  if (getIsRunning(profileId)) {
    res.status(409).json({ success: false, error: 'Pipeline is already running.' });
    return;
  }

  const b = req.body as Record<string, unknown>;

  // Parse optional groupIds
  const groupIds = Array.isArray(b.groupIds)
    ? (b.groupIds as unknown[]).map((id) => parseInt(String(id), 10)).filter((n) => !isNaN(n))
    : undefined;

  // Parse optional dateRange
  let dateRange: DateRange = '24h';
  if (b.dateRange === '7d') dateRange = '7d';
  else if (b.dateRange === 'month') dateRange = 'month';

  // Parse optional providers override
  const validProviders = ['harvestapi', 'valig', 'indeed', 'stepstone', 'greenhouse', 'ashby', 'lever', 'telegram'];
  const providers = Array.isArray(b.providers)
    ? (b.providers as unknown[]).map(String).filter((p) => validProviders.includes(p))
    : undefined;

  const resolvedProviders = providers?.length ? providers : undefined;
  const runOptions: RunOptions = { groupIds, dateRange, providers: resolvedProviders };

  // Check the profile can pay for this run: credits above the floor, or its own keys actually
  // saved. The own-keys arm is what stops a profile running the pipeline on the instance's env
  // keys — `GET /preflight` only advises the UI, so this handler is the gate. runner.ts repeats
  // the check because a scheduled run never passes through here.
  const db = getDb();
  const settings = db.prepare('SELECT use_jh_credits, credits_balance, user_openai_api_key, user_apify_api_token FROM settings WHERE profile_id = ?').get(profileId) as { use_jh_credits: number; credits_balance: number; user_openai_api_key: string; user_apify_api_token: string } | undefined;
  if ((settings?.use_jh_credits ?? 1) !== 0) {
    const balance = settings?.credits_balance ?? 0;
    if (balance < MIN_RUN_CREDITS) {
      res.status(402).json({ success: false, error: `Insufficient credits ($${balance.toFixed(2)}). Please top up to at least $${MIN_RUN_CREDITS.toFixed(2)} to run.` });
      return;
    }
  } else if (!isPaymentReady(settings)) {
    res.status(402).json({ success: false, error: 'Own API keys are not set. Add your OpenAI key and Apify token in Settings → AI Setup, or switch to credits.' });
    return;
  }

  // Persist Run Once date range + provider selection as defaults for next time
  // (separate columns from the schedule, so the two don't overwrite each other).
  db.prepare('UPDATE settings SET run_date_range = ?, run_providers = COALESCE(?, run_providers) WHERE profile_id = ?')
    .run(dateRange, resolvedProviders ? JSON.stringify(resolvedProviders) : null, profileId);

  // Respond immediately, run in background
  res.json({ success: true, message: 'Pipeline started. Check dashboard for results.' });

  runPipeline('manual', profileId, runOptions).catch((err) => {
    console.error('[api] Manual pipeline run failed:', err);
  });
});

// Stop the run in progress. Cooperative: the pipeline stops at its next checkpoint, so the
// in-flight provider/LLM call still finishes. Never touches the schedule.
router.post('/run/stop', (req: Request, res: Response) => {
  if (!requestStop(req.profile.id)) {
    res.status(409).json({ success: false, error: 'No run is in progress.' });
    return;
  }
  res.json({ success: true });
});

// Pipeline status (used by Run Now polling)
router.get('/status', (req: Request, res: Response) => {
  const profileId = req.profile.id;
  const { isRunning, lastRun, stage } = getRunStatus(profileId);

  // Also fetch the latest DB run for the dashboard card
  const db = getDb();
  const lastDbRun = db.prepare(`
    SELECT
      MIN(ran_at)            AS ran_at,
      SUM(jobs_fetched)      AS jobs_fetched,
      SUM(jobs_scored)       AS jobs_scored,
      SUM(jobs_strong_match) AS jobs_strong_match,
      SUM(jobs_weak_match)   AS jobs_weak_match,
      SUM(jobs_no_match)     AS jobs_no_match,
      SUM(jobs_duplicate)    AS jobs_duplicate,
      SUM(duration_ms)       AS duration_ms,
      CASE
        WHEN COUNT(*) = SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) THEN 'success'
        WHEN COUNT(*) = SUM(CASE WHEN status = 'failed'  THEN 1 ELSE 0 END) THEN 'failed'
        WHEN SUM(CASE WHEN status = 'stopped' THEN 1 ELSE 0 END) > 0 THEN 'stopped'
        ELSE 'partial_error'
      END AS status,
      GROUP_CONCAT(error_log, '\n') AS error_log
    FROM search_runs
    WHERE profile_id = ?
      AND trigger != 'cv'
      AND COALESCE(session_id, CAST(id AS TEXT)) = (
        SELECT COALESCE(session_id, CAST(id AS TEXT))
        FROM search_runs WHERE profile_id = ? AND status != 'running' AND trigger != 'cv'
        ORDER BY ran_at DESC LIMIT 1
      )
      AND status != 'running'
  `).get(profileId, profileId);

  res.json({
    isRunning,
    stopRequested: isStopRequested(profileId),
    lastRun: lastRun || lastDbRun || null,
    stage: stage || null,
  });
});

// Send test email
router.post('/test-email', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const settings = db.prepare('SELECT * FROM settings WHERE profile_id = ?').get(req.profile.id) as SettingsRow;
    const resendApiKey = settings.resend_api_key || config.resendApiKey;
    const emailFrom = settings.email_from || config.emailFrom;
    const profileRow = db.prepare('SELECT email FROM profiles WHERE id = ?').get(req.profile.id) as { email: string } | undefined;
    const recipientEmail = profileRow?.email || '';
    if (!recipientEmail) {
      return res.status(400).json({ success: false, error: 'No profile email configured.' });
    }
    await sendTestEmail(recipientEmail, resendApiKey, emailFrom, (settings.app_url || '').trim());
    res.json({ success: true, message: `Test email sent to ${recipientEmail}` });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

// Top-up request — user asks for credits; the message is emailed to the operator.
router.post('/topup-request', async (req: Request, res: Response) => {
  try {
    // The modal no longer offers the form, but the endpoint stays reachable — refuse here too.
    if (!TOPUP_ENABLED) {
      return res.status(403).json({ success: false, error: 'Top-ups are temporarily off.' });
    }
    const message = String(req.body.message || '').trim();
    if (!message) {
      return res.status(400).json({ success: false, error: 'Please write a message before sending.' });
    }
    const db = getDb();
    const settings = db.prepare('SELECT * FROM settings WHERE profile_id = ?').get(req.profile.id) as SettingsRow;
    const resendApiKey = settings.resend_api_key || config.resendApiKey;
    const emailFrom = settings.email_from || config.emailFrom;
    const profileRow = db.prepare('SELECT email FROM profiles WHERE id = ?').get(req.profile.id) as { email: string } | undefined;
    // Same operator lookup the rate-limit alert uses.
    const admin = db.prepare(`
      SELECT p.email, s.app_url
      FROM profiles p
      LEFT JOIN settings s ON s.profile_id = p.id
      WHERE p.is_admin = 1
      LIMIT 1
    `).get() as { email?: string; app_url?: string } | undefined;
    if (!admin?.email) {
      return res.status(500).json({ success: false, error: 'Could not send your request. Please use Telegram.' });
    }
    await sendTopUpRequest(
      admin.email,
      profileRow?.email || '',
      Number(settings.credits_balance || 0),
      message.slice(0, 2000),
      resendApiKey,
      emailFrom,
      admin.app_url?.trim() || '',
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

// ---- API Key Tests ----

router.post('/test/apify', async (req: Request, res: Response) => {
  const token = String((req.body as Record<string, unknown>).token || '').trim();
  if (!token) {
    res.status(400).json({ success: false, error: 'No token provided.' });
    return;
  }
  try {
    const response = await fetch(`https://api.apify.com/v2/users/me?token=${encodeURIComponent(token)}`);
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Apify API error ${response.status}: ${text.slice(0, 200)}`);
    }
    const data = await response.json() as { data?: { username?: string } };
    const username = data?.data?.username || 'unknown';

    // The user is looking at this token right now, so it is the cheapest moment to learn the
    // account's real concurrency ceiling and cache it. Detection failing must not turn a valid
    // key into a failed test.
    //
    // Cached against **this profile's own row**, never the row `resolveLimits` would pick. A user
    // on credits resolves to the admin row, so routing the write that way let anyone with a login
    // overwrite the operator's detected ceiling just by pasting their own token and pressing Test
    // key — no save required, and a Free-tier token would drop every credits user to 4 concurrent
    // runs for a day. The token being tested belongs to whoever is testing it, so the answer
    // belongs on their row. For the admin that row *is* the row credits users read, which is what
    // makes testing the global token still work.
    const db = getDb();
    const detected = await refreshApifyLimits(db, req.profile.id, token);
    const suffix = detected ? ` — plan allows ${detected} concurrent Actor runs` : '';
    res.json({ success: true, message: `Connected as ${username}${suffix}` });
  } catch (err) {
    res.status(400).json({ success: false, error: (err as Error).message });
  }
});

router.post('/test/openai', async (req: Request, res: Response) => {
  const key = String((req.body as Record<string, unknown>).token || '').trim();
  if (!key) {
    res.status(400).json({ success: false, error: 'No API key provided.' });
    return;
  }
  try {
    const db = getDb();
    const settings = db.prepare('SELECT ai_model FROM settings WHERE profile_id = ?').get(req.profile.id) as { ai_model: string } | undefined;
    const model = settings?.ai_model ?? '';

    // The validity check *is* the measurement: a real call returns the account's rate-limit headers,
    // so testing a key also learns what it allows, at no extra cost and no extra call. Cached
    // against this profile's own row — never the row `resolveLimits` would pick, or a user on
    // credits would overwrite the operator's figures with their own account's.
    const { limits, measured } = await refreshOpenAiLimits(db, req.profile.id, key, [model]);
    // `measured`, not `limits` — a reading stored a month ago must not vouch for the key typed now.
    if (!measured.includes(model)) throw new Error('Key rejected, or the account returned no usable response.');
    const m = limits[model];

    res.json({ success: true, message: `OpenAI key is valid — scores up to ${m.concurrency} job(s) at once on ${model}.` });
  } catch (err) {
    res.status(400).json({ success: false, error: (err as Error).message });
  }
});

router.post('/test/resend', async (req: Request, res: Response) => {
  const key = String((req.body as Record<string, unknown>).token || '').trim();
  if (!key) {
    res.status(400).json({ success: false, error: 'No API key provided.' });
    return;
  }
  try {
    const { Resend } = await import('resend');
    const resend = new Resend(key);
    const { data, error } = await resend.domains.list();
    if (error) {
      // A "restricted to send emails only" error means auth passed — key is valid, just limited scope
      if (error.message?.toLowerCase().includes('restricted')) {
        res.json({ success: true, message: 'Resend key is valid (email-only permissions).' });
        return;
      }
      throw new Error(error.message);
    }
    const count = (data as { data?: unknown[] })?.data?.length ?? 0;
    res.json({ success: true, message: `Resend key is valid. ${count} domain(s) configured.` });
  } catch (err) {
    res.status(400).json({ success: false, error: (err as Error).message });
  }
});

// ── Admin: set credits balance for a profile ──
router.post('/admin/credits', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) {
    return res.status(403).json({ error: 'Admin only.' });
  }
  const db = getDb();
  const b = req.body as Record<string, unknown>;
  const targetProfileId = parseInt(String(b.profileId || '0'), 10);
  const credits = parseFloat(String(b.credits ?? ''));

  if (isNaN(targetProfileId) || targetProfileId <= 0) {
    return res.status(400).json({ error: 'Invalid profileId.' });
  }
  if (isNaN(credits) || credits < 0) {
    return res.status(400).json({ error: 'Credits must be a number ≥ 0.' });
  }

  const profile = db.prepare('SELECT id FROM profiles WHERE id = ?').get(targetProfileId);
  if (!profile) {
    return res.status(404).json({ error: 'Profile not found.' });
  }

  db.prepare('UPDATE settings SET credits_balance = ? WHERE profile_id = ?').run(credits, targetProfileId);
  res.json({ success: true, credits });
});

// ── Admin: create profile ──
router.post('/profiles', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) {
    return res.status(403).json({ success: false, error: 'Admin only.' });
  }
  const db = getDb();
  const body = req.body as Record<string, string>;
  const email = String(body.email || '').trim().toLowerCase();

  if (!email || !email.includes('@') || !email.includes('.')) {
    return res.status(400).json({ success: false, error: 'Invalid email.' });
  }
  const existing = db.prepare('SELECT id FROM profiles WHERE email = ?').get(email);
  if (existing) {
    return res.status(400).json({ success: false, error: 'A profile with this email already exists.' });
  }

  const { id: newId, createdAt } = createProfile(db, email);

  res.json({ success: true, profile: { id: newId, email, is_admin: 0, created_at: createdAt } });
});

// ── Admin: delete profile ──
// Erases every profile-scoped row and leaves only a `deleted_profiles` tombstone. Three things make
// this more than a loop of DELETEs:
//
//  1. **Order is forced by foreign keys.** `PRAGMA foreign_keys = ON` (db.ts), and `search_groups(id)`
//     is referenced NO ACTION by `job_profile_states.group_id`, `run_job_logs.group_id` and
//     `jobs.group_id` — so the roles must go *after* the rows pointing at them or SQLite raises
//     "FOREIGN KEY constraint failed". One transaction, because a throw halfway through used to leave
//     a shredded account that could still log in.
//  2. **`otp_codes` is keyed by email, not profile_id**, and nothing else in the app ever prunes it.
//     It is the only table that would still hold the address after the profile row is gone.
//  3. **The schedule outlives the row twice over** — `stopSchedule` cancels the in-memory node-cron
//     entry, and dropping the `settings` row stops `index.ts` re-registering it on the next boot from
//     `WHERE schedule_active = 1` (that query never joined `profiles`, so a deleted profile's cron
//     used to come back on every restart and spend against the operator's keys).
//
// Canonical shared data stays: `jobs`, `job_descriptions`, `companies`, locations/regions, the ATS
// pool and Telegram tables carry no per-profile meaning. Jobs only this profile ever matched are left
// unclaimed; the daily pool cleanup already reaps unclaimed pool rows after 30 days.
router.post('/profiles/:id/delete', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) {
    return res.status(403).json({ success: false, error: 'Admin only.' });
  }
  const targetId = parseInt(req.params.id, 10);
  if (targetId === req.profile.id) {
    return res.status(400).json({ success: false, error: 'Cannot delete your own account.' });
  }

  const db = getDb();
  const target = db.prepare('SELECT * FROM profiles WHERE id = ?').get(targetId) as ProfileRow | undefined;
  if (!target) {
    return res.status(404).json({ success: false, error: 'Profile not found.' });
  }
  if (target.is_admin === 1) {
    return res.status(400).json({ success: false, error: 'Cannot delete the admin account.' });
  }
  // A run in flight re-inserts search_runs/run_job_logs rows after the transaction commits, and its
  // profile lookups start returning undefined. Refuse rather than race it.
  if (getIsRunning(targetId)) {
    return res.status(409).json({ success: false, error: 'This profile has a run in progress. Stop it first, then delete.' });
  }

  stopSchedule(targetId);

  db.transaction(() => {
    const settings = db.prepare(
      'SELECT credits_balance, credits_overspent_usd FROM settings WHERE profile_id = ?',
    ).get(targetId) as { credits_balance: number; credits_overspent_usd: number } | undefined;
    const spend = db.prepare(`
      SELECT COALESCE(SUM(COALESCE(cost_openai_usd, 0) + COALESCE(cost_apify_usd, 0)), 0) AS total
      FROM search_runs WHERE profile_id = ?
    `).get(targetId) as { total: number };

    db.prepare('DELETE FROM run_job_logs WHERE run_id IN (SELECT id FROM search_runs WHERE profile_id = ?)').run(targetId);
    db.prepare('DELETE FROM search_runs WHERE profile_id = ?').run(targetId);
    db.prepare('DELETE FROM job_profile_states WHERE profile_id = ?').run(targetId);
    // Jobs this profile added by hand. They are private to it by construction (nobody else has a
    // state row), so deleting them is correct — and without this they linger forever as unreachable
    // rows that `ON DELETE SET NULL` has stripped of their owner (PRD §7.26, §8).
    db.prepare('DELETE FROM jobs WHERE created_by_profile_id = ?').run(targetId);
    db.prepare('DELETE FROM search_groups WHERE profile_id = ?').run(targetId);
    db.prepare('DELETE FROM settings WHERE profile_id = ?').run(targetId);
    db.prepare('DELETE FROM cvs WHERE profile_id = ?').run(targetId);
    db.prepare('DELETE FROM blacklisted_companies WHERE profile_id = ?').run(targetId);
    db.prepare('DELETE FROM company_notes WHERE profile_id = ?').run(targetId);
    db.prepare('DELETE FROM email_change_requests WHERE profile_id = ?').run(targetId);
    db.prepare('DELETE FROM sessions WHERE profile_id = ?').run(targetId);
    db.prepare('DELETE FROM otp_codes WHERE email = ?').run(target.email);

    // Pre-vMT snapshot of `jobs`, still carrying that migration's per-profile columns. Absent only if
    // the vMT block itself failed, which its own catch swallows.
    const hasBackup = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'jobs_backup_vMT'`).get();
    if (hasBackup) db.prepare('DELETE FROM jobs_backup_vMT WHERE profile_id = ?').run(targetId);

    db.prepare('DELETE FROM profiles WHERE id = ?').run(targetId);
    db.prepare(`
      INSERT INTO deleted_profiles
        (profile_id, deleted_at, final_credits_balance, final_credits_overspent_usd, lifetime_cost_usd)
      VALUES (?, ?, ?, ?, ?)
    `).run(targetId, new Date().toISOString(), settings?.credits_balance ?? 0, settings?.credits_overspent_usd ?? 0, spend.total);
  });

  console.log(`[admin] Profile ${targetId} deleted by admin ${req.profile.id}; tombstone written.`);
  res.json({ success: true });
});

// Stats summary for dashboard polling
router.get('/stats', (req: Request, res: Response) => {
  const db = getDb();
  const profileId = req.profile.id;

  const totalJobs = (db.prepare('SELECT COUNT(*) as c FROM job_profile_states WHERE profile_id = ?').get(profileId) as { c: number }).c;
  const newJobs = (
    db.prepare(`SELECT COUNT(*) as c FROM job_profile_states WHERE profile_id = ? AND seen = 0 AND is_duplicate = 0 AND ai_verdict = 'STRONG_MATCH'`).get(profileId) as { c: number }
  ).c;
  const lastRun = db.prepare(`
    SELECT
      MIN(ran_at)            AS ran_at,
      SUM(jobs_fetched)      AS jobs_fetched,
      SUM(jobs_scored)       AS jobs_scored,
      SUM(jobs_strong_match) AS jobs_strong_match,
      SUM(jobs_weak_match)   AS jobs_weak_match,
      SUM(jobs_no_match)     AS jobs_no_match,
      SUM(jobs_duplicate)    AS jobs_duplicate,
      SUM(duration_ms)       AS duration_ms,
      CASE
        WHEN COUNT(*) = SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) THEN 'success'
        WHEN COUNT(*) = SUM(CASE WHEN status = 'failed'  THEN 1 ELSE 0 END) THEN 'failed'
        WHEN SUM(CASE WHEN status = 'stopped' THEN 1 ELSE 0 END) > 0 THEN 'stopped'
        ELSE 'partial_error'
      END AS status,
      GROUP_CONCAT(error_log, '\n') AS error_log
    FROM search_runs
    WHERE profile_id = ?
      AND trigger != 'cv'
      AND COALESCE(session_id, CAST(id AS TEXT)) = (
        SELECT COALESCE(session_id, CAST(id AS TEXT))
        FROM search_runs WHERE profile_id = ? AND status != 'running' AND trigger != 'cv'
        ORDER BY ran_at DESC LIMIT 1
      )
      AND status != 'running'
  `).get(profileId, profileId);

  res.json({ totalJobs, newJobs, lastRun, isRunning: getIsRunning(profileId) });
});

// ---- Cron Schedule ----

router.get('/schedule/status', (req: Request, res: Response) => {
  const db = getDb();
  const profileId = req.profile.id;
  const settings = db.prepare('SELECT email_send_time, timezone, schedule_date_range, schedule_group_ids, cron_schedule, scraping_providers, run_date_range, run_providers FROM settings WHERE profile_id = ?').get(profileId) as Pick<SettingsRow, 'email_send_time' | 'timezone' | 'schedule_date_range' | 'schedule_group_ids' | 'cron_schedule' | 'scraping_providers' | 'run_date_range' | 'run_providers'> | undefined;
  const savedGroupIds: number[] = settings?.schedule_group_ids ? JSON.parse(settings.schedule_group_ids) : [];
  const groups = db.prepare('SELECT id, group_name, is_active FROM search_groups WHERE profile_id = ? ORDER BY id ASC').all(profileId) as Array<{ id: number; group_name: string; is_active: number }>;
  res.json({
    success: true,
    ...getScheduleStatus(profileId),
    email_send_time: settings?.email_send_time || '07:00',
    timezone: settings?.timezone || 'Asia/Yerevan',
    schedule_date_range: settings?.schedule_date_range || '24h',
    schedule_group_ids: savedGroupIds,
    scraping_providers: JSON.parse(settings?.scraping_providers || DEFAULT_PROVIDER_SELECTION_JSON),
    run_date_range: settings?.run_date_range || '24h',
    run_providers: JSON.parse(settings?.run_providers || DEFAULT_PROVIDER_SELECTION_JSON),
    groups,
  });
});

router.post('/schedule/start', async (req: Request, res: Response) => {
  const db = getDb();
  const profileId = req.profile.id;
  const b = req.body as Record<string, unknown>;

  // Layer 1 already refuses an unfunded run at fire time; this only turns a silent 3am failure into
  // an immediate error. Same wording as POST /api/run so the two gates cannot read differently.
  const paySettings = db.prepare('SELECT use_jh_credits, credits_balance, user_openai_api_key, user_apify_api_token FROM settings WHERE profile_id = ?').get(profileId) as
    { use_jh_credits: number; credits_balance: number; user_openai_api_key: string; user_apify_api_token: string } | undefined;
  if (!isPaymentReady(paySettings)) {
    const balance = paySettings?.credits_balance ?? 0;
    res.status(402).json({
      success: false,
      error: (paySettings?.use_jh_credits ?? 1) !== 0
        ? `Insufficient credits ($${balance.toFixed(2)}). Please top up to at least $${MIN_RUN_CREDITS.toFixed(2)} to run.`
        : 'Own API keys are not set. Add your OpenAI key and Apify token in Settings → AI Setup, or switch to credits.',
    });
    return;
  }

  const emailSendTime = String(b.email_send_time || '').trim() || null;
  const timezone = String(b.timezone || '').trim() || null;
  const scheduleDateRange = (b.schedule_date_range === '7d' ? '7d' : '24h') as '24h' | '7d';
  // schedule_days: '*' for daily, or '1,3,5' etc. for specific days
  const scheduleDays = String(b.schedule_days || '*').trim().replace(/[^0-9,*]/g, '') || '*';
  // group_ids: snapshot the explicitly selected IDs; if none provided, snapshot currently active ones
  let groupIds: number[] = Array.isArray(b.group_ids)
    ? (b.group_ids as unknown[]).map((id) => parseInt(String(id), 10)).filter((n) => !isNaN(n))
    : [];

  // Always snapshot a concrete list so the schedule runs exactly those roles,
  // regardless of future is_active changes.
  if (groupIds.length === 0) {
    const activeNow = db.prepare('SELECT id FROM search_groups WHERE profile_id = ? AND is_active = 1 ORDER BY id ASC').all(profileId) as Array<{ id: number }>;
    groupIds = activeNow.map((g) => g.id);
  }

  // Parse and validate providers
  const validSchedProviders = ['harvestapi', 'valig', 'indeed', 'stepstone', 'greenhouse', 'ashby', 'lever', 'telegram'];
  const rawSchedProviders = Array.isArray(b.providers)
    ? (b.providers as unknown[]).map(String).filter((p) => validSchedProviders.includes(p))
    : [];
  const schedProviders = rawSchedProviders.length > 0 ? rawSchedProviders : [...DEFAULT_PROVIDER_SELECTION];

  const updates: string[] = [];
  const params: unknown[] = [];
  if (emailSendTime) {
    updates.push('email_send_time = ?');
    params.push(emailSendTime);
  }
  if (timezone) {
    updates.push('timezone = ?');
    params.push(timezone);
  }
  // Build and save the full cron expression
  const timeVal = emailSendTime || '07:00';
  const [hStr, mStr] = timeVal.split(':');
  const expression = `${parseInt(mStr || '0', 10)} ${parseInt(hStr || '7', 10)} * * ${scheduleDays}`;
  // Clearing the pause stamp here is what keeps `schedule_paused_reason` honest: it means
  // "the inactivity reaper stopped this one", so it must not outlive the schedule it described.
  updates.push('cron_schedule = ?', 'schedule_date_range = ?', 'schedule_group_ids = ?', 'scraping_providers = ?', 'schedule_active = ?', 'schedule_paused_at = NULL', 'schedule_paused_reason = NULL', 'updated_at = ?');
  params.push(expression, scheduleDateRange, JSON.stringify(groupIds), JSON.stringify(schedProviders), 1, new Date().toISOString());
  db.prepare(`UPDATE settings SET ${updates.join(', ')} WHERE profile_id = ?`).run(...params, profileId);

  const settings = db.prepare('SELECT timezone FROM settings WHERE profile_id = ?').get(profileId) as Pick<SettingsRow, 'timezone'> | undefined;
  const tz = settings?.timezone || 'Asia/Yerevan';
  startSchedule(profileId, expression, tz, scheduleDateRange, groupIds, schedProviders);
  const allGroups = db.prepare('SELECT id, group_name, is_active FROM search_groups WHERE profile_id = ? ORDER BY id ASC').all(profileId) as Array<{ id: number; group_name: string; is_active: number }>;
  res.json({ success: true, expression, timezone: tz, schedule_date_range: scheduleDateRange, schedule_group_ids: groupIds, scraping_providers: schedProviders, groups: allGroups });
});

router.post('/schedule/stop', (req: Request, res: Response) => {
  stopSchedule(req.profile.id);
  getDb().prepare(`UPDATE settings SET schedule_active = 0 WHERE profile_id = ?`).run(req.profile.id);
  res.json({ success: true });
});

// ---- Search Groups CRUD ----

interface GroupBody {
  group_name: string;
  locations: string[];
  keywords: string[];
  job_type: string;
  work_modes: string[];
  profile_description: string;
  use_main_profile_description: number;
  industries_list: string;
  other_expectations: string;
  scoring_criteria: string;
  no_match_criteria: string;
  disqualifiers: string;
  hate_industries: string;
  salary_expectation: string;
  other_disqualifiers: string;
  title_filter: string;
  score_no_match_max: number;
  score_weak_match_max: number;
  score_strong_match_min: number;
}

// A bare work-mode word is not a place: it never resolves to a country, so the ATS providers
// throw at fetch time (greenhouse/lever/ashby) and the whole run lands as partial_error. Work
// mode has its own field. Qualified forms like "Remote US" still resolve and stay allowed.
const WORK_MODE_WORDS = new Set([
  'remote', 'hybrid', 'onsite', 'on-site', 'on site',
  'office', 'in-office', 'in office', 'wfh', 'work from home',
]);

function parseGroupBody(body: unknown): GroupBody {
  const b = body as Record<string, unknown>;

  const locations = (Array.isArray(b.locations) ? b.locations : [])
    .map((l: unknown) => String(l).trim())
    .filter(Boolean);

  const keywords = (Array.isArray(b.keywords) ? b.keywords : [])
    .map((k: unknown) => String(k).trim())
    .filter(Boolean);

  const workModes = (Array.isArray(b.work_modes) ? b.work_modes : [])
    .map((w: unknown) => String(w).trim())
    .filter(Boolean);

  // Job types: canonical tokens; empty array = no filter (all types). Kept empty when
  // the user clears every checkbox — the "default to full-time" is a UI/new-role default only.
  const jobTypes = (Array.isArray(b.job_type) ? b.job_type : [])
    .map((t: unknown) => String(t).toLowerCase().trim())
    .filter((t) => (JOB_TYPES as readonly string[]).includes(t));

  const noMatchMax   = parseInt(String(b.score_no_match_max), 10);
  const weakMatchMax = parseInt(String(b.score_weak_match_max), 10);
  const strongMin    = parseInt(String(b.score_strong_match_min), 10);

  const useMainProfile = (b.use_main_profile_description === 1 || b.use_main_profile_description === true || b.use_main_profile_description === '1') ? 1 : 0;

  if (locations.length === 0) throw new Error('At least one location is required.');
  const workModeLocation = locations.find((l) => WORK_MODE_WORDS.has(l.toLowerCase()));
  if (workModeLocation) {
    throw new Error(`"${workModeLocation}" is a work mode, not a location. Set it under Work mode and enter a country or city here.`);
  }
  if (keywords.length === 0)  throw new Error('At least one keyword is required.');
  if (!useMainProfile && !String(b.profile_description || '').trim()) throw new Error('A profile description is required.');
  if (!String(b.scoring_criteria || '').trim()) throw new Error('A role scoring guide is required.');
  if (!String(b.no_match_criteria || '').trim()) throw new Error('At least one rejection rule is required.');
  if (
    isNaN(noMatchMax) || isNaN(weakMatchMax) || isNaN(strongMin) ||
    noMatchMax < 0 || noMatchMax > 99 ||
    weakMatchMax <= noMatchMax || weakMatchMax > 99 ||
    strongMin !== weakMatchMax + 1
  ) {
    throw new Error(
      'Invalid score thresholds. Ensure: 0 ≤ no_match_max < weak_match_max, and strong_match_min = weak_match_max + 1',
    );
  }

  return {
    group_name: String(b.group_name || '').trim().slice(0, 50),
    locations,
    keywords,
    job_type: JSON.stringify(jobTypes),
    work_modes: workModes,
    profile_description: String(b.profile_description || ''),
    use_main_profile_description: useMainProfile,
    industries_list: String(b.industries_list || ''),
    other_expectations: String(b.other_expectations || ''),
    scoring_criteria: String(b.scoring_criteria || ''),
    no_match_criteria: String(b.no_match_criteria || ''),
    disqualifiers: String(b.disqualifiers || ''),
    hate_industries: String(b.hate_industries || ''),
    salary_expectation: String(b.salary_expectation || ''),
    other_disqualifiers: String(b.other_disqualifiers || ''),
    title_filter: String(b.title_filter || '').trim(),
    score_no_match_max: noMatchMax,
    score_weak_match_max: weakMatchMax,
    score_strong_match_min: strongMin,
  };
}

// Resolve location strings → country name + Indeed/Greenhouse/Ashby mapping (used by the role edit modal)
router.post('/resolve-locations', async (req: Request, res: Response) => {
  try {
    const raw = (req.body as Record<string, unknown>).locations;
    const locations = Array.isArray(raw) ? (raw as unknown[]).map(String).filter(Boolean) : [];
    if (locations.length === 0) { res.json({}); return; }
    const countryNames = await resolveCountries(locations);
    const result: Record<string, { countryName: string | null; code: string | null; atsSupported: boolean }> = {};
    for (const loc of locations) {
      const countryName = countryNames.get(loc) ?? null;
      const code = countryName ? (INDEED_CODE[countryName.toLowerCase().trim()] ?? null) : null;
      result[loc] = { countryName, code, atsSupported: countryName != null };
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// GET /api/groups — list groups for active profile
router.get('/groups', (req: Request, res: Response) => {
  const db = getDb();
  const groups = db.prepare('SELECT * FROM search_groups WHERE profile_id = ? ORDER BY id ASC').all(req.profile.id) as SearchGroupRow[];
  res.json({ success: true, groups });
});

// POST /api/groups — create a group under active profile
router.post('/groups', (req: Request, res: Response) => {
  try {
    const db = getDb();
    const profileId = req.profile.id;
    const count = (db.prepare('SELECT COUNT(*) as c FROM search_groups WHERE profile_id = ?').get(profileId) as { c: number }).c;
    if (count >= 15) {
      res.status(409).json({ success: false, error: 'Maximum of 15 roles reached.' });
      return;
    }
    const body = parseGroupBody(req.body);
    const now = new Date().toISOString();

    const result = db.prepare(`
      INSERT INTO search_groups (profile_id, group_name, locations, keywords, job_type, work_modes, ai_system_prompt, profile_description, use_main_profile_description, industries_list, other_expectations, scoring_criteria, no_match_criteria, disqualifiers, hate_industries, salary_expectation, other_disqualifiers, title_filter, score_no_match_max, score_weak_match_max, score_strong_match_min, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      profileId,
      body.group_name,
      JSON.stringify(body.locations),
      JSON.stringify(body.keywords),
      body.job_type,
      JSON.stringify(body.work_modes),
      body.profile_description,
      body.use_main_profile_description,
      body.industries_list,
      body.other_expectations,
      body.scoring_criteria,
      body.no_match_criteria,
      body.disqualifiers,
      body.hate_industries,
      body.salary_expectation,
      body.other_disqualifiers,
      body.title_filter,
      body.score_no_match_max,
      body.score_weak_match_max,
      body.score_strong_match_min,
      now, now,
    );

    const created = db
      .prepare('SELECT * FROM search_groups WHERE id = ?')
      .get(result.lastInsertRowid) as SearchGroupRow;

    res.status(201).json({ success: true, group: created });
  } catch (err) {
    res.status(400).json({ success: false, error: (err as Error).message });
  }
});

// PUT /api/groups/:id — update a group
router.put('/groups/:id', (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      res.status(400).json({ success: false, error: 'Invalid group id.' });
      return;
    }

    const body = parseGroupBody(req.body);
    const db = getDb();

    const existing = db.prepare('SELECT id FROM search_groups WHERE id = ? AND profile_id = ?').get(id, req.profile.id);
    if (!existing) {
      res.status(404).json({ success: false, error: 'Group not found.' });
      return;
    }

    db.prepare(`
      UPDATE search_groups
      SET group_name = ?, locations = ?, keywords = ?, job_type = ?, work_modes = ?,
          profile_description = ?, use_main_profile_description = ?, industries_list = ?, other_expectations = ?,
          scoring_criteria = ?, no_match_criteria = ?,
          disqualifiers = ?, hate_industries = ?, salary_expectation = ?, other_disqualifiers = ?,
          title_filter = ?, score_no_match_max = ?, score_weak_match_max = ?, score_strong_match_min = ?, updated_at = ?
      WHERE id = ?
    `).run(
      body.group_name,
      JSON.stringify(body.locations),
      JSON.stringify(body.keywords),
      body.job_type,
      JSON.stringify(body.work_modes),
      body.profile_description,
      body.use_main_profile_description,
      body.industries_list,
      body.other_expectations,
      body.scoring_criteria,
      body.no_match_criteria,
      body.disqualifiers,
      body.hate_industries,
      body.salary_expectation,
      body.other_disqualifiers,
      body.title_filter,
      body.score_no_match_max,
      body.score_weak_match_max,
      body.score_strong_match_min,
      new Date().toISOString(),
      id,
    );

    const updated = db
      .prepare('SELECT * FROM search_groups WHERE id = ?')
      .get(id) as SearchGroupRow;

    res.json({ success: true, group: updated });
  } catch (err) {
    res.status(400).json({ success: false, error: (err as Error).message });
  }
});

// PATCH /api/groups/:id — toggle is_active only
router.patch('/groups/:id', (req: Request, res: Response) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    res.status(400).json({ success: false, error: 'Invalid group id.' });
    return;
  }

  const db = getDb();
  const b = req.body as Record<string, unknown>;
  const isActive = b.is_active === true || b.is_active === 1;

  const existing = db.prepare('SELECT * FROM search_groups WHERE id = ? AND profile_id = ?').get(id, req.profile.id) as import('../db').SearchGroupRow | undefined;
  if (!existing) {
    res.status(404).json({ success: false, error: 'Group not found.' });
    return;
  }

  db.prepare('UPDATE search_groups SET is_active = ?, updated_at = ? WHERE id = ?').run(
    isActive ? 1 : 0,
    new Date().toISOString(),
    id,
  );

  const updated = db.prepare('SELECT * FROM search_groups WHERE id = ?').get(id) as import('../db').SearchGroupRow;
  res.json({ success: true, group: updated });
});

// DELETE /api/groups/:id — delete a group (blocked if it's the last one for this profile)
router.delete('/groups/:id', (req: Request, res: Response) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    res.status(400).json({ success: false, error: 'Invalid group id.' });
    return;
  }

  const db = getDb();
  const profileId = req.profile.id;

  const count = (
    db.prepare('SELECT COUNT(*) as c FROM search_groups WHERE profile_id = ?').get(profileId) as { c: number }
  ).c;
  if (count <= 1) {
    res.status(409).json({ success: false, error: 'Cannot delete the last role.' });
    return;
  }

  try {
    db.transaction(() => {
      // Orphan any referencing rows (data is preserved, group_id → null)
      db.prepare('UPDATE job_profile_states SET group_id = NULL WHERE group_id = ?').run(id);
      db.prepare('UPDATE run_job_logs SET group_id = NULL WHERE group_id = ?').run(id);
      const changes = db.prepare('DELETE FROM search_groups WHERE id = ? AND profile_id = ?').run(id, profileId).changes;
      if (changes === 0) throw Object.assign(new Error('Group not found.'), { status: 404 });
    });
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    res.status(status).json({ success: false, error: (err as Error).message });
    return;
  }

  res.json({ success: true });
});

// PATCH /api/jobs/:id/verdict — override a job's verdict
router.patch('/jobs/:id/verdict', (req: Request, res: Response) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    res.status(400).json({ success: false, error: 'Invalid job id.' });
    return;
  }

  const b = req.body as Record<string, unknown>;
  const verdict = String(b.verdict || '').trim();
  const allowed = ['STRONG_MATCH', 'WEAK_MATCH', 'NO_MATCH', 'DUPLICATE'];
  if (!allowed.includes(verdict)) {
    res.status(400).json({ success: false, error: `Invalid verdict. Must be one of: ${allowed.join(', ')}` });
    return;
  }

  const db = getDb();
  const changes = db.prepare(`
    UPDATE job_profile_states SET ai_verdict = ?, is_duplicate = ?
    WHERE job_id = ? AND profile_id = ?
  `).run(verdict, verdict === 'DUPLICATE' ? 1 : 0, id, req.profile.id).changes;

  if (changes === 0) {
    res.status(403).json({ success: false, error: 'Forbidden' });
    return;
  }
  // The Matches/All Jobs date list is cached per filter; a verdict change moves a job in or out of Matches.
  invalidateJobsDatesCache(req.profile.id);

  res.json({
    success: true,
    matchesCount: getMatchesCount(req.profile.id),
    shortcutCounts: shortcuts(req.profile.id).map((sc) => ({ id: sc.id, count: sc.count })),
  });
});

// PATCH /api/run-log/:id/verdict — override verdict for a run log entry; inserts into jobs table if not yet stored
router.patch('/run-log/:id/verdict', (req: Request, res: Response) => {
  const logId = parseInt(req.params.id, 10);
  if (isNaN(logId)) { res.status(400).json({ success: false, error: 'Invalid log id.' }); return; }

  const b = req.body as Record<string, unknown>;
  const verdict = String(b.verdict || '').trim();
  const allowed = ['STRONG_MATCH', 'WEAK_MATCH', 'NO_MATCH', 'DUPLICATE'];
  if (!allowed.includes(verdict)) {
    res.status(400).json({ success: false, error: `Invalid verdict. Must be one of: ${allowed.join(', ')}` });
    return;
  }

  const db = getDb();
  const profileId = req.profile.id;

  const log = db.prepare(`
    SELECT rjl.* FROM run_job_logs rjl
    INNER JOIN search_runs sr ON sr.id = rjl.run_id
    WHERE rjl.id = ? AND sr.profile_id = ?
  `).get(logId, profileId) as RunJobLogRow | undefined;

  if (!log) {
    res.status(404).json({ success: false, error: 'Log entry not found.' });
    return;
  }

  db.prepare('UPDATE run_job_logs SET ai_verdict = ? WHERE id = ?').run(verdict, logId);

  const now = new Date().toISOString();
  const logJobSource = log.job_source || 'LinkedIn';
  const existingJob = db.prepare('SELECT id FROM jobs WHERE linkedin_job_id = ? AND job_source = ?')
    .get(log.linkedin_job_id, logJobSource) as { id: number } | undefined;
  let internalJobId: number;
  if (existingJob) {
    db.prepare(`
      UPDATE job_profile_states SET ai_verdict = ?, is_duplicate = ?
      WHERE job_id = ? AND profile_id = ?
    `).run(verdict, verdict === 'DUPLICATE' ? 1 : 0, existingJob.id, profileId);
    internalJobId = existingJob.id;
  } else {
    db.prepare(`
      INSERT OR IGNORE INTO jobs
        (linkedin_job_id, job_source, provider, title, company, location, description, url, fetched_at)
      VALUES (?, ?, 'unknown', ?, ?, ?, '', ?, ?)
    `).run(log.linkedin_job_id, logJobSource, log.title, log.company, log.location, log.url, log.logged_at);
    const { id: jobId } = db.prepare(`SELECT id FROM jobs WHERE linkedin_job_id = ? AND job_source = ?`)
      .get(log.linkedin_job_id, logJobSource) as { id: number };
    // Promoting a run-log row materialises the job: it enters the list at `New`, and its history
    // opens with that step, exactly as a freshly fetched job does (D34).
    const newStatus = newStatusId(profileId);
    const created = db.prepare(`
      INSERT OR IGNORE INTO job_profile_states
        (job_id, profile_id, group_id, fetched_at, ai_score, ai_verdict, original_ai_verdict,
         is_duplicate, rejection_category, seen, status_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `).run(jobId, profileId, log.group_id, now,
           log.ai_score ?? 0, verdict, log.ai_verdict,
           verdict === 'DUPLICATE' ? 1 : 0, log.rejection_category, newStatus);
    if (created.changes > 0) {
      db.prepare(
        "INSERT INTO job_status_events (profile_id, job_id, status_id, changed_at, source) VALUES (?, ?, ?, ?, 'fetch')",
      ).run(profileId, jobId, newStatus, todayIn(profileTimezone(profileId)));
    }
    internalJobId = jobId;
  }

  invalidateJobsDatesCache(profileId);
  res.json({
    success: true,
    internal_job_id: internalJobId,
    matchesCount: getMatchesCount(profileId),
    shortcutCounts: shortcuts(profileId).map((sc) => ({ id: sc.id, count: sc.count })),
  });
});

// ── Job status ──────────────────────────────────────────────────────────────────────────────
//
// Replaces PATCH /api/jobs/:id/applied. One transaction points the job at the status and appends
// the move to the diary (§12.4); the response repaints both the parent Matches total and the
// status shortcut counts without a reload.

/** Everything the card, the chip and the rail need to repaint after a change. */
function statusPayload(profileId: number, jobId: number) {
  const map = statusMap(profileId);
  const history = jobHistory(profileId, jobId).map((h) => ({
    id: h.id, status_id: h.status_id, name: h.name, type: h.type, changed_at: h.changed_at,
  }));
  const row = getDb().prepare('SELECT status_id FROM job_profile_states WHERE job_id = ? AND profile_id = ?')
    .get(jobId, profileId) as { status_id: number | null } | undefined;
  const current = row?.status_id != null ? map.get(row.status_id) ?? null : null;
  return {
    matchesCount: getMatchesCount(profileId),
    // The three sidebar shortcut counts, recomputed on the same request.
    shortcutCounts: shortcuts(profileId).map((sc) => ({ id: sc.id, count: sc.count })),
    status: current ? { id: current.id, name: current.name, type: current.type } : null,
    // Days since the newest step — negative when it is dated ahead — so a chip repainted in place
    // reads `in 9d` rather than assuming the move happened today.
    statusDays: history.length ? daysSince(history[history.length - 1].changed_at, profileTimezone(profileId)) : 0,
    history,
  };
}

// PATCH /api/jobs/:id/status — move a job to a status and record the step.
router.patch('/jobs/:id/status', (req: Request, res: Response) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) { res.status(400).json({ success: false, error: 'Invalid job id.' }); return; }
  const profileId = req.profile.id;
  const statusId = Number((req.body as Record<string, unknown>).status_id);
  if (!Number.isFinite(statusId)) { res.status(400).json({ success: false, error: 'Invalid status.' }); return; }
  // D35: a Rejected-type status ends the line, and this endpoint only ever APPENDS. The rail's
  // `＋` is already disabled in that state; the list card's chip has no rail to disable, so the
  // rule is enforced here — otherwise changing a rejected job's status from the list silently
  // pushed a step past the rejection. The way out is the step editor in the detail pane, which is
  // what the message points at.
  const cur = getDb().prepare(`
    SELECT s.name, s.type FROM job_profile_states jps JOIN statuses s ON s.id = jps.status_id
    WHERE jps.job_id = ? AND jps.profile_id = ?
  `).get(id, profileId) as { name: string; type: string } | undefined;
  if (cur && cur.type === 'rejected') {
    res.status(409).json({
      success: false,
      error: `"${cur.name}" is the end of this job's history. Open the job and change or delete that step to carry on.`,
    });
    return;
  }

  const db = getDb();
  const today = todayIn(profileTimezone(profileId));
  const target = db.prepare('SELECT type FROM statuses WHERE id = ? AND profile_id = ?')
    .get(statusId, profileId) as { type: string } | undefined;

  // Only In Progress and Rejected moves ask for a date — the picker offers a calendar for those
  // and nothing else. Every other status is written today, whatever arrives.
  let when = today;
  const rawDate = (req.body as Record<string, unknown>).changed_at;
  if ((target?.type === 'progress' || target?.type === 'rejected') && rawDate !== undefined) {
    when = String(rawDate).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(when)) { res.status(400).json({ success: false, error: 'Invalid date.' }); return; }
    // An interview can be booked ahead; a rejection cannot arrive before it happens.
    if (target.type === 'rejected' && when > today) {
      res.status(400).json({ success: false, error: 'A rejection cannot be dated after today.' });
      return;
    }
    const arrival = db.prepare(`
      SELECT e.changed_at FROM job_status_events e JOIN statuses s ON s.id = e.status_id
      WHERE e.job_id = ? AND e.profile_id = ? AND s.type = 'new'
      ORDER BY e.changed_at ASC, e.id ASC LIMIT 1
    `).get(id, profileId) as { changed_at: string } | undefined;
    if (arrival && when < arrival.changed_at) {
      res.status(400).json({ success: false, error: `This job arrived on ${arrival.changed_at}. A step cannot be dated before that.` });
      return;
    }
  }

  // A step dated after the rejection's day (a booked interview, or a later step when the
  // rejection is back-dated) would sit after it, and a rejection has to be the last step (D35) —
  // so it waits until that step is moved or gone.
  if (target?.type === 'rejected') {
    const ahead = db.prepare(`
      SELECT s.name, e.changed_at FROM job_status_events e JOIN statuses s ON s.id = e.status_id
      WHERE e.job_id = ? AND e.profile_id = ? AND e.changed_at > ?
      ORDER BY e.changed_at DESC, e.id DESC LIMIT 1
    `).get(id, profileId, when) as { name: string; changed_at: string } | undefined;
    if (ahead) {
      res.status(409).json({
        success: false,
        error: `"${ahead.name}" is dated ${ahead.changed_at}, after ${when === today ? 'today' : when}. Open the job and delete that step or change its date first.`,
      });
      return;
    }
  }

  const ok = setJobStatus(profileId, id, statusId, when);
  if (!ok) { res.status(403).json({ success: false, error: 'Forbidden' }); return; }
  // The Matches/All Jobs date list is cached per filter; a status move changes what a Status filter holds.
  invalidateJobsDatesCache(profileId);
  res.json({ success: true, ...statusPayload(profileId, id) });
});

// ── History editing (the step editor, detail pane only) ─────────────────────────────────────
//
// A step can be re-dated, re-statused or deleted — that is the misclick fix (§5, Trap 2). The one
// rule is that the newest step IS the current status, so any edit that reorders the log recomputes
// it, in the same transaction (DP12).

/** The job this event belongs to, if the caller owns both. */
function ownedEvent(profileId: number, eventId: number): { job_id: number; status_id: number } | null {
  const row = getDb().prepare(
    'SELECT job_id, status_id FROM job_status_events WHERE id = ? AND profile_id = ?',
  ).get(eventId, profileId) as { job_id: number; status_id: number } | undefined;
  return row ?? null;
}

// PATCH /api/history/:id — change a step's status and/or its date.
router.patch('/history/:id', (req: Request, res: Response) => {
  const eventId = parseInt(req.params.id, 10);
  if (isNaN(eventId)) { res.status(400).json({ success: false, error: 'Invalid step id.' }); return; }
  const profileId = req.profile.id;
  const db = getDb();
  const ev = ownedEvent(profileId, eventId);
  if (!ev) { res.status(404).json({ success: false, error: 'Step not found.' }); return; }

  const b = req.body as Record<string, unknown>;
  const nextStatusId = b.status_id === undefined ? ev.status_id : Number(b.status_id);
  const nextDate = b.changed_at === undefined ? null : String(b.changed_at).slice(0, 10);

  const target = db.prepare('SELECT * FROM statuses WHERE id = ? AND profile_id = ?')
    .get(nextStatusId, profileId) as StatusRow | undefined;
  if (!target) { res.status(400).json({ success: false, error: 'Unknown status.' }); return; }
  // `New` is written once, by the fetch. It is never something you pick (D34).
  if (target.type === 'new' && target.is_builtin === 1 && nextStatusId !== ev.status_id) {
    res.status(400).json({ success: false, error: 'New is set when the job arrives and cannot be chosen.' });
    return;
  }
  if (nextDate !== null) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) { res.status(400).json({ success: false, error: 'Invalid date.' }); return; }
    // A date ahead of today is allowed: the newest step is still the current status, so a booked
    // interview shows straight away. Stats count it only from its day (everReachedSql).
  }

  // ── Two invariants the log has to keep, checked against the *prospective* state ──────────
  const steps = db.prepare(`
    SELECT e.id, e.changed_at, s.type FROM job_status_events e JOIN statuses s ON s.id = e.status_id
    WHERE e.profile_id = ? AND e.job_id = ? ORDER BY e.changed_at ASC, e.id ASC
  `).all(profileId, ev.job_id) as Array<{ id: number; changed_at: string; type: string }>;
  const after = steps
    .map((st) => st.id === eventId
      ? { ...st, changed_at: nextDate ?? st.changed_at, type: target.type as string }
      : st)
    .sort((a, b) => (a.changed_at < b.changed_at ? -1 : a.changed_at > b.changed_at ? 1 : a.id - b.id));

  // 1. Nothing happened before the job arrived. The first step is the fetch, and without this
  //    floor a step dragged behind it makes `New` the newest again — the job silently reverts to
  //    New and the card grows its exit buttons back, which reads as data loss rather than an edit.
  const arrival = steps.find((st) => st.type === 'new');
  if (arrival && nextDate !== null && eventId !== arrival.id && nextDate < arrival.changed_at) {
    res.status(400).json({
      success: false,
      error: `This job arrived on ${arrival.changed_at}. A step cannot be dated before that.`,
    });
    return;
  }

  // 2. A Rejected-type status ends the line (D35). It is only "the end" while it is the newest
  //    step, so re-dating one behind another step, or retyping a middle step to Rejected, would
  //    quietly reopen a closed line.
  //
  //    Judged as a DELTA, not an absolute: a log that is already broken — one written before this
  //    rule existed — must still be repairable, and an absolute check refuses every edit on it,
  //    including the edit that would fix it. So this only blocks an edit that breaks a log which
  //    was previously sound.
  const misplaced = (list: Array<{ type: string }>) =>
    list.some((st, i) => st.type === 'rejected' && i < list.length - 1);
  if (misplaced(after) && !misplaced(steps)) {
    res.status(400).json({
      success: false,
      error: 'A rejection has to be the last step. Move or delete the steps after it first.',
    });
    return;
  }

  db.transaction(() => {
    db.prepare('UPDATE job_status_events SET status_id = ?, changed_at = COALESCE(?, changed_at) WHERE id = ? AND profile_id = ?')
      .run(nextStatusId, nextDate, eventId, profileId);
    recomputeCurrent(profileId, ev.job_id);
  });
  invalidateJobsDatesCache(profileId);
  res.json({ success: true, ...statusPayload(profileId, ev.job_id) });
});

// DELETE /api/history/:id — drop a step; the one below it becomes current, or New if none remain.
router.delete('/history/:id', (req: Request, res: Response) => {
  const eventId = parseInt(req.params.id, 10);
  if (isNaN(eventId)) { res.status(400).json({ success: false, error: 'Invalid step id.' }); return; }
  const profileId = req.profile.id;
  const db = getDb();
  const ev = ownedEvent(profileId, eventId);
  if (!ev) { res.status(404).json({ success: false, error: 'Step not found.' }); return; }

  // Deleting the step and recomputing the status are one transaction: kill the request midway and
  // the database holds either both or neither, never a history missing the step the job still
  // shows (DP12).
  db.transaction(() => {
    db.prepare('DELETE FROM job_status_events WHERE id = ? AND profile_id = ?').run(eventId, profileId);
    recomputeCurrent(profileId, ev.job_id);
  });
  invalidateJobsDatesCache(profileId);
  res.json({ success: true, ...statusPayload(profileId, ev.job_id) });
});

// ── The statuses admin (Settings → Roles) ───────────────────────────────────────────────────

const isStatusType = (v: unknown): v is StatusType => STATUS_TYPES.includes(v as StatusType);
// New / Not applying / Applied are single built-in rows — a second status of one of those types
// would make "is this an application?" ambiguous, so they are not offered (D1, §4.1).
const isAssignableType = (v: unknown): v is StatusType => ASSIGNABLE_TYPES.includes(v as StatusType);

router.get('/statuses', (req: Request, res: Response) => {
  const list = listStatuses(req.profile.id).map((st) => ({
    ...st,
    typeLabel: TYPE_META[st.type].label,
    dot: TYPE_META[st.type].dot,
    inUse: (getDb().prepare('SELECT COUNT(*) as c FROM job_profile_states WHERE profile_id = ? AND status_id = ?')
      .get(req.profile.id, st.id) as { c: number }).c,
    // Any trace at all — current or historical. A status with history cannot become a rejection.
    everUsed: (getDb().prepare(`
      SELECT (SELECT COUNT(*) FROM job_profile_states WHERE profile_id = ? AND status_id = ?)
           + (SELECT COUNT(*) FROM job_status_events   WHERE profile_id = ? AND status_id = ?) AS c
    `).get(req.profile.id, st.id, req.profile.id, st.id) as { c: number }).c,
  }));
  res.json({ success: true, statuses: list, max: MAX_STATUSES, maxName: MAX_STATUS_NAME, assignableTypes: ASSIGNABLE_TYPES });
});

router.post('/statuses', (req: Request, res: Response) => {
  const profileId = req.profile.id;
  const db = getDb();
  const b = req.body as Record<string, unknown>;
  const name = String(b.name ?? '').trim();
  const type = b.type;
  if (!name) { res.status(400).json({ success: false, error: 'A status needs a name.' }); return; }
  if (name.length > MAX_STATUS_NAME) {
    res.status(400).json({ success: false, error: `Keep the name to ${MAX_STATUS_NAME} characters or fewer.` });
    return;
  }
  if (!isAssignableType(type)) {
    res.status(400).json({ success: false, error: 'Pick a type: In Progress, Offer or Rejected.' });
    return;
  }
  // The cap counts live rows only — archived ones cost nothing (§12.1).
  const live = (db.prepare('SELECT COUNT(*) as c FROM statuses WHERE profile_id = ? AND archived_at IS NULL')
    .get(profileId) as { c: number }).c;
  if (live >= MAX_STATUSES) {
    res.status(409).json({ success: false, error: `Maximum of ${MAX_STATUSES} statuses reached.` });
    return;
  }
  const next = (db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 as n FROM statuses WHERE profile_id = ?')
    .get(profileId) as { n: number }).n;
  const result = db.prepare('INSERT INTO statuses (profile_id, name, type, sort_order, is_builtin) VALUES (?, ?, ?, ?, 0)')
    .run(profileId, name, type, next);
  res.status(201).json({ success: true, status: db.prepare('SELECT * FROM statuses WHERE id = ?').get(result.lastInsertRowid) });
});

router.patch('/statuses/:id', (req: Request, res: Response) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) { res.status(400).json({ success: false, error: 'Invalid status id.' }); return; }
  const profileId = req.profile.id;
  const db = getDb();
  const row = db.prepare('SELECT * FROM statuses WHERE id = ? AND profile_id = ?').get(id, profileId) as StatusRow | undefined;
  if (!row) { res.status(404).json({ success: false, error: 'Status not found.' }); return; }

  const b = req.body as Record<string, unknown>;
  const name = b.name === undefined ? row.name : String(b.name).trim();
  const type = b.type === undefined ? row.type : b.type;
  if (!name) { res.status(400).json({ success: false, error: 'A status needs a name.' }); return; }
  if (name.length > MAX_STATUS_NAME) {
    res.status(400).json({ success: false, error: `Keep the name to ${MAX_STATUS_NAME} characters or fewer.` });
    return;
  }
  if (!isStatusType(type)) { res.status(400).json({ success: false, error: 'Unknown status type.' }); return; }
  // The three built-ins carry the migration's meaning of 0/1/2 — retyping one would silently
  // rewrite what every old row means (AD3).
  if (row.is_builtin === 1 && type !== row.type) {
    res.status(400).json({ success: false, error: 'Built-in statuses keep their type.' });
    return;
  }
  if (!row.is_builtin && type !== row.type && !isAssignableType(type)) {
    res.status(400).json({ success: false, error: 'Pick a type: In Progress, Offer or Rejected.' });
    return;
  }
  // Becoming a rejection is the one retype that can break history it never touched: a Rejected
  // status ends the line (D35), so the moment "Recruiter" becomes a rejection, every job that
  // passed THROUGH Recruiter on its way somewhere else has a rejection sitting mid-history. There
  // is no safe way to rewrite those logs, so the change is refused while anything uses the status.
  if (type === 'rejected' && row.type !== 'rejected') {
    const used = (db.prepare(`
      SELECT (SELECT COUNT(*) FROM job_profile_states WHERE profile_id = ? AND status_id = ?)
           + (SELECT COUNT(*) FROM job_status_events   WHERE profile_id = ? AND status_id = ?) AS c
    `).get(profileId, id, profileId, id) as { c: number }).c;
    if (used > 0) {
      res.status(409).json({
        success: false,
        error: `"${row.name}" is already used by ${used} job${used === 1 ? '' : 's'}. A rejection has to be the last step, so this type cannot be applied to a status with history. Create a new status instead.`,
      });
      return;
    }
  }
  db.prepare('UPDATE statuses SET name = ?, type = ? WHERE id = ? AND profile_id = ?').run(name, type, id, profileId);
  res.json({ success: true, status: db.prepare('SELECT * FROM statuses WHERE id = ?').get(id) });
});

// DELETE /api/statuses/:id — refused while any job sits in it; otherwise archived, never erased,
// so the history of jobs that passed through it keeps rendering (§7, D6).
router.delete('/statuses/:id', (req: Request, res: Response) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) { res.status(400).json({ success: false, error: 'Invalid status id.' }); return; }
  const profileId = req.profile.id;
  const db = getDb();
  const row = db.prepare('SELECT * FROM statuses WHERE id = ? AND profile_id = ?').get(id, profileId) as StatusRow | undefined;
  if (!row) { res.status(404).json({ success: false, error: 'Status not found.' }); return; }
  if (row.is_builtin === 1) { res.status(400).json({ success: false, error: 'This status cannot be deleted.' }); return; }
  const held = (db.prepare('SELECT COUNT(*) as c FROM job_profile_states WHERE profile_id = ? AND status_id = ?')
    .get(profileId, id) as { c: number }).c;
  if (held > 0) {
    res.status(409).json({ success: false, error: `${held} job${held === 1 ? '' : 's'} still ${held === 1 ? 'sits' : 'sit'} in "${row.name}". Move them first.` });
    return;
  }
  db.prepare("UPDATE statuses SET archived_at = datetime('now') WHERE id = ? AND profile_id = ?").run(id, profileId);
  res.json({ success: true });
});

// GET /api/company?name=... — everything the company details modal renders.
// Basics are shared across profiles; context is always scoped to the caller's profile.
router.get('/company', (req: Request, res: Response) => {
  const raw = String(req.query.name || '').trim();
  const key = companyKey(raw);
  if (!key) { res.status(400).json({ success: false, error: 'Company name required.' }); return; }
  const basics = getCompanyProfile(key);
  res.json({
    success: true,
    key,
    basics,
    context: getCompanyUserContext(req.profile.id, key),
    links: buildCompanyLinks(req.profile.id, basics?.display_name || raw),
  });
});

// POST /api/company/retry-enrichment — clears a failed enrichment so the next run retries it.
// Deliberately does not call the LLM from a web request.
router.post('/company/retry-enrichment', (req: Request, res: Response) => {
  const b = req.body as Record<string, unknown>;
  const key = companyKey(String(b.company || ''));
  if (!key) { res.status(400).json({ success: false, error: 'Company name required.' }); return; }
  getDb().prepare(
    `UPDATE companies SET enrich_status = NULL, enrich_attempted_at = NULL WHERE company = ?`,
  ).run(key);
  res.json({ success: true, enrich_status: null });
});

// POST /api/company/agency — admin sets the Agency state for everyone and locks it, so
// enrichment never overwrites it (manual-agency-state.md). value: true | false | null.
router.post('/company/agency', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) { res.status(403).json({ success: false, error: 'Admin only.' }); return; }
  const b = req.body as Record<string, unknown>;
  const raw = String(b.company || '').trim();
  const key = companyKey(raw);
  const v = b.value;
  if (!key || !(v === true || v === false || v === null)) {
    res.status(400).json({ success: false, error: 'Company and value (true, false or null) required.' });
    return;
  }
  const val = v === null ? null : (v ? 1 : 0);
  getDb().prepare(`
    INSERT INTO companies (company, display_name, is_agency, agency_locked, fetched_at)
    VALUES (?, ?, ?, 1, ?)
    ON CONFLICT(company) DO UPDATE SET is_agency = excluded.is_agency, agency_locked = 1
  `).run(key, raw, val, new Date().toISOString());
  res.json({ success: true, is_agency: val, agency_locked: 1 });
});

// GET /api/company-notes?company=... — fetch note for a company
router.get('/company-notes', (req: Request, res: Response) => {
  const company = companyKey(String(req.query.company || ''));
  if (!company) { res.json({ note: '' }); return; }
  const db = getDb();
  const row = db.prepare('SELECT note FROM company_notes WHERE profile_id = ? AND company = ?').get(req.profile.id, company) as { note: string } | undefined;
  res.json({ note: row?.note || '' });
});

// PATCH /api/company-notes — upsert note for a company
router.patch('/company-notes', (req: Request, res: Response) => {
  const b = req.body as Record<string, unknown>;
  const company = companyKey(String(b.company || ''));
  const note = String(b.note ?? '').trim().slice(0, 5000);
  if (!company) { res.status(400).json({ success: false, error: 'Company name required.' }); return; }
  const db = getDb();
  db.prepare(`
    INSERT INTO company_notes (profile_id, company, note, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(profile_id, company) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at
  `).run(req.profile.id, company, note, new Date().toISOString());
  res.json({ success: true });
});

// PATCH /api/jobs/:id/notes — save user notes
router.patch('/jobs/:id/notes', (req: Request, res: Response) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) { res.status(400).json({ success: false, error: 'Invalid job id.' }); return; }
  const b = req.body as Record<string, unknown>;
  const notes = String(b.notes ?? '').trim().slice(0, 5000);
  const db = getDb();
  const changes = db.prepare(`
    UPDATE job_profile_states SET user_notes = ? WHERE job_id = ? AND profile_id = ?
  `).run(notes || null, id, req.profile.id).changes;
  if (changes === 0) { res.status(403).json({ success: false, error: 'Forbidden' }); return; }
  res.json({ success: true });
});


// ══ Manually added jobs (PRD §7.26) ═══════════════════════════════════════════════════════
//
// Four endpoints. The save cannot be one atomic step: a SQLite transaction is synchronous, the
// company lookup is a 2–10s network call, and the "Did you mean X?" fork needs the **user** to
// answer before we know what to save. So the company is resolved first (`/company/check`, writes
// nothing) and `/jobs/manual` takes an already-resolved name and does everything in one
// synchronous transaction with no awaits inside it.

/** This is a tracking tool; nobody legitimately adds twenty a day (§8.3). */
const MANUAL_JOBS_PER_DAY = 20;
/** Stop waiting for the model and save under what was typed. The save is never blocked by the AI. */
const COMPANY_CHECK_TIMEOUT_MS = 8_000;
/** How long a checked payload is held for the save that follows it. */
const PENDING_COMPANY_TTL_MS = 15 * 60_000;

/**
 * The checked-but-not-yet-saved company payloads, held **server-side** and keyed by
 * `profile + companyKey`. Deliberately never passed back through the browser: `companies` is a
 * shared table, so a crafted save request could otherwise write its own description onto a row
 * every other user reads. A cache miss creates the company unenriched — never trust the client.
 */
const pendingCompanies = new Map<string, { display: string; profile: EnrichmentOutput; at: number }>();

function pendingKey(profileId: number, key: string): string { return profileId + '|' + key; }

function takePendingCompany(profileId: number, key: string): { display: string; profile: EnrichmentOutput } | null {
  const hit = pendingCompanies.get(pendingKey(profileId, key));
  if (!hit) return null;
  if (Date.now() - hit.at > PENDING_COMPANY_TTL_MS) { pendingCompanies.delete(pendingKey(profileId, key)); return null; }
  return hit;
}

function putPendingCompany(profileId: number, key: string, display: string, profile: EnrichmentOutput): void {
  // Opportunistic sweep — this map only ever holds a handful of entries, one per form in flight.
  for (const [k, v] of pendingCompanies) if (Date.now() - v.at > PENDING_COMPANY_TTL_MS) pendingCompanies.delete(k);
  pendingCompanies.set(pendingKey(profileId, key), { display, profile, at: Date.now() });
}

/**
 * A company name a user may type. Letters, digits and the punctuation real names use — which
 * excludes `:` and `@`, so a URL or an email address cannot become a company. Rejected, never
 * truncated: a silently shortened name is a different company (§8.4).
 */
const COMPANY_NAME_RE = /^[\p{L}\p{N} &.,\-'()/+]+$/u;

/** Manual adds made today, in the profile's own timezone. Counted from `created_at` — the real
 *  clock — never `fetched_at`, which holds whatever date the user typed into the form (§8.3). */
function manualAddsToday(profileId: number): number {
  const startOfDay = todayIn(profileTimezone(profileId)) + 'T00:00:00.000Z';
  return (getDb().prepare(
    'SELECT COUNT(*) as c FROM jobs WHERE created_by_profile_id = ? AND created_at >= ?',
  ).get(profileId, startOfDay) as { c: number }).c;
}

/** The name we show for a company we already hold, so the field confirms what the user landed on. */
function knownCompanyDisplay(key: string): string | null {
  const row = getDb().prepare('SELECT display_name FROM companies WHERE company = ?').get(key) as
    { display_name: string | null } | undefined;
  return row ? (row.display_name || key) : null;
}

/** Is this name one we already trust — a company row, or an ATS board's company name? */
function nameIsKnown(name: string): { known: true; display: string } | { known: false } {
  const key = companyKey(name);
  const company = knownCompanyDisplay(key);
  if (company) return { known: true, display: company };
  const board = getDb().prepare(
    'SELECT company_name FROM ats_boards WHERE LOWER(TRIM(company_name)) = ? LIMIT 1',
  ).get(key) as { company_name: string } | undefined;
  return board ? { known: true, display: board.company_name } : { known: false };
}

/**
 * GET /api/company-suggest?q= — the ~7k names we already trust (`companies` + `ats_boards`), as a
 * nudge while typing. Free, no AI, and not a gate: a name that matches nothing is still allowed.
 * It also quietly narrows the `Citi` / `Citigroup` split that keeps a manual job out of its own
 * company's dedup candidate set (§6).
 */
router.get('/company-suggest', (req: Request, res: Response) => {
  const q = companyKey(String(req.query.q || ''));
  if (q.length < 2) { res.json({ names: [] }); return; }
  const like = q.replace(/[%_]/g, '') + '%';
  const rows = getDb().prepare(`
    SELECT name FROM (
      SELECT COALESCE(display_name, company) AS name FROM companies WHERE company LIKE ?
      UNION
      SELECT company_name AS name FROM ats_boards WHERE company_name IS NOT NULL AND LOWER(TRIM(company_name)) LIKE ?
    )
    ORDER BY LENGTH(name) ASC, name COLLATE NOCASE ASC
    LIMIT 8
  `).all(like, like) as Array<{ name: string }>;
  res.json({ names: rows.map((r) => r.name).filter(Boolean) });
});

/**
 * POST /api/company/check — resolve one company name. **Writes nothing.**
 *
 * A name we already know costs nothing and says so; a name we don't gets one isolated hard-model
 * call that fills the company card and checks the spelling at the same time (§5, §14). Fired on
 * submit, once — not on blur, not while typing: both spend calls on names the user has not
 * finished.
 */
router.post('/company/check', async (req: Request, res: Response) => {
  const db = getDb();
  const profileId = req.profile.id;
  const typed = String((req.body as Record<string, unknown>).name ?? '').trim();

  if (!typed || typed.length > 120 || !COMPANY_NAME_RE.test(typed)) {
    res.status(400).json({ error: 'Enter the company name as it is written — letters, digits and ordinary punctuation.' });
    return;
  }
  if (manualAddsToday(profileId) >= MANUAL_JOBS_PER_DAY) {
    res.status(429).json({ error: `You can add ${MANUAL_JOBS_PER_DAY} jobs a day. Try again tomorrow.` });
    return;
  }

  // 1 — a key we already hold. Attach, write nothing, no AI call. The common path, and it is free.
  const known = nameIsKnown(typed);
  if (known.known) { res.json({ status: 'known', name: known.display }); return; }

  // 2 — an unknown name. Keys through the same chokepoint as the pipeline, so the $0.50
  // `MIN_RUN_CREDITS` floor and the own-keys rule apply here too. A refusal is not an error: the
  // company is simply created unenriched and the job still saves.
  let openAiKey: string;
  try {
    ({ openAiKey } = resolveSpendKeys(db, profileId));
  } catch (err) {
    res.json({ status: 'unchecked', reason: err instanceof PaymentError ? 'no_credits' : 'failed', name: typed });
    return;
  }
  if (!openAiKey) { res.json({ status: 'unchecked', reason: 'failed', name: typed }); return; }

  const settings = db.prepare('SELECT * FROM settings WHERE profile_id = ?').get(profileId) as SettingsRow | undefined;
  const model = settings?.ai_model_hard ?? '';
  const limits = resolveLimits(db, profileId);

  let checked: Awaited<ReturnType<typeof checkAndProfileCompany>>;
  try {
    // The timeout races the call rather than aborting it: an in-flight request still releases its
    // gate slot when it settles, and a save must never wait on the model (§3).
    checked = await Promise.race([
      checkAndProfileCompany(typed, model, openAiKey, limits.openAiConcurrencyFor(model)),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), COMPANY_CHECK_TIMEOUT_MS)),
    ]);
  } catch (err) {
    const reason = (err as Error).message === 'timeout' ? 'timeout' : 'failed';
    if (reason === 'failed') console.warn('[manual] company check failed:', (err as Error).message);
    res.json({ status: 'unchecked', reason, name: typed });
    return;
  }

  recordManualAiCost(db, profileId, model, checked.usage);

  // 3 — a correction came back. **Always ask.** An earlier draft attached the job silently whenever
  // the corrected name was one we already held, on the reasoning that a correction pointing at a
  // real company is probably right. It isn't reliably: the model expanded "Johnson & John" into
  // "Johnson & Johnson" — against its own instruction not to expand a name — and the job was filed
  // under a company the user never typed, with nothing on screen to say so. The case where the
  // correction lands on a big, well-known company is exactly the case where a wrong one does the
  // most damage, so it is the last place to skip the question. The cost is one extra click on a
  // path that only ever runs for a name we do not already hold.
  if (checked.nameCorrection) {
    const already = nameIsKnown(checked.nameCorrection);
    // The profile fields describe the CORRECTED company, so they are held under its key — and only
    // when that company is new, because an existing row is never rewritten (§8.2). Declining the
    // suggestion creates the typed company unenriched, which is the honest outcome.
    if (!already.known) {
      putPendingCompany(profileId, companyKey(checked.nameCorrection), checked.nameCorrection, checked.profile);
    }
    res.json({ status: 'suggestion', typed, suggested: already.known ? already.display : checked.nameCorrection });
    return;
  }

  putPendingCompany(profileId, companyKey(typed), typed, checked.profile);
  res.json({ status: 'checked', name: typed });
});

/**
 * Bill the manual company check. **No `search_runs` row**, unlike the CV comparison: this call
 * belongs to no run, and a synthetic row would corrupt the run counts, the runs-per-day chart and
 * the Start page's last-run logic. The known cost is that the spend leaves `credits_balance` and
 * appears in no cost report — recorded and deferred (§11), not overlooked. Amounts are tiny: at
 * most twenty small calls a day per profile.
 */
function recordManualAiCost(
  db: ReturnType<typeof getDb>,
  profileId: number,
  model: string,
  usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number },
): void {
  try {
    const cost = calcOpenAiCost(model, usage.inputTokens, usage.cachedInputTokens, usage.outputTokens) ?? 0;
    if (cost <= 0) return;
    const s = db.prepare('SELECT use_jh_credits, credits_balance FROM settings WHERE profile_id = ?').get(profileId) as
      { use_jh_credits: number; credits_balance: number } | undefined;
    if ((s?.use_jh_credits ?? 1) === 0) return;   // own keys — nothing to deduct
    const balance = s?.credits_balance ?? 0;
    db.prepare('UPDATE settings SET credits_balance = ?, credits_overspent_usd = credits_overspent_usd + ? WHERE profile_id = ?')
      .run(Math.max(0, balance - cost), Math.max(0, cost - balance), profileId);
  } catch (err) {
    console.warn('[manual] Failed to record company check cost:', (err as Error).message);
  }
}

/**
 * POST /api/jobs/manual — create the job. One synchronous transaction, no awaits inside it.
 *
 * `company` arrives already resolved: the answer to any suggestion is applied before we are called.
 * Everything is validated and **rejected, never truncated** — a silently shortened title is a
 * different job (§8.4).
 */
router.post('/jobs/manual', (req: Request, res: Response) => {
  const db = getDb();
  const profileId = req.profile.id;
  const b = req.body as Record<string, unknown>;

  const fail = (error: string) => res.status(400).json({ error });

  const origin = String(b.origin ?? '');
  if (origin !== 'incoming' && origin !== 'applied') return fail('Choose how this job came to you.');

  const title = String(b.title ?? '').trim();
  if (!title) return fail('The job title is required.');
  if (title.length > 200) return fail('Keep the job title to 200 characters or fewer.');

  const company = String(b.company ?? '').trim();
  if (!company) return fail('The company name is required.');
  if (company.length > 120) return fail('Keep the company name to 120 characters or fewer.');
  if (!COMPANY_NAME_RE.test(company)) return fail('Enter the company name as it is written — letters, digits and ordinary punctuation.');

  // The country has to be one of ours, or the job lands under a filter value nothing else uses.
  const country = lookupCountry(String(b.country ?? '').trim().toLowerCase());
  if (!country) return fail('Pick a country from the list.');

  // Required, because a NULL `group_id` drops the job out of per-role Stats entirely. The one
  // exception is a profile with no roles at all, which has nothing to pick.
  const roles = db.prepare('SELECT id FROM search_groups WHERE profile_id = ?').all(profileId) as Array<{ id: number }>;
  let groupId: number | null = null;
  if (roles.length > 0) {
    groupId = Number(b.role_id);
    if (!Number.isFinite(groupId) || !roles.some((r) => r.id === groupId)) return fail('Pick which role this job is for.');
  }

  const date = String(b.date ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date + 'T00:00:00Z'))) return fail('Pick a date.');
  const today = todayIn(profileTimezone(profileId));
  if (date > today) return fail('That date is in the future.');
  const twoYearsAgo = new Date(Date.parse(today + 'T00:00:00Z') - 730 * 86400000).toISOString().slice(0, 10);
  if (date < twoYearsAgo) return fail('That date is more than two years ago.');

  const url = String(b.url ?? '').trim();
  if (url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('scheme');
    } catch { return fail('That link does not look like a web address.'); }
  }

  const description = String(b.description ?? '').trim();
  if (description.length > 20_000) return fail('That description is too long — keep it under 20,000 characters.');
  const note = String(b.note ?? '').trim();
  if (note.length > 20_000) return fail('That note is too long — keep it under 20,000 characters.');

  if (manualAddsToday(profileId) >= MANUAL_JOBS_PER_DAY) {
    res.status(429).json({ error: `You can add ${MANUAL_JOBS_PER_DAY} jobs a day. Try again tomorrow.` });
    return;
  }

  const key = companyKey(company);
  const pending = takePendingCompany(profileId, key);
  const companyExists = !!db.prepare('SELECT 1 FROM companies WHERE company = ?').get(key);
  const nowIso = new Date().toISOString();
  const postingId = 'manual-' + randomUUID();

  // `New` opens the history of a job the user applied to themselves; `Incoming` opens one that came
  // to them. Both steps carry the FORM date, and both are written directly with `source = 'manual'`
  // — `setJobStatus` is for later moves and would stamp today (§16).
  const newId = newStatusId(profileId);
  const appliedId = idsOfTypes(profileId, ['applied'])[0] ?? null;
  const incomingId = incomingStatusId(profileId) ?? newId;
  const steps: number[] = origin === 'incoming'
    ? [incomingId]
    : (appliedId ? [newId, appliedId] : [newId]);
  const finalStatus = steps[steps.length - 1];
  const finalType = (db.prepare('SELECT type FROM statuses WHERE id = ?').get(finalStatus) as { type: StatusType }).type;

  let jobId = 0;
  try {
    db.transaction(() => {
      // 1 — the company. An existing row is NEVER touched: a user can therefore not change what
      // anyone else sees about a real company (§8.2). Only a brand-new name creates a row, and it
      // carries `created_by_profile_id` so one query can wipe a bad actor's whole footprint.
      if (!companyExists) {
        db.prepare(`
          INSERT INTO companies (company, display_name, fetched_at, short_description, employee_count,
                                 employee_range, is_agency, source_note, enrich_status, enrich_attempted_at,
                                 enriched_at, created_by_profile_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          key, pending ? pending.display : company, nowIso,
          pending?.profile.short_description || null,
          pending?.profile.employee_count ?? null,
          pending?.profile.employee_range || null,
          pending?.profile.is_agency == null ? null : (pending.profile.is_agency ? 1 : 0),
          pending?.profile.source_note || null,
          pending ? 'complete' : null,
          pending ? nowIso : null,
          pending ? nowIso : null,
          profileId,
        );
      }

      // 2 — the job. `fetched_at` is the FORM date, not now: `job_status_events` may never be dated
      // before the job arrived (PRD §7.24), and stamping "now" while dating the history in the past
      // would break the job from birth. `created_at` is the real clock, and it is what the daily cap
      // counts. `description` is '' because the column is NOT NULL — the real text lives in
      // `job_descriptions`.
      jobId = Number(db.prepare(`
        INSERT INTO jobs (linkedin_job_id, job_source, provider, title, company, location, country,
                          description, url, posted_date, fetched_at, created_by_profile_id, created_at)
        VALUES (?, 'Manual', 'manual', ?, ?, NULL, ?, '', ?, NULL, ?, ?, ?)
      `).run(postingId, title, company, country, url || null, date, profileId, nowIso).lastInsertRowid);

      // 3 — the posting row. **This is what makes the merge work**: `filterDuplicatesByUrl` reads
      // `job_postings`, so a later scrape of the same link collides with this row before any
      // scoring and costs nothing (§6). The unique index is on (job_source, posting_job_id), and a
      // `manual-<uuid>` key can never collide with anything a provider produces.
      db.prepare(
        'INSERT INTO job_postings (job_id, job_source, posting_job_id, url, apply_url, location, created_at) VALUES (?, ?, ?, ?, NULL, NULL, ?)',
      ).run(jobId, 'Manual', postingId, url || null, nowIso);

      // 4 — the country filter reads `job_countries` (lowercase); the location cell reads
      // `job_locations` (the display label).
      groupOrDrop(jobId, { labels: [country], countries: [country.toLowerCase()] });

      if (description) {
        db.prepare('INSERT INTO job_descriptions (job_id, description_text, updated_at) VALUES (?, ?, ?)')
          .run(jobId, description, nowIso);
      }

      // 5 — the state row. `STRONG_MATCH` is written deliberately: the whole app gates on it, and a
      // manually added job was scored by a human. `ai_score` is 0 — the column is NOT NULL, and the
      // card suppresses the *number* rather than the chip while it stays 0 (§3).
      db.prepare(`
        INSERT INTO job_profile_states (job_id, profile_id, group_id, fetched_at, ai_score, ai_verdict,
                                        original_ai_verdict, is_duplicate, seen, applied, status_id, user_notes)
        VALUES (?, ?, ?, ?, 0, 'STRONG_MATCH', NULL, 0, 0, ?, ?, ?)
      `).run(jobId, profileId, groupId, date, legacyApplied(finalType), finalStatus, note || null);

      const insertEvent = db.prepare(
        "INSERT INTO job_status_events (profile_id, job_id, status_id, changed_at, source) VALUES (?, ?, ?, ?, 'manual')",
      );
      // Same-day steps keep insertion order (`ORDER BY changed_at, id` — D52), so `Applied` ends up
      // current even though both steps carry the same date.
      for (const statusId of steps) insertEvent.run(profileId, jobId, statusId, date);
    });
  } catch (err) {
    console.error('[manual] Failed to add job:', (err as Error).message);
    res.status(500).json({ error: 'Could not save this job. Try again.' });
    return;
  }

  invalidateJobsDatesCache(profileId);

  // The free favicon fetch — Google's favicon service, no LLM. With no ATS board row it guesses
  // `<name>.com`, so expect roughly half to come back logo-less. Fire and forget; never blocks.
  if (!companyExists) {
    fetchCompanyLogos(db, [{ company, ats: 'manual' }]).catch(() => {});
  }

  res.json({ success: true, job_id: jobId });
});

/**
 * DELETE /api/jobs/:id — the app's only job-delete control. Manual jobs, by their creator, and only
 * while the pipeline has not adopted them.
 *
 * **A merged job cannot be deleted, and that is a fact rather than a policy.** The cascade would
 * remove the `job_postings` row that tells dedup "we already have this one", so the next run would
 * re-fetch that posting as brand new, re-score it (paid), and the job would be back by morning. The
 * control stays visible and answers — a control that silently disappears teaches nothing (§7).
 */
router.delete('/jobs/:id', (req: Request, res: Response) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) { res.status(400).json({ error: 'Invalid job id.' }); return; }
  const db = getDb();
  const profileId = req.profile.id;

  const job = db.prepare(`
    SELECT j.id, j.company, j.job_source, j.created_by_profile_id, j.merged_from
    FROM jobs j JOIN job_profile_states jps ON jps.job_id = j.id AND jps.profile_id = ?
    WHERE j.id = ?
  `).get(profileId, id) as
    { id: number; company: string; job_source: string; created_by_profile_id: number | null; merged_from: string | null } | undefined;

  if (!job || job.job_source !== 'Manual' || job.created_by_profile_id !== profileId) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  if (job.merged_from) { res.status(409).json({ error: 'merged' }); return; }

  const key = companyKey(job.company);
  db.transaction(() => {
    // `job_profile_states.duplicate_of_job_id REFERENCES jobs(id)` has **no ON DELETE clause** and
    // foreign keys are on, so a job of the user's own that was marked duplicate-of this one would
    // make the delete throw. NULL those references first — globally, not just this profile's.
    db.prepare('UPDATE job_profile_states SET duplicate_of_job_id = NULL WHERE duplicate_of_job_id = ?').run(id);
    // Everything else FKs `jobs(id)` with ON DELETE CASCADE — state, events, countries, locations,
    // postings, description all go with this one statement.
    db.prepare('DELETE FROM jobs WHERE id = ?').run(id);
    // Keep the base self-cleaning: drop a company this user created that now has no jobs at all.
    // "No jobs" means globally, across every profile — the narrower reading would delete a company
    // another user's jobs still point at.
    const orphan = !db.prepare('SELECT 1 FROM jobs WHERE LOWER(TRIM(company)) = ? LIMIT 1').get(key);
    if (orphan) {
      db.prepare('DELETE FROM companies WHERE company = ? AND created_by_profile_id = ?').run(key, profileId);
    }
  });

  invalidateJobsDatesCache(profileId);
  res.json({ success: true });
});

// GET /api/check-openai-balance — remaining credit on the profile's OWN OpenAI key.
// Own-keys mode only: on credits the relevant figure is the JH credits balance, and answering with
// the operator's OpenAI account standing would expose it to every signed-in user.
router.get('/check-openai-balance', async (req: Request, res: Response) => {
  const db = getDb();
  const settings = db.prepare('SELECT * FROM settings WHERE profile_id = ?').get(req.profile.id) as SettingsRow | undefined;
  if ((settings?.use_jh_credits ?? 1) !== 0) {
    res.json({ success: false, error: 'Not applicable on credits — see your credits balance.' });
    return;
  }
  const apiKey = settings?.user_openai_api_key?.trim();
  if (!apiKey) {
    res.json({ success: false, error: 'No OpenAI API key configured in Settings.' });
    return;
  }
  try {
    const result = await checkOpenAiBalance(apiKey);
    res.json({ success: true, ...result });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.json({ success: false, error: msg });
  }
});

// ---- Company Blacklist CRUD ----

// GET /api/blacklist
router.get('/blacklist', (req: Request, res: Response) => {
  const db = getDb();
  const entries = db
    .prepare('SELECT * FROM blacklisted_companies WHERE profile_id = ? ORDER BY company_name ASC')
    .all(req.profile.id) as BlacklistedCompanyRow[];
  res.json({ success: true, entries });
});

// POST /api/blacklist
router.post('/blacklist', (req: Request, res: Response) => {
  try {
    const b = req.body as Record<string, unknown>;
    const companyName = String(b.company_name || '').trim();
    const notes = String(b.notes || '').trim();
    const profileId = req.profile.id;

    if (!companyName) {
      res.status(400).json({ success: false, error: 'Company name is required.' });
      return;
    }

    const db = getDb();
    const result = db
      .prepare('INSERT INTO blacklisted_companies (profile_id, company_name, notes, created_at) VALUES (?, ?, ?, ?)')
      .run(profileId, companyName, notes, new Date().toISOString());

    const created = db
      .prepare('SELECT * FROM blacklisted_companies WHERE id = ?')
      .get(result.lastInsertRowid) as BlacklistedCompanyRow;

    res.status(201).json({ success: true, entry: created });
  } catch (err) {
    const msg = (err as Error).message;
    const isDupe = msg.includes('UNIQUE');
    res.status(400).json({ success: false, error: isDupe ? 'That company is already blacklisted.' : msg });
  }
});

// PUT /api/blacklist/:id
router.put('/blacklist/:id', (req: Request, res: Response) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) { res.status(400).json({ success: false, error: 'Invalid id.' }); return; }

  try {
    const b = req.body as Record<string, unknown>;
    const companyName = String(b.company_name || '').trim();
    const notes = String(b.notes || '').trim();

    if (!companyName) {
      res.status(400).json({ success: false, error: 'Company name is required.' });
      return;
    }

    const db = getDb();
    const changes = db
      .prepare('UPDATE blacklisted_companies SET company_name = ?, notes = ? WHERE id = ? AND profile_id = ?')
      .run(companyName, notes, id, req.profile.id).changes;

    if (changes === 0) { res.status(404).json({ success: false, error: 'Entry not found.' }); return; }

    const updated = db
      .prepare('SELECT * FROM blacklisted_companies WHERE id = ?')
      .get(id) as BlacklistedCompanyRow;

    res.json({ success: true, entry: updated });
  } catch (err) {
    const msg = (err as Error).message;
    const isDupe = msg.includes('UNIQUE');
    res.status(400).json({ success: false, error: isDupe ? 'That company is already blacklisted.' : msg });
  }
});

// DELETE /api/blacklist/:id
router.delete('/blacklist/:id', (req: Request, res: Response) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) { res.status(400).json({ success: false, error: 'Invalid id.' }); return; }

  const db = getDb();
  const changes = db.prepare('DELETE FROM blacklisted_companies WHERE id = ? AND profile_id = ?').run(id, req.profile.id).changes;

  if (changes === 0) { res.status(404).json({ success: false, error: 'Entry not found.' }); return; }

  res.json({ success: true });
});


// POST /api/jobs/:id/cv-compare — compare job to a saved CV using OpenAI
router.post('/jobs/:id/cv-compare', async (req: Request, res: Response) => {
  const db = getDb();
  const profileId = req.profile.id;
  const jobId = parseInt(req.params.id, 10);
  if (isNaN(jobId)) { res.status(400).json({ error: 'Invalid job id.' }); return; }

  const body = req.body as Record<string, unknown>;
  const cvId = parseInt(String(body.cv_id || '0'), 10);
  if (!cvId || isNaN(cvId)) { res.status(400).json({ error: 'cv_id is required.' }); return; }

  const jobRow = db.prepare(`
    SELECT j.*, jps.*, COALESCE(jd.description_text, j.description) AS description_text
    FROM jobs j JOIN job_profile_states jps ON jps.job_id = j.id
    LEFT JOIN job_descriptions jd ON jd.job_id = j.id
    WHERE j.id = ? AND jps.profile_id = ?
  `).get(jobId, profileId) as (JobWithState & { description_text?: string }) | undefined;
  const job = jobRow ? { ...jobRow, description: jobRow.description_text ?? jobRow.description } : undefined;
  if (!job) { res.status(404).json({ error: 'Job not found.' }); return; }

  const cv = db.prepare('SELECT * FROM cvs WHERE id = ? AND profile_id = ?').get(cvId, profileId) as CvRow | undefined;
  if (!cv) { res.status(404).json({ error: 'CV not found.' }); return; }

  const settings = db.prepare('SELECT * FROM settings WHERE profile_id = ?').get(profileId) as SettingsRow;

  // Metered like a pipeline run. This call used to fall back to the instance's env key with no
  // balance check and no deduction, which made it a free proxy onto the operator's OpenAI account.
  let openaiKey: string;
  try {
    ({ openAiKey: openaiKey } = resolveSpendKeys(db, profileId));
  } catch (err) {
    res.status(err instanceof PaymentError ? 402 : 400).json({ error: (err as Error).message });
    return;
  }
  if (!openaiKey) { res.status(400).json({ error: 'OpenAI API key not configured.' }); return; }

  const prompt = settings?.cv_comparison_prompt?.trim() || DEFAULT_CV_COMPARISON_PROMPT;
  const model = settings?.ai_model_hard ?? '';
  const jobText = `JOB TITLE: ${job.title}\nCOMPANY: ${job.company}\nLOCATION: ${job.location || 'N/A'}\nWORK MODE: ${job.work_mode || 'N/A'}\n\nDESCRIPTION:\n${(job.description || '').substring(0, 12000)}`;

  try {
    const client = new OpenAI({ apiKey: openaiKey });
    let responseText: string;
    let usage: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } } | undefined;

    if (cv.mime_type === 'application/pdf') {
      // PDF: send as base64 file input
      const response = await client.responses.create({
        model,
        input: [
          {
            role: 'user',
            content: [
              {
                type: 'input_file' as const,
                filename: cv.filename,
                file_data: `data:application/pdf;base64,${cv.content_b64}`,
              },
              {
                type: 'input_text' as const,
                text: `\nHere is the job description:\n\n${jobText}\n\n${prompt}`,
              },
            ],
          },
        ],
      });
      responseText = response.output_text;
      usage = response.usage;
    } else {
      // Text-based CV
      const cvText = Buffer.from(cv.content_b64, 'base64').toString('utf-8');
      const response = await client.responses.create({
        model,
        input: [
          {
            role: 'user',
            content: `MY CV:\n\n${cvText}\n\nJOB POSTING:\n\n${jobText}\n\n${prompt}`,
          },
        ],
      });
      responseText = response.output_text;
      usage = response.usage;
    }

    if (!responseText) throw new Error('Empty response from OpenAI');

    db.prepare('UPDATE job_profile_states SET cv_assessment = ? WHERE job_id = ? AND profile_id = ?').run(responseText, jobId, profileId);
    recordCvCompareCost(db, profileId, model, usage);
    res.json({ ok: true, assessment: responseText });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

/**
 * Bill a CV comparison into the same AI cost line the pipeline uses: a `search_runs` row with
 * `trigger = 'cv'`. The Stats cost chart aggregates that table without filtering on trigger, so the
 * spend appears in the existing AI series for free; the three surfaces that list *runs* exclude the
 * trigger explicitly so these rows never masquerade as pipeline runs.
 *
 * Deduction mirrors the runner: clamp the balance at zero and bank any shortfall separately.
 * Best-effort — a failure here must not lose the assessment the user already paid for.
 */
function recordCvCompareCost(
  db: ReturnType<typeof getDb>,
  profileId: number,
  model: string,
  usage: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } } | undefined,
): void {
  try {
    const cost = calcOpenAiCost(
      model,
      usage?.input_tokens ?? 0,
      usage?.input_tokens_details?.cached_tokens ?? 0,
      usage?.output_tokens ?? 0,
    ) ?? 0;
    if (cost <= 0) return;

    db.prepare(`
      INSERT INTO search_runs (profile_id, ran_at, jobs_fetched, jobs_scored, jobs_strong_match,
        jobs_weak_match, jobs_no_match, jobs_duplicate, status, error_log, duration_ms, trigger,
        session_id, cost_openai_usd, cost_apify_usd)
      VALUES (?, ?, 0, 0, 0, 0, 0, 0, 'success', NULL, NULL, 'cv', ?, ?, 0)
    `).run(profileId, new Date().toISOString(), randomUUID(), cost);

    const s = db.prepare('SELECT use_jh_credits, credits_balance FROM settings WHERE profile_id = ?').get(profileId) as
      { use_jh_credits: number; credits_balance: number } | undefined;
    if ((s?.use_jh_credits ?? 1) === 0) return;   // own keys — nothing to deduct

    const balance = s?.credits_balance ?? 0;
    db.prepare('UPDATE settings SET credits_balance = ?, credits_overspent_usd = credits_overspent_usd + ? WHERE profile_id = ?')
      .run(Math.max(0, balance - cost), Math.max(0, cost - balance), profileId);
  } catch (err) {
    console.warn('[api] Failed to record CV comparison cost:', (err as Error).message);
  }
}

// ── ATS Board Discovery & Validation (admin-only) ──

router.get('/ats/status', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const db = getDb();
  const boards = db.prepare(`
    SELECT ats,
           COUNT(*) AS total,
           SUM(is_active) AS active,
           MAX(discovered_at) AS last_discovered,
           MAX(validated_at) AS last_validated
    FROM ats_boards
    GROUP BY ats
  `).all() as Array<{ ats: string; total: number; active: number; last_discovered: string; last_validated: string }>;
  const settings = db.prepare(`
    SELECT ats_discovery_enabled, ats_lever_disc_enabled, ats_validation_enabled,
           ats_pool_gh_enabled, ats_pool_ashby_enabled, ats_pool_gh_last_fetch, ats_pool_ashby_last_fetch,
           ats_pool_lever_enabled, ats_pool_lever_last_fetch,
           telegram_ingest_enabled, timezone,
           ats_disc_last_run_at, ats_disc_last_result, ats_disc_last_error
    FROM settings WHERE profile_id = ?
  `).get(req.profile.id) as {
    ats_discovery_enabled: number; ats_lever_disc_enabled: number; ats_validation_enabled: number;
    ats_pool_gh_enabled: number; ats_pool_ashby_enabled: number;
    ats_pool_gh_last_fetch: string | null; ats_pool_ashby_last_fetch: string | null;
    ats_pool_lever_enabled: number; ats_pool_lever_last_fetch: string | null;
    telegram_ingest_enabled: number; timezone: string;
    ats_disc_last_run_at: string | null; ats_disc_last_result: string | null; ats_disc_last_error: string | null;
  } | undefined;
  const ghCount       = (db.prepare(`SELECT COUNT(*) AS c FROM jobs WHERE job_source = 'Greenhouse'`).get() as { c: number }).c;
  const ashbyCount    = (db.prepare(`SELECT COUNT(*) AS c FROM jobs WHERE job_source = 'Ashby'`).get() as { c: number }).c;
  const leverCount    = (db.prepare(`SELECT COUNT(*) AS c FROM jobs WHERE job_source = 'Lever'`).get() as { c: number }).c;
  const telegramCount = (db.prepare(`SELECT COUNT(*) AS c FROM jobs WHERE job_source = 'Telegram'`).get() as { c: number }).c;
  const telegramChannelCount = (db.prepare(`SELECT COUNT(*) AS c FROM telegram_channels WHERE is_active = 1`).get() as { c: number }).c;
  const telegramPostCount = (db.prepare(`SELECT COUNT(*) AS c FROM telegram_posts`).get() as { c: number }).c;
  const telegramLastRun = db.prepare(`
    SELECT started_at, channels, posts, inserted, edited, jobs_created, duration_ms
    FROM telegram_ingest_runs ORDER BY id DESC LIMIT 1
  `).get() ?? null;
  // Location chunk counts — all element-level. Known/Unknown read the location_country
  // cache directly (each row is one distinct chunk we've saved: resolved vs failed);
  // Need-resolving is the resolver's own work-set (chunks seen in jobs, not yet cached),
  // so the badge matches what "Resolve now" will do and drains to 0 after a run.
  const resolvedLocationCount = (db.prepare(
    `SELECT COUNT(*) AS c FROM location_country WHERE country != ''`,
  ).get() as { c: number }).c;
  const unknownLocationCount = (db.prepare(
    `SELECT COUNT(*) AS c FROM location_country WHERE country = ''`,
  ).get() as { c: number }).c;
  const newUnresolvedLocationCount = unresolvedPoolElements(db).length;
  res.json({
    boards,
    settings,
    poolCounts: {
      greenhouse: ghCount,
      ashby: ashbyCount,
      lever: leverCount,
      resolvedLocations: resolvedLocationCount,
      unknownLocations: unknownLocationCount,
      newUnresolvedLocations: newUnresolvedLocationCount,
    },
    telegramCounts: {
      jobs: telegramCount,
      channels: telegramChannelCount,
      posts: telegramPostCount,
      lastRun: telegramLastRun,
    },
  });
});

router.post('/ats/discover', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const runId = tryStartRun({ kind: 'discover', label: 'Discovery (GH & Ashby)', unit: 'boards', cancellable: true });
  if (!runId) return res.status(409).json({ error: 'Discovery is already running.' });
  res.json({ runId });
  runDiscovery(getDb(), runId)
    .then((r) => console.log('[ats-discovery] Manual run complete:', r))
    .catch((e) => console.error('[ats-discovery] Manual run error:', e))
    .finally(() => endRun(runId));
});

router.post('/ats/discover-lever', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const runId = tryStartRun({ kind: 'discover-lever', label: 'Discovery (Lever)', unit: 'boards', cancellable: true });
  if (!runId) return res.status(409).json({ error: 'Lever discovery is already running.' });
  res.json({ runId });
  runLeverDiscovery(getDb(), runId)
    .then((r) => console.log('[lever-discovery] Manual run complete:', r))
    .catch((e) => console.error('[lever-discovery] Manual run error:', e))
    .finally(() => endRun(runId));
});

router.post('/ats/validate', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const runId = tryStartRun({ kind: 'validate', label: 'Validation', unit: 'boards', cancellable: true });
  if (!runId) return res.status(409).json({ error: 'Validation is already running.' });
  res.json({ runId });
  runValidation(getDb(), runId)
    .then((r) => console.log('[ats-validation] Manual run complete:', r))
    .catch((e) => console.error('[ats-validation] Manual run error:', e))
    .finally(() => endRun(runId));
});

router.get('/ats/stream/:runId', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) { res.status(403).end(); return; }
  const run = activeRuns.get(req.params.runId);
  if (!run) { res.status(404).end(); return; }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const send = (data: string) => res.write(data);
  for (const msg of run.log) send(`data: ${JSON.stringify({ msg })}\n\n`);   // replay buffered log
  if (run.progress) send(`data: ${JSON.stringify(run.progress)}\n\n`);        // replay last progress
  // If the run already finished (e.g. a fast, all-cached resolve completes before the
  // client's stream even connects), replay the terminal event too — not just its text —
  // so a late subscriber finalizes immediately instead of hanging until an idle timeout.
  if (run.done) { send(`data: ${JSON.stringify({ done: true, cancelled: run.cancelled })}\n\n`); res.end(); return; }
  run.listeners.add(send);
  req.on('close', () => run.listeners.delete(send));
});

router.delete('/ats/run/:runId', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  return cancelRun(req.params.runId)
    ? res.json({ success: true })
    : res.status(404).json({ error: 'Run not found.' });
});

router.get('/ats/active', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) { res.status(403).json({ error: 'Admin only.' }); return; }
  res.json(listActiveRuns());
});

router.post('/ats/pool/fetch-greenhouse', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  if (!tryAcquirePoolLock('Greenhouse')) {
    return res.status(409).json({ error: `A ${getActivePoolFetch()} pool fetch is already running.` });
  }
  const runId = createRun({ kind: 'pool-gh', label: 'Greenhouse pool fetch', unit: 'boards', cancellable: true });
  res.json({ runId });
  fetchGreenhousePool(getDb(), runId)
    .then((r) => console.log('[gh-pool] Manual fetch complete:', r))
    .catch((e) => console.error('[gh-pool] Manual fetch error:', e))
    .finally(() => { releasePoolLock(); endRun(runId); });
});

router.post('/ats/pool/fetch-ashby', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  if (!tryAcquirePoolLock('Ashby')) {
    return res.status(409).json({ error: `A ${getActivePoolFetch()} pool fetch is already running.` });
  }
  const runId = createRun({ kind: 'pool-ashby', label: 'Ashby pool fetch', unit: 'boards', cancellable: true });
  res.json({ runId });
  fetchAshbyPool(getDb(), runId)
    .then((r) => console.log('[ashby-pool] Manual fetch complete:', r))
    .catch((e) => console.error('[ashby-pool] Manual fetch error:', e))
    .finally(() => { releasePoolLock(); endRun(runId); });
});

router.post('/ats/pool/fetch-lever', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  if (!tryAcquirePoolLock('Lever')) {
    return res.status(409).json({ error: `A ${getActivePoolFetch()} pool fetch is already running.` });
  }
  const runId = createRun({ kind: 'pool-lever', label: 'Lever pool fetch', unit: 'boards', cancellable: true });
  res.json({ runId });
  fetchLeverPool(getDb(), runId)
    .then((r) => console.log('[lever-pool] Manual fetch complete:', r))
    .catch((e) => console.error('[lever-pool] Manual fetch error:', e))
    .finally(() => { releasePoolLock(); endRun(runId); });
});

router.post('/ats/pool/resolve-countries', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const runId = tryStartRun({ kind: 'resolve-countries', label: 'Resolving job countries', unit: 'locations', cancellable: true });
  if (!runId) return res.status(409).json({ error: 'Country resolution is already running.' });
  res.json({ runId });
  resolvePoolCountries(getDb(), runId)
    .then((r) => console.log('[pool] Resolve countries complete:', r))
    .catch((e) => console.error('[pool] Resolve countries error:', e))
    .finally(() => endRun(runId));
});

router.post('/ats/pool/recheck-unknown-countries', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const runId = tryStartRun({ kind: 'recheck-unknowns', label: 'Re-checking unknown countries', unit: 'locations', cancellable: true });
  if (!runId) return res.status(409).json({ error: 'Re-check is already running.' });
  res.json({ runId });
  resolvePoolCountries(getDb(), runId, { recheckUnknowns: true })
    .then((r) => console.log('[pool] Re-check unknown countries complete:', r))
    .catch((e) => console.error('[pool] Re-check unknown countries error:', e))
    .finally(() => endRun(runId));
});

router.post('/ats/pool/settings', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const b = req.body as Record<string, unknown>;
  const ghEnabled    = !!b.gh_enabled;
  const ashbyEnabled = !!b.ashby_enabled;
  const leverEnabled = !!b.lever_enabled;

  const db = getDb();
  const row = db.prepare('SELECT timezone FROM settings WHERE profile_id = ?').get(req.profile.id) as { timezone: string } | undefined;
  const tz = row?.timezone || 'UTC';

  db.prepare(`
    UPDATE settings SET ats_pool_gh_enabled = ?, ats_pool_ashby_enabled = ?, ats_pool_lever_enabled = ? WHERE profile_id = ?
  `).run(ghEnabled ? 1 : 0, ashbyEnabled ? 1 : 0, leverEnabled ? 1 : 0, req.profile.id);

  if (ghEnabled) startGhPoolCron('0 5 * * *', tz);
  else stopGhPoolCron();

  if (ashbyEnabled) startAshbyPoolCron('15 5 * * *', tz);
  else stopAshbyPoolCron();

  if (leverEnabled) startLeverPoolCron('45 5 * * *', tz);
  else stopLeverPoolCron();

  res.json({ success: true, timezone: tz });
});

router.post('/ats/settings', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const b = req.body as Record<string, unknown>;
  const discoveryEnabled     = !!b.discovery_enabled;
  const leverDiscEnabled     = !!b.lever_disc_enabled;
  const validationEnabled    = !!b.validation_enabled;

  const db = getDb();
  const row = db.prepare('SELECT timezone FROM settings WHERE profile_id = ?').get(req.profile.id) as { timezone: string } | undefined;
  const tz = row?.timezone || 'UTC';

  db.prepare(`
    UPDATE settings
    SET ats_discovery_enabled  = ?, ats_discovery_cron  = ?,
        ats_lever_disc_enabled = ?, ats_lever_disc_cron = ?,
        ats_validation_enabled = ?, ats_validation_cron = ?
    WHERE profile_id = ?
  `).run(
    discoveryEnabled  ? 1 : 0, ATS_DISCOVERY_CRON,
    leverDiscEnabled  ? 1 : 0, ATS_LEVER_CRON,
    validationEnabled ? 1 : 0, ATS_VALIDATION_CRON,
    req.profile.id,
  );

  if (discoveryEnabled) startAtsDiscoveryCron(ATS_DISCOVERY_CRON, tz);
  else stopAtsDiscoveryCron();

  if (leverDiscEnabled) startLeverDiscoveryCron(ATS_LEVER_CRON, tz);
  else stopLeverDiscoveryCron();

  if (validationEnabled) startAtsValidationCron(ATS_VALIDATION_CRON, tz);
  else stopAtsValidationCron();

  res.json({ success: true, timezone: tz });
});

// ── Telegram admin routes ────────────────────────────────────────────────────

router.post('/telegram/settings', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const b = req.body as Record<string, unknown>;
  const enabled = !!b.enabled;
  const newPrompt = typeof b.extract_prompt === 'string' ? b.extract_prompt.trim() : null;

  const db = getDb();
  const row = db.prepare('SELECT timezone, telegram_extract_prompt FROM settings WHERE profile_id = ?').get(req.profile.id) as { timezone: string; telegram_extract_prompt: string } | undefined;
  const tz = row?.timezone || 'UTC';

  if (newPrompt !== null && newPrompt.length > 0) {
    db.prepare(`UPDATE settings SET telegram_ingest_enabled = ?, telegram_extract_prompt = ? WHERE profile_id = ?`).run(enabled ? 1 : 0, newPrompt, req.profile.id);
  } else {
    db.prepare(`UPDATE settings SET telegram_ingest_enabled = ? WHERE profile_id = ?`).run(enabled ? 1 : 0, req.profile.id);
  }

  if (enabled) startTelegramIngestCron('30 5 * * *', tz);
  else stopTelegramIngestCron();

  res.json({ success: true, timezone: tz });
});

router.post('/telegram/fetch-now', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  if (!tryAcquirePoolLock('Telegram')) {
    return res.status(409).json({ error: `A ${getActivePoolFetch()} pool fetch is already running.` });
  }
  const runId = createRun({ kind: 'telegram', label: 'Telegram fetch', cancellable: false });
  res.json({ success: true, runId });
  emitToRun(runId, { msg: 'Telegram fetch started…' });
  runTelegramIngest(getDb())
    .then((r) => { console.log('[telegram] Manual fetch complete:', r); emitToRun(runId, { msg: `Done: ${JSON.stringify(r)}`, done: true }); })
    .catch((e) => { console.error('[telegram] Manual fetch error:', e); emitToRun(runId, { msg: `Failed: ${e.message}`, done: true }); })
    .finally(() => { releasePoolLock(); endRun(runId); });
});

router.get('/telegram/channels', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const db = getDb();
  const channels = db.prepare(`SELECT channel_username, added_at, is_active FROM telegram_channels ORDER BY added_at DESC`).all();
  res.json({ channels });
});

router.post('/telegram/channels', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const username = (req.body as Record<string, unknown>).channel_username;
  if (typeof username !== 'string' || !/^[A-Za-z0-9_]{3,64}$/.test(username.trim())) {
    return res.status(400).json({ error: 'Invalid channel username.' });
  }
  const clean = username.trim().toLowerCase();
  const db = getDb();
  db.prepare(`INSERT INTO telegram_channels (channel_username) VALUES (?) ON CONFLICT(channel_username) DO UPDATE SET is_active = 1`).run(clean);
  res.json({ success: true, channel_username: clean });
});

router.delete('/telegram/channels/:username', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const db = getDb();
  db.prepare(`UPDATE telegram_channels SET is_active = 0 WHERE channel_username = ?`).run(req.params.username);
  res.json({ success: true });
});

router.get('/telegram/settings', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const db = getDb();
  const row = db.prepare(`SELECT telegram_ingest_enabled, telegram_extract_prompt FROM settings WHERE profile_id = ?`).get(req.profile.id) as { telegram_ingest_enabled: number; telegram_extract_prompt: string } | undefined;
  res.json({ enabled: !!(row?.telegram_ingest_enabled), extract_prompt: row?.telegram_extract_prompt || '', fixed_schema: FIXED_SCHEMA_PROMPT });
});

// ── Region definitions (admin-only) ─────────────────────────────────────────

/**
 * Re-derives job_countries for an explicit set of job ids (diff-scoped re-derive).
 * Each job's labels are re-expanded via labelsToCountrySet, which resolves region
 * aliases to their canonical's members and country names/synonyms to countries.
 * Batched and pool-locked. Returns how many jobs were re-derived.
 */
async function reDeriveJobs(ids: number[]): Promise<number> {
  if (ids.length === 0) return 0;
  const db = getDb();
  const BATCH = 100;
  let changed = 0;
  for (let i = 0; i < ids.length; i += BATCH) {
    const batchIds = ids.slice(i, i + BATCH);
    await acquirePoolLock('region-re-derive');
    try {
      db.transaction(() => {
        for (const jobId of batchIds) {
          const labels = db.prepare<{ label: string }>(`SELECT label FROM job_locations WHERE job_id = ?`)
            .all(jobId).map((r) => r.label);
          db.prepare(`DELETE FROM job_countries WHERE job_id = ?`).run(jobId);
          for (const c of labelsToCountrySet(labels)) {
            db.prepare(`INSERT OR IGNORE INTO job_countries (job_id, country) VALUES (?, ?)`).run(jobId, c);
          }
          changed++;
        }
      });
    } finally {
      releasePoolLock();
    }
  }
  return changed;
}

/** Distinct job ids whose job_locations.label (lowercased) matches any changed key. */
function jobIdsForLabels(keys: string[]): number[] {
  if (keys.length === 0) return [];
  const db = getDb();
  const placeholders = keys.map(() => '?').join(',');
  return db.prepare<{ job_id: number }>(
    `SELECT DISTINCT job_id FROM job_locations WHERE LOWER(label) IN (${placeholders})`,
  ).all(...keys).map((r) => r.job_id);
}

/** All label keys (lowercased) a region's jobs may be tagged with: canonical name + its aliases. */
function regionLabelKeys(name: string): string[] {
  const db = getDb();
  const aliases = db.prepare<{ alias: string }>(
    `SELECT alias FROM region_aliases WHERE region_name = ? COLLATE NOCASE`,
  ).all(name).map((r) => r.alias.toLowerCase());
  return [...new Set([name.toLowerCase(), ...aliases])];
}

/** Re-derive every job tagged with a region (by canonical name or any alias). */
async function reDeriveRegion(regionName: string): Promise<number> {
  return reDeriveJobs(jobIdsForLabels(regionLabelKeys(regionName)));
}

router.get('/regions', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const db = getDb();
  // Canonical region set = region_definitions.name ∪ region_aliases.region_name, so
  // member-less regions (e.g. EMEA before populating) still list.
  const names = db.prepare<{ name: string }>(`
    SELECT name FROM (
      SELECT name AS name FROM region_definitions
      UNION
      SELECT region_name AS name FROM region_aliases
    ) GROUP BY LOWER(name) ORDER BY name ASC
  `).all();
  const regions = names.map(({ name }) => {
    const members = db.prepare<{ country: string; is_active: number }>(
      `SELECT country, is_active FROM region_definitions WHERE name = ? COLLATE NOCASE ORDER BY country ASC`,
    ).all(name);
    const aliases = db.prepare<{ alias: string }>(
      `SELECT alias FROM region_aliases WHERE region_name = ? COLLATE NOCASE ORDER BY alias ASC`,
    ).all(name).map((r) => r.alias);
    // Count jobs tagged with the canonical name OR any alias — same key set the
    // re-derive uses, so the displayed count matches what an edit re-derives.
    const labelKeys = [...new Set([name.toLowerCase(), ...aliases.map((a) => a.toLowerCase())])];
    const ph = labelKeys.map(() => '?').join(',');
    const affectedCount = (db.prepare<{ c: number }>(
      `SELECT COUNT(DISTINCT job_id) as c FROM job_locations WHERE LOWER(label) IN (${ph})`,
    ).get(...labelKeys) as { c: number }).c;
    return { name, members, aliases, affectedCount, is_active: members.some((m) => m.is_active) };
  });
  res.json({ regions });
});

/** Existing region's stored (canonical-cased) name matching `input` case-insensitively, or undefined. */
function existingRegionName(input: string): string | undefined {
  const db = getDb();
  const row = db.prepare<{ name: string }>(`
    SELECT name FROM (
      SELECT name FROM region_definitions
      UNION
      SELECT region_name AS name FROM region_aliases
    ) WHERE LOWER(name) = LOWER(?) LIMIT 1
  `).get(input) as { name: string } | undefined;
  return row?.name;
}

router.post('/regions/:name/members', async (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const db = getDb();
  const body = req.body as Record<string, unknown>;
  const country = String(body.country || '').toLowerCase().trim();
  if (!country) return res.status(400).json({ error: 'country required' });
  // Reuse an existing region's stored casing so "emea" can't create a second "EMEA".
  const existing = existingRegionName(req.params.name);
  if (!existing) {
    // Creating a NEW region — guard the shared label namespace.
    if (isSourceCountry(req.params.name)) {
      return res.status(400).json({ error: `'${req.params.name}' is a country name; a region can't share a country's name.` });
    }
    const owner = canonicalRegion(req.params.name);
    if (owner) {
      return res.status(409).json({ error: `'${req.params.name}' is already an alias of region '${owner}'.` });
    }
  } else if (body.create === true) {
    // The Create-region form sets create=true; reject if the region already exists.
    return res.status(409).json({ error: `Region '${existing}' already exists — add countries from its card above.` });
  }
  const name = existing ?? req.params.name;
  const now = new Date().toISOString();
  db.prepare(`INSERT OR IGNORE INTO region_definitions (name, country, is_active, updated_at) VALUES (?, ?, 1, ?)`).run(name, country, now);
  loadLocationData(); // refresh in-memory caches before re-derive
  const changed = await reDeriveRegion(name);
  res.json({ success: true, changed });
});

router.delete('/regions/:name/members/:country', async (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const db = getDb();
  const { name, country } = req.params;
  db.prepare(`DELETE FROM region_definitions WHERE name = ? COLLATE NOCASE AND country = ?`).run(name, country.toLowerCase());
  loadLocationData();
  const changed = await reDeriveRegion(name);
  res.json({ success: true, changed });
});

router.post('/regions/:name/toggle', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const db = getDb();
  const name = req.params.name;
  const now = new Date().toISOString();
  const row = db.prepare<{ is_active: number }>(`SELECT MAX(is_active) as is_active FROM region_definitions WHERE name = ? COLLATE NOCASE`).get(name);
  const newActive = (row?.is_active ?? 1) === 1 ? 0 : 1;
  db.prepare(`UPDATE region_definitions SET is_active = ?, updated_at = ? WHERE name = ? COLLATE NOCASE`).run(newActive, now, name);
  res.json({ success: true, is_active: newActive });
});

router.get('/regions/:name/affected-count', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const db = getDb();
  const name = req.params.name;
  const count = (db.prepare<{ c: number }>(
    `SELECT COUNT(DISTINCT job_id) as c FROM job_locations WHERE LOWER(label) = LOWER(?)`,
  ).get(name) as { c: number }).c;
  res.json({ count });
});

router.delete('/regions/:name', async (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const db = getDb();
  const name = req.params.name;
  const keys = regionLabelKeys(name); // snapshot keys (incl. aliases) before delete
  db.prepare(`DELETE FROM region_definitions WHERE name = ? COLLATE NOCASE`).run(name);
  db.prepare(`DELETE FROM region_aliases WHERE region_name = ? COLLATE NOCASE`).run(name);
  loadLocationData();
  const changed = await reDeriveJobs(jobIdsForLabels(keys));
  res.json({ success: true, changed });
});

// Region aliases (admin-only): an alias lets another spelling resolve to the same
// region. Adding one also folds historical job_locations rows that used the alias
// spelling onto the canonical name, then re-derives them.
router.post('/regions/:name/aliases', async (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const db = getDb();
  const name = req.params.name;
  const alias = String((req.body as Record<string, unknown>).alias || '').toLowerCase().trim();
  if (!alias) return res.status(400).json({ error: 'alias required' });
  if (alias === name.toLowerCase()) return res.status(400).json({ error: 'alias equals the region name' });
  // Collision guards (one label namespace): an alias must not already be a country
  // name or belong to another region — otherwise it would silently shadow/steal it.
  if (lookupCountry(alias)) {
    return res.status(400).json({ error: `'${alias}' is a country name; aliases must be region labels.` });
  }
  const owner = canonicalRegion(alias);
  if (owner && owner.toLowerCase() !== name.toLowerCase()) {
    return res.status(409).json({ error: `'${alias}' is already the region '${owner}'. Delete that region first to reuse the name.` });
  }
  const now = new Date().toISOString();
  // Jobs currently tagged with the alias spelling, captured before relabeling.
  const ids = jobIdsForLabels([alias]);
  db.transaction(() => {
    db.prepare(`INSERT OR REPLACE INTO region_aliases (alias, region_name, updated_at) VALUES (?, ?, ?)`).run(alias, name, now);
    // Fold alias-spelled labels onto the canonical name (OR IGNORE + delete collapses
    // a job that already carries both the canonical and the alias label).
    db.prepare(`UPDATE OR IGNORE job_locations SET label = ? WHERE LOWER(label) = ?`).run(name, alias);
    db.prepare(`DELETE FROM job_locations WHERE LOWER(label) = ?`).run(alias);
  });
  loadLocationData();
  const changed = await reDeriveJobs(ids);
  res.json({ success: true, changed });
});

router.delete('/regions/:name/aliases/:alias', async (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const db = getDb();
  const { name } = req.params;
  const alias = String(req.params.alias || '').toLowerCase().trim();
  db.prepare(`DELETE FROM region_aliases WHERE alias = ? AND region_name = ? COLLATE NOCASE`).run(alias, name);
  loadLocationData();
  // Re-derive any job still tagged with the alias spelling (it no longer expands).
  const changed = await reDeriveJobs(jobIdsForLabels([alias]));
  res.json({ success: true, changed });
});

// ── Country synonyms (admin-only) ────────────────────────────────────────────
// Editor is driven off countries.json: one row per canonical country, with the
// lowercase synonyms that resolve to it. Add/remove persist one synonym at a time
// (guardrailed + diff-scoped re-derive), mirroring the region editor.

router.get('/country-synonyms', (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const db = getDb();
  const rows = db.prepare<{ synonym: string; country: string }>(
    `SELECT synonym, country FROM country_synonyms`,
  ).all();
  const byCountry = new Map<string, string[]>();
  for (const { synonym, country } of rows) {
    if (!byCountry.has(country)) byCountry.set(country, []);
    byCountry.get(country)!.push(synonym);
  }
  const countries = getCanonicalCountries().map((country) => ({
    country,
    synonyms: (byCountry.get(country) || []).sort((a, b) => a.localeCompare(b)),
  }));
  res.json({ countries });
});

// Add one synonym → country (guardrailed + diff-scoped re-derive).
router.post('/country-synonyms', async (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const db = getDb();
  const body = req.body as Record<string, unknown>;
  const synonym = String(body.synonym || '').toLowerCase().trim();
  const country = String(body.country || '').trim();
  if (!synonym || !country) return res.status(400).json({ error: 'synonym and country required' });
  if (!isSourceCountry(country)) return res.status(400).json({ error: `'${country}' is not a known country.` });
  if (synonym === country.toLowerCase()) return res.status(400).json({ error: 'synonym equals the country name' });
  // Guardrails (one label namespace): a synonym can't be a country name (countries.json
  // is the immutable source of truth) nor a region name/alias (it would shadow the region).
  if (isSourceCountry(synonym)) return res.status(400).json({ error: `'${synonym}' is a country name; it can't be a synonym.` });
  if (isRegionLabel(synonym)) return res.status(400).json({ error: `'${synonym}' is a region name; it can't be a synonym.` });
  // No silent steal: reject if it's already a synonym of a different country.
  const existing = db.prepare<{ country: string }>(`SELECT country FROM country_synonyms WHERE synonym = ?`).get(synonym) as { country: string } | undefined;
  if (existing && existing.country.toLowerCase() !== country.toLowerCase()) {
    return res.status(409).json({ error: `'${synonym}' is already a synonym of ${existing.country}.` });
  }
  db.prepare(`INSERT OR REPLACE INTO country_synonyms (synonym, country) VALUES (?, ?)`).run(synonym, country);
  loadLocationData();
  const changed = await reDeriveJobs(jobIdsForLabels([synonym]));
  res.json({ success: true, changed });
});

// Remove one synonym (diff-scoped re-derive).
router.delete('/country-synonyms/:synonym', async (req: Request, res: Response) => {
  if (!req.profile.isAdmin) return res.status(403).json({ error: 'Admin only.' });
  const db = getDb();
  const synonym = String(req.params.synonym || '').toLowerCase().trim();
  db.prepare(`DELETE FROM country_synonyms WHERE synonym = ?`).run(synonym);
  loadLocationData();
  const changed = await reDeriveJobs(jobIdsForLabels([synonym]));
  res.json({ success: true, changed });
});

export { router as apiRouter };
