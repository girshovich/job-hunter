/**
 * Database layer — uses Node.js built-in `node:sqlite` (available Node 22.5+, unflagged Node 23.4+).
 * No native compilation required.
 */

// node:sqlite types not fully in @types/node yet, so we declare what we need.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (path: string, options?: { open?: boolean }) => NodeSQLiteDatabase;
};

import * as fs from 'fs';
import * as path from 'path';
import { config } from './config';
import ALL_COUNTRIES from './pipeline/countries.json';
import { apifyConcurrencyFromCeiling, APIFY_FALLBACK_CONCURRENCY, OPENAI_FALLBACK_CONCURRENCY } from './pipeline/limitTables';
import { parseOpenAiLimits, type OpenAiLimitsMap } from './pipeline/openAiLimits';

export const DEFAULT_PROVIDER_SELECTION = ['valig', 'greenhouse', 'ashby', 'lever', 'telegram'] as const;
export const DEFAULT_PROVIDER_SELECTION_JSON = JSON.stringify(DEFAULT_PROVIDER_SELECTION);

/** Minimum credit balance `/api/run` will start a run on. */
export type StatusType = 'new' | 'wont' | 'applied' | 'progress' | 'offer' | 'rejected';

export interface StatusRow {
  id: number;
  profile_id: number;
  name: string;
  type: StatusType;
  sort_order: number;
  is_builtin: number;
  archived_at: string | null;
}

/**
 * The thirteen statuses every profile starts with (application_status.md §4.1, D32). The first three
 * are `is_builtin` — undeletable and un-retypeable, because the migration maps the old
 * `applied` 0/1/2 onto them and the New pile is the whole review loop. The other nine are
 * ordinary rows, leaving two of the fifteen slots for the user's own.
 *
 * `Incoming` is the fourth built-in and the second of type `new` (PRD §7.24) — a deliberate
 * exception to the rule that only one status carries each of the three migrated types. It is **last
 * on purpose**: `newStatusId()` falls back to the lowest `sort_order` among built-in `new` rows, so
 * seeding it anywhere before `New` would make the pipeline stamp every scraped job "Incoming".
 *
 * `Hard skills` is the former `Team call`, renamed by `v_statuses_v2` rather than added alongside it:
 * the old name shipped but was never used — nought jobs and nought history events on every profile —
 * so renaming keeps the list at thirteen instead of fourteen. Renaming is safe by construction,
 * because the app understands a status through its `type` and never its name; the only two
 * name-based lookups are `newStatusId()` ('New') and `incomingStatusId()` ('Incoming').
 */
export const DEFAULT_STATUSES: Array<{ name: string; type: StatusType; builtin?: boolean }> = [
  { name: 'New',            type: 'new',      builtin: true },
  { name: 'Not applying',   type: 'wont',     builtin: true },
  { name: 'Applied',        type: 'applied',  builtin: true },
  { name: 'Recruiter',      type: 'progress' },
  { name: 'Hiring manager', type: 'progress' },
  { name: 'Hard skills',    type: 'progress' },
  { name: 'Case',           type: 'progress' },
  { name: 'Final',          type: 'progress' },
  { name: 'Other stage',    type: 'progress' },
  { name: 'Offer',          type: 'offer' },
  { name: 'Rejected',       type: 'rejected' },
  { name: 'I declined',     type: 'rejected' },
  { name: 'Incoming',       type: 'new',      builtin: true },
];

/** The `Incoming` row's name, shared by the seed, the migration and `incomingStatusId()`. */
export const INCOMING_STATUS_NAME = 'Incoming';

/** Mirrors the 15-role cap (routes/api.ts). Counts live rows only — archived ones are free. */
export const MAX_STATUSES = 15;

/** Seed one profile's list. Idempotent: a profile that already has rows is left alone. */
export function seedStatusesForProfile(db: Database, profileId: number): void {
  const existing = (db.prepare('SELECT COUNT(*) as c FROM statuses WHERE profile_id = ?').get(profileId) as { c: number }).c;
  if (existing > 0) return;
  const ins = db.prepare('INSERT INTO statuses (profile_id, name, type, sort_order, is_builtin) VALUES (?, ?, ?, ?, ?)');
  DEFAULT_STATUSES.forEach((st, i) => ins.run(profileId, st.name, st.type, i, st.builtin ? 1 : 0));
}

export const MIN_RUN_CREDITS = 0.5;

/**
 * Temporarily off since Aug 6, 2026: the top-up request flow is disabled, not removed. The modal
 * shows a notice instead of the form, and `POST /api/topup-request` refuses. Flip to `true` to
 * restore both — nothing about balances, deduction or `MIN_RUN_CREDITS` depends on this.
 */
export const TOPUP_ENABLED = false;

// Minimal type surface for node:sqlite
interface NodeSQLiteStatement {
  run(...params: unknown[]): { lastInsertRowid: number; changes: number };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

interface NodeSQLiteDatabase {
  exec(sql: string): void;
  prepare(sql: string): NodeSQLiteStatement;
  close(): void;
}

// ---- Type-safe wrapper ----

export type PreparedStatement<T = unknown> = {
  run(...params: unknown[]): { lastInsertRowid: number; changes: number };
  get(...params: unknown[]): T | undefined;
  all(...params: unknown[]): T[];
};

export type Database = {
  exec(sql: string): void;
  prepare<T = unknown>(sql: string): PreparedStatement<T>;
  transaction<T>(fn: () => T): T;
};

function wrapDatabase(raw: NodeSQLiteDatabase): Database {
  return {
    exec: (sql) => raw.exec(sql),
    prepare: <T>(sql: string) => raw.prepare(sql) as unknown as PreparedStatement<T>,
    transaction: <T>(fn: () => T): T => {
      raw.prepare('BEGIN').run();
      try {
        const result = fn();
        raw.prepare('COMMIT').run();
        return result;
      } catch (err) {
        raw.prepare('ROLLBACK').run();
        throw err;
      }
    },
  };
}

// ---- Seed data ----

export const DEFAULT_DEDUP_SYSTEM_PROMPT = `You are a job posting deduplication engine. Your task is to determine if a NEW job posting is the same role as any of the EXISTING postings from the same company.

Two postings are duplicates if they describe the same role with the same responsibilities even if the text has been slightly reworded, reformatted, or reposted with a new ID, or if the locations are different.`;

export const DEFAULT_SUMMARY_PROMPT = `Analyze the job description and write a summary of what product this role owns. No more than 15 words, be very concise.`;

// Soft model (batch job scoring + Telegram extraction). Written explicitly wherever a settings row
// is created — the `ai_model` column default is 'gpt-5.4' on DBs built by the pre-split v17 schema,
// so relying on it would silently put new profiles on the expensive model.
export const DEFAULT_AI_MODEL = 'gpt-6-luna';

// Hard model (semantic dedup, Strong Match re-scoring, CV comparison). Written explicitly for the
// same reason: the `ai_model_hard` column default is 'gpt-5.4' on DBs migrated through v26.
export const DEFAULT_AI_MODEL_HARD = 'gpt-6.1-terra';

export const DEFAULT_CV_COMPARISON_PROMPT = `analyze and answer these questions in a very brief manner so i can read it in 1 min:
- what's the area or product this role owns?
- does it openly say about supporting or not supporting with visa / relocation / remote work from everywhere?
- do I have what's needed for this role, based on my CV?
- would it be a fun new challenge?
1-2 lines for each question
be critical-minded, don't try to please me`;

export const DEFAULT_AI_SYSTEM_PROMPT = `You are evaluating LinkedIn job postings for a senior product professional with 8+ years of experience. Assess how well each job matches this ideal profile:

IDEAL CANDIDATE:
- Senior IC or leadership PM roles (Senior PM, Lead PM, Group PM, Head of Product, Director/VP of Product)
- Experience with B2B SaaS, marketplace, fintech, or consumer tech products
- Comfortable in fast-paced, high-growth environments
- Values strong team culture, real ownership, and strategic influence

SCORING GUIDE (0–100):
90–100: Exceptional match — senior/leadership role, strong domain fit, top-tier company, compelling scope
80–89: Strong match — good seniority level, relevant domain, clear ownership and impact
71–79: Solid match — reasonable fit but some gaps (seniority, domain, or location)
51–70: Weak match — missing key elements; worth noting but not compelling
0–50: No match — junior level, unrelated field, or clearly unsuitable

SCORING CRITERIA:
- Role seniority and title (40% weight): Is this IC senior/lead or people-manager level?
- Domain and product type (30% weight): Relevant industry and product complexity?
- Scope and impact (20% weight): Team size, user base, strategic vs. feature PM?
- Company quality (10% weight): Stage, brand, growth trajectory?

IMPORTANT: Evaluate only what is stated. If information is missing, be conservative.`;

const DEFAULT_LOCATIONS = JSON.stringify([
  'London',
  'Berlin',
  'Cyprus',
  'Netherlands',
  'Spain',
  'Armenia',
]);

const DEFAULT_KEYWORDS = JSON.stringify([
  'Product Manager',
  'Product Lead',
  'Head of Product',
  'Product Director',
  'Group Product Manager',
]);

// ---- Singleton ----

let _db: Database | null = null;

export function getDb(): Database {
  if (_db) return _db;

  const dbDir = path.dirname(path.resolve(config.dbPath));
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  const raw = new DatabaseSync(path.resolve(config.dbPath));
  _db = wrapDatabase(raw);

  // WAL mode and foreign keys (node:sqlite uses PRAGMA via exec)
  _db.exec(`PRAGMA journal_mode = WAL`);
  _db.exec(`PRAGMA foreign_keys = ON`);
  _db.exec(`PRAGMA busy_timeout = 5000`);
  _db.exec(`PRAGMA wal_autocheckpoint = 1000`);
  _db.exec(`PRAGMA journal_size_limit = 67108864`);

  initSchema(_db);
  runMigrations(_db);
  seedSettings(_db);
  ensureProfileIndexes(_db);

  return _db;
}

// Sidebar "Matches" badge count. It deliberately ignores page filters and status: the parent nav
// item answers "how many recorded matches exist", while the New shortcut answers "what needs me".
export function getMatchesCount(profileId: number): number {
  return (getDb().prepare(
    `SELECT COUNT(*) as c FROM job_profile_states jps
      WHERE jps.profile_id = ? AND jps.ai_verdict = 'STRONG_MATCH' AND jps.is_duplicate = 0
    `,
  ).get(profileId) as { c: number }).c;
}

function runMigrations(db: Database): void {
  // v29: profiles / sessions / otp_codes tables + seed from settings.email_recipient
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS profiles (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      email      TEXT NOT NULL UNIQUE,
      is_admin   INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS sessions (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      token       TEXT NOT NULL UNIQUE,
      profile_id  INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at  TEXT NOT NULL,
      last_active TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS otp_codes (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      email      TEXT NOT NULL,
      code       TEXT NOT NULL,
      attempts   INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL,
      used       INTEGER NOT NULL DEFAULT 0
    )`);

    // Seed profiles from settings.email_recipient (existing installs only)
    const profileCount = (db.prepare('SELECT COUNT(*) as c FROM profiles').get() as { c: number }).c;
    if (profileCount === 0) {
      const rows = db.prepare(
        `SELECT profile_id, email_recipient FROM settings
         WHERE email_recipient != '' ORDER BY profile_id ASC`
      ).all() as Array<{ profile_id: number; email_recipient: string }>;
      for (const row of rows) {
        const isAdmin = row.profile_id === 1 ? 1 : 0;
        try {
          db.prepare(
            'INSERT OR IGNORE INTO profiles (id, email, is_admin) VALUES (?, ?, ?)'
          ).run(row.profile_id, row.email_recipient.trim().toLowerCase(), isAdmin);
          console.log(`[db] Migration v29: seeded profile id=${row.profile_id} (${row.email_recipient})`);
        } catch (_) {}
      }
    }
  } catch (err) {
    console.warn('[db] Migration v29 (profiles/sessions/otp) failed:', (err as Error).message);
  }

  // vDEFAULT: seed default scoring_criteria and no_match_criteria for groups that have none
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'vDEFAULT_scoring'`).get();
    if (!done) {
      const defaultScoringCriteria = [
        'Profile matches expected experience (up to 40): domain, complexity, results, skills;',
        'Role description matches any of the Desired roles (up to 40): compelling scope and responsibilities, seniority, title, team size;',
        'Preferred industry (up to 10);',
        'Company quality (up to 10): known brand, growth trajectory.',
      ].join('\n');
      const defaultNoMatchCriteria = [
        'a) job location isn\'t one of the preferred location areas',
        'b) current location isn\'t one of the preferred location areas, and the job description explicitly says no visa or relocation help provided',
        'c) job posting mostly written in any language besides the "preferred languages"',
        'd) knowledge of any language besides the "preferred languages" is stated as mandatory',
        'e) job is in online gambling or betting industry',
        'f) job is a fixed-term contract',
      ].join('\n');
      db.prepare(`UPDATE search_groups SET scoring_criteria = ? WHERE scoring_criteria = ''`).run(defaultScoringCriteria);
      db.prepare(`UPDATE search_groups SET no_match_criteria = ? WHERE no_match_criteria = ''`).run(defaultNoMatchCriteria);
      db.exec(`INSERT INTO _migrations VALUES ('vDEFAULT_scoring')`);
      console.log('[db] Migration vDEFAULT_scoring: seeded default scoring_criteria and no_match_criteria');
    }
  } catch (err) {
    console.warn('[db] Migration vDEFAULT_scoring failed (non-fatal):', (err as Error).message);
  }

  // v6→v7: rename search_geocodes → search_locations, convert [{geocode,label}] → [string]
  try {
    const cols = db.prepare(`PRAGMA table_info(settings)`).all() as Array<{ name: string }>;
    const hasGeocodes = cols.some((c) => c.name === 'search_geocodes');
    const hasLocations = cols.some((c) => c.name === 'search_locations');

    if (hasGeocodes && !hasLocations) {
      db.exec(`ALTER TABLE settings RENAME COLUMN search_geocodes TO search_locations`);
      // Convert stored JSON from [{geocode, label}] to ["label", ...]
      const row = db.prepare(`SELECT search_locations FROM settings WHERE id = 1`).get() as
        { search_locations: string } | undefined;
      if (row) {
        try {
          const parsed: Array<{ geocode?: string; label?: string } | string> =
            JSON.parse(row.search_locations);
          const strings = parsed.map((e) =>
            typeof e === 'string' ? e : (e.label || e.geocode || ''),
          ).filter(Boolean);
          db.prepare(`UPDATE settings SET search_locations = ? WHERE id = 1`).run(
            JSON.stringify(strings),
          );
        } catch {
          // If parse fails, set sensible default
          db.prepare(`UPDATE settings SET search_locations = ? WHERE id = 1`).run(DEFAULT_LOCATIONS);
        }
      }
      console.log('[db] Migration applied: search_geocodes → search_locations');
    }
  } catch (err) {
    console.warn('[db] Migration check failed (non-fatal):', (err as Error).message);
  }

  // v6→v7: add trigger column to search_runs if missing
  try {
    const cols = db.prepare(`PRAGMA table_info(search_runs)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'trigger')) {
      db.exec(`ALTER TABLE search_runs ADD COLUMN trigger TEXT NOT NULL DEFAULT 'scheduled'`);
      console.log('[db] Migration applied: search_runs.trigger column added');
    }
  } catch (err) {
    console.warn('[db] Migration (trigger column) failed (non-fatal):', (err as Error).message);
  }

  // v8: add score threshold columns to search_groups if missing
  try {
    const cols = db.prepare(`PRAGMA table_info(search_groups)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'score_no_match_max')) {
      db.exec(`ALTER TABLE search_groups ADD COLUMN score_no_match_max INTEGER NOT NULL DEFAULT 50`);
      db.exec(`ALTER TABLE search_groups ADD COLUMN score_weak_match_max INTEGER NOT NULL DEFAULT 70`);
      db.exec(`ALTER TABLE search_groups ADD COLUMN score_strong_match_min INTEGER NOT NULL DEFAULT 71`);
      console.log('[db] Migration applied: search_groups score threshold columns added');
    }
  } catch (err) {
    console.warn('[db] Migration (group score thresholds) failed (non-fatal):', (err as Error).message);
  }

  // v8: add group_id to jobs if missing
  try {
    const cols = db.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'group_id')) {
      db.exec(`ALTER TABLE jobs ADD COLUMN group_id INTEGER REFERENCES search_groups(id)`);
      console.log('[db] Migration applied: jobs.group_id column added');
    }
  } catch (err) {
    console.warn('[db] Migration (group_id column) failed (non-fatal):', (err as Error).message);
  }

  // v9: add dedup_system_prompt to settings if missing
  try {
    const cols = db.prepare(`PRAGMA table_info(settings)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'dedup_system_prompt')) {
      db.exec(`ALTER TABLE settings ADD COLUMN dedup_system_prompt TEXT NOT NULL DEFAULT ''`);
      db.prepare(`UPDATE settings SET dedup_system_prompt = ? WHERE id = 1`).run(DEFAULT_DEDUP_SYSTEM_PROMPT);
      console.log('[db] Migration applied: settings.dedup_system_prompt column added');
    }
  } catch (err) {
    console.warn('[db] Migration (dedup_system_prompt) failed (non-fatal):', (err as Error).message);
  }

  // v9: add ai_summary to jobs if missing
  try {
    const cols = db.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'ai_summary')) {
      db.exec(`ALTER TABLE jobs ADD COLUMN ai_summary TEXT`);
      console.log('[db] Migration applied: jobs.ai_summary column added');
    }
  } catch (err) {
    console.warn('[db] Migration (ai_summary column) failed (non-fatal):', (err as Error).message);
  }

  // v10: add rejection_category to jobs if missing
  try {
    const cols = db.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'rejection_category')) {
      db.exec(`ALTER TABLE jobs ADD COLUMN rejection_category TEXT`);
      console.log('[db] Migration applied: jobs.rejection_category column added');
    }
  } catch (err) {
    console.warn('[db] Migration (rejection_category column) failed (non-fatal):', (err as Error).message);
  }

  // v11: add group_name, is_active, title_filter to search_groups if missing
  try {
    const cols = db.prepare(`PRAGMA table_info(search_groups)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'group_name')) {
      db.exec(`ALTER TABLE search_groups ADD COLUMN group_name TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration applied: search_groups.group_name column added');
    }
    if (!cols.some((c) => c.name === 'is_active')) {
      db.exec(`ALTER TABLE search_groups ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1`);
      console.log('[db] Migration applied: search_groups.is_active column added');
    }
    if (!cols.some((c) => c.name === 'title_filter')) {
      db.exec(`ALTER TABLE search_groups ADD COLUMN title_filter TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration applied: search_groups.title_filter column added');
    }
  } catch (err) {
    console.warn('[db] Migration (search_groups v11 columns) failed (non-fatal):', (err as Error).message);
  }

  // v11: add summary_prompt to settings if missing
  try {
    const cols = db.prepare(`PRAGMA table_info(settings)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'summary_prompt')) {
      db.exec(`ALTER TABLE settings ADD COLUMN summary_prompt TEXT NOT NULL DEFAULT ''`);
      db.prepare(`UPDATE settings SET summary_prompt = ? WHERE id = 1`).run(
        'Analyze the job description and write a 1-line summary of what product this role owns:',
      );
      console.log('[db] Migration applied: settings.summary_prompt column added');
    }
  } catch (err) {
    console.warn('[db] Migration (summary_prompt column) failed (non-fatal):', (err as Error).message);
  }

  // v13: add timezone to settings if missing
  try {
    const cols = db.prepare(`PRAGMA table_info(settings)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'timezone')) {
      db.exec(`ALTER TABLE settings ADD COLUMN timezone TEXT NOT NULL DEFAULT 'UTC'`);
      console.log('[db] Migration applied: settings.timezone column added');
    }
  } catch (err) {
    console.warn('[db] Migration (timezone) failed (non-fatal):', (err as Error).message);
  }

  // v12: add API keys to settings if missing
  try {
    const cols = db.prepare(`PRAGMA table_info(settings)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'apify_api_token')) {
      db.exec(`ALTER TABLE settings ADD COLUMN apify_api_token TEXT NOT NULL DEFAULT ''`);
      db.exec(`ALTER TABLE settings ADD COLUMN openai_api_key TEXT NOT NULL DEFAULT ''`);
      db.exec(`ALTER TABLE settings ADD COLUMN resend_api_key TEXT NOT NULL DEFAULT ''`);
      db.exec(`ALTER TABLE settings ADD COLUMN email_from TEXT NOT NULL DEFAULT ''`);
      db.exec(`ALTER TABLE settings ADD COLUMN email_enabled INTEGER NOT NULL DEFAULT 1`);
      // Seed from env so existing users don't lose their keys
      db.prepare(
        `UPDATE settings SET apify_api_token = ?, openai_api_key = ?, resend_api_key = ?, email_from = ? WHERE id = 1`,
      ).run(
        process.env.APIFY_API_TOKEN || '',
        process.env.OPENAI_API_KEY || '',
        process.env.RESEND_API_KEY || '',
        process.env.EMAIL_FROM || '',
      );
      console.log('[db] Migration applied: settings API key columns added, seeded from env.');
    }
  } catch (err) {
    console.warn('[db] Migration (API keys) failed (non-fatal):', (err as Error).message);
  }

  // v14: add applied and user_notes to jobs if missing
  try {
    const cols = db.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'applied')) {
      db.exec(`ALTER TABLE jobs ADD COLUMN applied INTEGER NOT NULL DEFAULT 0`);
      console.log('[db] Migration applied: jobs.applied column added');
    }
    if (!cols.some((c) => c.name === 'user_notes')) {
      db.exec(`ALTER TABLE jobs ADD COLUMN user_notes TEXT`);
      console.log('[db] Migration applied: jobs.user_notes column added');
    }
  } catch (err) {
    console.warn('[db] Migration (applied/user_notes) failed (non-fatal):', (err as Error).message);
  }

  // v15: add apply_url to jobs if missing
  try {
    const cols = db.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'apply_url')) {
      db.exec(`ALTER TABLE jobs ADD COLUMN apply_url TEXT`);
      console.log('[db] Migration applied: jobs.apply_url column added');
    }
  } catch (err) {
    console.warn('[db] Migration (apply_url column) failed (non-fatal):', (err as Error).message);
  }

  // v21: add scraping_provider to settings
  try {
    const cols = db.prepare(`PRAGMA table_info(settings)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'scraping_provider')) {
      db.exec(`ALTER TABLE settings ADD COLUMN scraping_provider TEXT NOT NULL DEFAULT 'harvestapi'`);
      console.log('[db] Migration v21: settings.scraping_provider column added');
    }
  } catch (err) {
    console.warn('[db] Migration v21 (scraping_provider) failed (non-fatal):', (err as Error).message);
  }

  // v21: add provider to jobs
  try {
    const cols = db.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'provider')) {
      db.exec(`ALTER TABLE jobs ADD COLUMN provider TEXT NOT NULL DEFAULT 'harvestapi'`);
      console.log('[db] Migration v21: jobs.provider column added');
    }
  } catch (err) {
    console.warn('[db] Migration v21 (jobs.provider) failed (non-fatal):', (err as Error).message);
  }

  // v22: add scraping_provider to search_runs
  try {
    const cols = db.prepare('PRAGMA table_info(search_runs)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'scraping_provider')) {
      db.exec(`ALTER TABLE search_runs ADD COLUMN scraping_provider TEXT`);
      console.log('[db] Migration v22: search_runs.scraping_provider column added');
    }
  } catch (err) {
    console.warn('[db] Migration v22 (search_runs.scraping_provider) failed (non-fatal):', (err as Error).message);
  }

  // v27: add scraping_providers (JSON array) to settings, migrating from single scraping_provider
  try {
    const cols = db.prepare(`PRAGMA table_info(settings)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'scraping_providers')) {
      db.exec(`ALTER TABLE settings ADD COLUMN scraping_providers TEXT NOT NULL DEFAULT '${DEFAULT_PROVIDER_SELECTION_JSON}'`);
      db.exec(`UPDATE settings SET scraping_providers = '["' || scraping_provider || '"]' WHERE scraping_provider IS NOT NULL AND scraping_provider != ''`);
      console.log('[db] Migration v27: settings.scraping_providers column added');
    }
  } catch (err) {
    console.warn('[db] Migration v27 (scraping_providers) failed (non-fatal):', (err as Error).message);
  }

  // v28: add per-tab last-saved timestamps to settings
  try {
    const cols = db.prepare(`PRAGMA table_info(settings)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'profile_updated_at')) {
      db.exec(`ALTER TABLE settings ADD COLUMN profile_updated_at TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration v28: settings.profile_updated_at column added');
    }
    if (!cols.some((c) => c.name === 'ai_updated_at')) {
      db.exec(`ALTER TABLE settings ADD COLUMN ai_updated_at TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration v28: settings.ai_updated_at column added');
    }
  } catch (err) {
    console.warn('[db] Migration v28 (profile/ai updated_at) failed (non-fatal):', (err as Error).message);
  }

  // v16: add structured prompt fields to settings
  try {
    const cols = db.prepare(`PRAGMA table_info(settings)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'profile_description')) {
      db.exec(`ALTER TABLE settings ADD COLUMN profile_description TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration applied: settings.profile_description column added');
    }
    if (!cols.some((c) => c.name === 'scoring_criteria')) {
      db.exec(`ALTER TABLE settings ADD COLUMN scoring_criteria TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration applied: settings.scoring_criteria column added');
    }
    if (!cols.some((c) => c.name === 'scoring_guide')) {
      db.exec(`ALTER TABLE settings ADD COLUMN scoring_guide TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration applied: settings.scoring_guide column added');
    }
    if (!cols.some((c) => c.name === 'no_match_criteria')) {
      db.exec(`ALTER TABLE settings ADD COLUMN no_match_criteria TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration applied: settings.no_match_criteria column added');
    }
  } catch (err) {
    console.warn('[db] Migration (structured prompt settings fields) failed (non-fatal):', (err as Error).message);
  }

  // v_use_main_profile_desc: add use_main_profile_description to search_groups
  try {
    const cols = db.prepare(`PRAGMA table_info(search_groups)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'use_main_profile_description')) {
      db.exec(`ALTER TABLE search_groups ADD COLUMN use_main_profile_description INTEGER NOT NULL DEFAULT 0`);
      console.log('[db] Migration: search_groups.use_main_profile_description column added');
    }
  } catch (err) {
    console.warn('[db] Migration (use_main_profile_description) failed (non-fatal):', (err as Error).message);
  }

  // v16: add per-group prompt fields to search_groups
  try {
    const cols = db.prepare(`PRAGMA table_info(search_groups)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'industries_list')) {
      db.exec(`ALTER TABLE search_groups ADD COLUMN industries_list TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration applied: search_groups.industries_list column added');
    }
    if (!cols.some((c) => c.name === 'other_expectations')) {
      db.exec(`ALTER TABLE search_groups ADD COLUMN other_expectations TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration applied: search_groups.other_expectations column added');
    }
    if (!cols.some((c) => c.name === 'profile_description')) {
      db.exec(`ALTER TABLE search_groups ADD COLUMN profile_description TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration applied: search_groups.profile_description column added');
    }
    if (!cols.some((c) => c.name === 'scoring_criteria')) {
      db.exec(`ALTER TABLE search_groups ADD COLUMN scoring_criteria TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration applied: search_groups.scoring_criteria column added');
    }
    if (!cols.some((c) => c.name === 'scoring_guide')) {
      db.exec(`ALTER TABLE search_groups ADD COLUMN scoring_guide TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration applied: search_groups.scoring_guide column added');
    }
    if (!cols.some((c) => c.name === 'no_match_criteria')) {
      db.exec(`ALTER TABLE search_groups ADD COLUMN no_match_criteria TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration applied: search_groups.no_match_criteria column added');
    }
  } catch (err) {
    console.warn('[db] Migration (search_groups prompt fields) failed (non-fatal):', (err as Error).message);
  }

  // v20: add cost columns to search_runs
  try {
    const cols = db.prepare('PRAGMA table_info(search_runs)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'cost_openai_usd')) {
      db.exec(`ALTER TABLE search_runs ADD COLUMN cost_openai_usd REAL`);
      db.exec(`ALTER TABLE search_runs ADD COLUMN cost_apify_usd REAL`);
      console.log('[db] Migration v20: search_runs cost columns added');
    }
  } catch (err) {
    console.warn('[db] Migration v20 (cost columns) failed (non-fatal):', (err as Error).message);
  }

  // v19: add schedule_group_ids to settings if missing
  try {
    const cols = db.prepare(`PRAGMA table_info(settings)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'schedule_group_ids')) {
      db.exec(`ALTER TABLE settings ADD COLUMN schedule_group_ids TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration applied: settings.schedule_group_ids column added');
    }
  } catch (err) {
    console.warn('[db] Migration (schedule_group_ids) failed (non-fatal):', (err as Error).message);
  }

  // v18: add schedule_date_range to settings if missing
  try {
    const cols = db.prepare(`PRAGMA table_info(settings)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'schedule_date_range')) {
      db.exec(`ALTER TABLE settings ADD COLUMN schedule_date_range TEXT NOT NULL DEFAULT '24h'`);
      console.log('[db] Migration applied: settings.schedule_date_range column added');
    }
  } catch (err) {
    console.warn('[db] Migration (schedule_date_range) failed (non-fatal):', (err as Error).message);
  }

  // v17: multi-profile — add profile_id to all major tables

  // settings: recreate without CHECK(id=1) constraint, add profile_id, seed Arina's row
  try {
    const cols = db.prepare('PRAGMA table_info(settings)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'profile_id')) {
      // Create new table without CHECK constraint
      db.exec(`
        CREATE TABLE settings_v17 (
          id                     INTEGER PRIMARY KEY AUTOINCREMENT,
          profile_id             INTEGER NOT NULL DEFAULT 1,
          search_keywords        TEXT    NOT NULL DEFAULT '',
          search_locations       TEXT    NOT NULL DEFAULT '',
          search_work_modes      TEXT    NOT NULL DEFAULT '',
          search_job_type        TEXT    NOT NULL DEFAULT 'fullTime',
          cron_schedule          TEXT    NOT NULL DEFAULT '0 7 * * *',
          ai_system_prompt       TEXT    NOT NULL DEFAULT '',
          ai_model               TEXT    NOT NULL DEFAULT 'gpt-5.4',
          dedup_system_prompt    TEXT    NOT NULL DEFAULT '',
          score_no_match_max     INTEGER NOT NULL DEFAULT 50,
          score_weak_match_max   INTEGER NOT NULL DEFAULT 70,
          score_strong_match_min INTEGER NOT NULL DEFAULT 71,
          email_recipient        TEXT    NOT NULL DEFAULT '',
          email_send_time        TEXT    NOT NULL DEFAULT '07:00',
          summary_prompt         TEXT    NOT NULL DEFAULT '',
          apify_api_token        TEXT    NOT NULL DEFAULT '',
          openai_api_key         TEXT    NOT NULL DEFAULT '',
          resend_api_key         TEXT    NOT NULL DEFAULT '',
          email_from             TEXT    NOT NULL DEFAULT '',
          email_enabled          INTEGER NOT NULL DEFAULT 1,
          timezone               TEXT    NOT NULL DEFAULT 'UTC',
          profile_description    TEXT    NOT NULL DEFAULT '',
          scoring_criteria       TEXT    NOT NULL DEFAULT '',
          scoring_guide          TEXT    NOT NULL DEFAULT '',
          no_match_criteria      TEXT    NOT NULL DEFAULT '',
          updated_at             TEXT    NOT NULL DEFAULT ''
        )
      `);
      db.exec(`
        INSERT INTO settings_v17
          SELECT id, 1,
            COALESCE(search_keywords,''), COALESCE(search_locations,''),
            COALESCE(search_work_modes,''), COALESCE(search_job_type,'fullTime'),
            COALESCE(cron_schedule,'0 7 * * *'), COALESCE(ai_system_prompt,''),
            COALESCE(ai_model,'gpt-5.4'), COALESCE(dedup_system_prompt,''),
            COALESCE(score_no_match_max,50), COALESCE(score_weak_match_max,70),
            COALESCE(score_strong_match_min,71),
            COALESCE(email_recipient,''), COALESCE(email_send_time,'07:00'),
            COALESCE(summary_prompt,''), COALESCE(apify_api_token,''),
            COALESCE(openai_api_key,''), COALESCE(resend_api_key,''),
            COALESCE(email_from,''), COALESCE(email_enabled,1),
            COALESCE(timezone,'UTC'), COALESCE(profile_description,''),
            COALESCE(scoring_criteria,''), COALESCE(scoring_guide,''),
            COALESCE(no_match_criteria,''), COALESCE(updated_at,'')
          FROM settings WHERE id = 1
      `);
      db.exec(`DROP TABLE settings`);
      db.exec(`ALTER TABLE settings_v17 RENAME TO settings`);
      // Seed Arina's row: clone API keys but clear email_recipient and profile prompts
      db.exec(`
        INSERT INTO settings
          SELECT NULL, 2,
            search_keywords, search_locations, search_work_modes, search_job_type,
            cron_schedule, ai_system_prompt, ai_model, dedup_system_prompt,
            score_no_match_max, score_weak_match_max, score_strong_match_min,
            '', email_send_time, summary_prompt,
            apify_api_token, openai_api_key, resend_api_key, email_from,
            email_enabled, timezone,
            '', '', '', '', updated_at
          FROM settings WHERE profile_id = 1
      `);
      console.log('[db] Migration v17: settings recreated with profile_id, Arina row seeded');
    }
  } catch (err) {
    console.warn('[db] Migration v17 (settings) failed (non-fatal):', (err as Error).message);
  }

  // search_groups: add profile_id
  try {
    const cols = db.prepare('PRAGMA table_info(search_groups)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'profile_id')) {
      db.exec(`ALTER TABLE search_groups ADD COLUMN profile_id INTEGER NOT NULL DEFAULT 1`);
      // Assign "Head of marketing" group to Arina
      db.prepare(`UPDATE search_groups SET profile_id = 2 WHERE group_name = 'Head of marketing'`).run();
      console.log('[db] Migration v17: search_groups.profile_id added');
    }
  } catch (err) {
    console.warn('[db] Migration v17 (search_groups.profile_id) failed (non-fatal):', (err as Error).message);
  }

  // jobs: add profile_id, populate from group
  try {
    const cols = db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'profile_id')) {
      db.exec(`ALTER TABLE jobs ADD COLUMN profile_id INTEGER NOT NULL DEFAULT 1`);
      // Jobs whose group belongs to Arina → set profile_id=2
      db.exec(`
        UPDATE jobs SET profile_id = 2
        WHERE group_id IN (SELECT id FROM search_groups WHERE profile_id = 2)
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_profile_id ON jobs(profile_id)`);
      console.log('[db] Migration v17: jobs.profile_id added');
    }
  } catch (err) {
    console.warn('[db] Migration v17 (jobs.profile_id) failed (non-fatal):', (err as Error).message);
  }

  // search_runs: add profile_id
  try {
    const cols = db.prepare('PRAGMA table_info(search_runs)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'profile_id')) {
      db.exec(`ALTER TABLE search_runs ADD COLUMN profile_id INTEGER NOT NULL DEFAULT 1`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_runs_profile ON search_runs(profile_id)`);
      console.log('[db] Migration v17: search_runs.profile_id added');
    }
  } catch (err) {
    console.warn('[db] Migration v17 (search_runs.profile_id) failed (non-fatal):', (err as Error).message);
  }

  // blacklisted_companies: add profile_id
  try {
    const cols = db.prepare('PRAGMA table_info(blacklisted_companies)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'profile_id')) {
      db.exec(`ALTER TABLE blacklisted_companies ADD COLUMN profile_id INTEGER NOT NULL DEFAULT 1`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_blacklist_profile ON blacklisted_companies(profile_id)`);
      console.log('[db] Migration v17: blacklisted_companies.profile_id added');
    }
  } catch (err) {
    console.warn('[db] Migration v17 (blacklisted_companies.profile_id) failed (non-fatal):', (err as Error).message);
  }

  // v23: add original_ai_verdict to jobs (tracks AI's first verdict before user overrides)
  try {
    const cols = db.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'original_ai_verdict')) {
      db.exec(`ALTER TABLE jobs ADD COLUMN original_ai_verdict TEXT`);
      // Backfill: treat current ai_verdict as the original for pre-existing rows
      db.exec(`UPDATE jobs SET original_ai_verdict = ai_verdict WHERE original_ai_verdict IS NULL`);
      console.log('[db] Migration v23: jobs.original_ai_verdict column added and backfilled');
    }
  } catch (err) {
    console.warn('[db] Migration v23 (original_ai_verdict) failed (non-fatal):', (err as Error).message);
  }

  // v23b: re-backfill original_ai_verdict from run_job_logs (the simple backfill above used
  // the current ai_verdict, which loses history for jobs the user had already promoted/demoted.
  // The earliest run_job_logs entry has the AI's true original verdict.)
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v23b'`).get();
    if (!done) {
      db.exec(`
        UPDATE jobs SET original_ai_verdict = (
          SELECT rjl.ai_verdict FROM run_job_logs rjl
          WHERE rjl.linkedin_job_id = jobs.linkedin_job_id
          ORDER BY rjl.logged_at ASC LIMIT 1
        )
        WHERE original_ai_verdict = ai_verdict
          AND EXISTS (SELECT 1 FROM run_job_logs rjl2 WHERE rjl2.linkedin_job_id = jobs.linkedin_job_id)
      `);
      db.exec(`INSERT INTO _migrations VALUES ('v23b')`);
      console.log('[db] Migration v23b: original_ai_verdict re-backfilled from run_job_logs');
    }
  } catch (err) {
    console.warn('[db] Migration v23b (original_ai_verdict re-backfill) failed (non-fatal):', (err as Error).message);
  }

  // vCV: add cv_comparison_prompt to settings
  try {
    const cols = db.prepare(`PRAGMA table_info(settings)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'cv_comparison_prompt')) {
      db.exec(`ALTER TABLE settings ADD COLUMN cv_comparison_prompt TEXT NOT NULL DEFAULT ''`);
      db.prepare(`UPDATE settings SET cv_comparison_prompt = ? WHERE cv_comparison_prompt = ''`).run(DEFAULT_CV_COMPARISON_PROMPT);
      console.log('[db] Migration vCV: settings.cv_comparison_prompt column added');
    }
  } catch (err) {
    console.warn('[db] Migration vCV (cv_comparison_prompt) failed (non-fatal):', (err as Error).message);
  }

  // vCV: add cv_assessment to jobs
  try {
    const cols = db.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'cv_assessment')) {
      db.exec(`ALTER TABLE jobs ADD COLUMN cv_assessment TEXT`);
      console.log('[db] Migration vCV: jobs.cv_assessment column added');
    }
  } catch (err) {
    console.warn('[db] Migration vCV (cv_assessment) failed (non-fatal):', (err as Error).message);
  }

  // vLANG: add languages and current_location to settings
  try {
    const cols = db.prepare(`PRAGMA table_info(settings)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'languages')) {
      db.exec(`ALTER TABLE settings ADD COLUMN languages TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration vLANG: settings.languages column added');
    }
    if (!cols.some((c) => c.name === 'current_location')) {
      db.exec(`ALTER TABLE settings ADD COLUMN current_location TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration vLANG: settings.current_location column added');
    }
  } catch (err) {
    console.warn('[db] Migration vLANG (languages/current_location) failed (non-fatal):', (err as Error).message);
  }

  // v24: composite covering index for strong-match page + job-detail prev/next queries
  try {
    const jobCols = db.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>;
    const jobColNames = new Set(jobCols.map((c) => c.name));
    if (['profile_id', 'ai_verdict', 'is_duplicate', 'fetched_at', 'ai_score'].every((name) => jobColNames.has(name))) {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_match_fetch
               ON jobs(profile_id, ai_verdict, is_duplicate, fetched_at, ai_score, id)`);
      console.log('[db] Migration v24: idx_jobs_match_fetch created');
    } else {
      // Newer databases keep per-profile scoring state in job_profile_states, not jobs.
      db.exec(`CREATE INDEX IF NOT EXISTS idx_jps_match_fetch
               ON job_profile_states(profile_id, ai_verdict, is_duplicate, fetched_at, ai_score, job_id)`);
    }
  } catch (err) {
    console.warn('[db] Migration v24 (idx_jobs_match_fetch) failed (non-fatal):', (err as Error).message);
  }

  // v25: add country column to jobs + location_country cache table
  try {
    const cols = db.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'country')) {
      db.exec(`ALTER TABLE jobs ADD COLUMN country TEXT`);
      console.log('[db] Migration v25: jobs.country column added');
    }
  } catch (err) {
    console.warn('[db] Migration v25 (jobs.country) failed (non-fatal):', (err as Error).message);
  }

  // v25: seed hardcoded regional labels into location_country cache
  try {
    const hardcoded: Array<[string, string]> = [
      ['EMEA', 'EMEA'],
      ['DACH', 'DACH'],
      ['European Union', 'European Union'],
      ['European Economic Area', 'European Economic Area'],
    ];
    const upsert = db.prepare(
      `INSERT OR IGNORE INTO location_country (location, country, created_at) VALUES (?, ?, ?)`,
    );
    const now = new Date().toISOString();
    for (const [loc, country] of hardcoded) {
      upsert.run(loc, country, now);
    }
  } catch (err) {
    console.warn('[db] Migration v25 (location_country seed) failed (non-fatal):', (err as Error).message);
  }

  // v26: add ai_model_hard to settings (hard-task model: full dedup, re-scoring, CV compare)
  try {
    const cols = db.prepare(`PRAGMA table_info(settings)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'ai_model_hard')) {
      db.exec(`ALTER TABLE settings ADD COLUMN ai_model_hard TEXT NOT NULL DEFAULT 'gpt-5.4'`);
      console.log('[db] Migration v26: settings.ai_model_hard column added');
    }
  } catch (err) {
    console.warn('[db] Migration v26 (ai_model_hard) failed (non-fatal):', (err as Error).message);
  }

  // vNEW: add job_source to jobs, update unique index to (linkedin_job_id, job_source)
  try {
    const cols = db.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'job_source')) {
      db.exec(`ALTER TABLE jobs ADD COLUMN job_source TEXT NOT NULL DEFAULT 'LinkedIn'`);
      db.exec(`UPDATE jobs SET job_source = 'Indeed'    WHERE provider = 'indeed'`);
      db.exec(`UPDATE jobs SET job_source = 'StepStone' WHERE provider = 'stepstone'`);
      db.exec(`DROP INDEX IF EXISTS idx_jobs_linkedin_id`);
      db.exec(`CREATE UNIQUE INDEX idx_jobs_source_job_id ON jobs(linkedin_job_id, job_source)`);
      console.log('[db] vNEW: jobs.job_source added, unique index updated to (linkedin_job_id, job_source)');
    }
  } catch (err) {
    console.warn('[db] Migration vNEW (job_source) failed (non-fatal):', (err as Error).message);
  }

  // vNEW: add job_source to search_runs
  try {
    const cols = db.prepare(`PRAGMA table_info(search_runs)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'job_source')) {
      db.exec(`ALTER TABLE search_runs ADD COLUMN job_source TEXT`);
      db.exec(`UPDATE search_runs SET job_source = 'Indeed'    WHERE scraping_provider = 'indeed'`);
      db.exec(`UPDATE search_runs SET job_source = 'StepStone' WHERE scraping_provider = 'stepstone'`);
      db.exec(`UPDATE search_runs SET job_source = 'LinkedIn'  WHERE job_source IS NULL`);
      console.log('[db] vNEW: search_runs.job_source added');
    }
  } catch (err) {
    console.warn('[db] Migration vNEW (search_runs.job_source) failed (non-fatal):', (err as Error).message);
  }

  // v_ats_discovery: add ATS discovery/validation settings columns
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_ats_discovery'`).get();
    if (!done) {
      const cols = (db.prepare(`PRAGMA table_info(settings)`).all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('ats_discovery_enabled'))
        db.exec(`ALTER TABLE settings ADD COLUMN ats_discovery_enabled INTEGER NOT NULL DEFAULT 0`);
      if (!cols.includes('ats_discovery_cron'))
        db.exec(`ALTER TABLE settings ADD COLUMN ats_discovery_cron TEXT NOT NULL DEFAULT '0 1 1 * *'`);
      if (!cols.includes('ats_validation_enabled'))
        db.exec(`ALTER TABLE settings ADD COLUMN ats_validation_enabled INTEGER NOT NULL DEFAULT 0`);
      if (!cols.includes('ats_validation_cron'))
        db.exec(`ALTER TABLE settings ADD COLUMN ats_validation_cron TEXT NOT NULL DEFAULT '0 5 1 * *'`);
      db.exec(`INSERT INTO _migrations VALUES ('v_ats_discovery')`);
      console.log('[db] Migration v_ats_discovery: ATS settings columns added');
    }
  } catch (err) {
    console.warn('[db] Migration v_ats_discovery failed (non-fatal):', (err as Error).message);
  }

  // v_ats_disc_run_record: last Greenhouse & Ashby discovery run (fix-ATS-disco.md). MAX(discovered_at)
  // only moves when a new board lands, so it cannot tell a healthy empty run from a crashed one.
  try {
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_ats_disc_run_record'`).get();
    if (!done) {
      const cols = (db.prepare(`PRAGMA table_info(settings)`).all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('ats_disc_last_run_at'))
        db.exec(`ALTER TABLE settings ADD COLUMN ats_disc_last_run_at TEXT`);
      if (!cols.includes('ats_disc_last_result'))
        db.exec(`ALTER TABLE settings ADD COLUMN ats_disc_last_result TEXT`);
      if (!cols.includes('ats_disc_last_error'))
        db.exec(`ALTER TABLE settings ADD COLUMN ats_disc_last_error TEXT`);
      db.exec(`INSERT INTO _migrations VALUES ('v_ats_disc_run_record')`);
      console.log('[db] Migration v_ats_disc_run_record: settings discovery run columns added');
    }
  } catch (err) {
    console.warn('[db] Migration v_ats_disc_run_record failed (non-fatal):', (err as Error).message);
  }

  // v_lever_discovery: add Lever-specific discovery settings column + one-time CSV import
  try {
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_lever_discovery'`).get();
    if (!done) {
      const cols = (db.prepare(`PRAGMA table_info(settings)`).all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('ats_lever_disc_enabled'))
        db.exec(`ALTER TABLE settings ADD COLUMN ats_lever_disc_enabled INTEGER NOT NULL DEFAULT 0`);
      if (!cols.includes('ats_lever_disc_cron'))
        db.exec(`ALTER TABLE settings ADD COLUMN ats_lever_disc_cron TEXT NOT NULL DEFAULT '0 3 1 * *'`);

      // One-time import from lever_companies.csv if it exists and no Lever rows are present
      const leverCount = (db.prepare(`SELECT COUNT(*) AS c FROM ats_boards WHERE ats = 'lever'`).get() as { c: number }).c;
      if (leverCount === 0) {
        const fs = require('fs') as typeof import('fs');
        const path = require('path') as typeof import('path');
        // Check app root first, then parent dir for legacy local layout
        const csvPath = fs.existsSync(path.resolve(process.cwd(), 'lever_companies.csv'))
          ? path.resolve(process.cwd(), 'lever_companies.csv')
          : path.resolve(process.cwd(), '..', 'lever_companies.csv');
        if (fs.existsSync(csvPath)) {
          const lines = fs.readFileSync(csvPath, 'utf8').trim().split(/\r?\n/);
          const headers = lines[0].split(',').map((h: string) => h.trim());
          const slugIdx    = headers.indexOf('lever_slug');
          const nameIdx    = headers.indexOf('company_name');
          const statusIdx  = headers.indexOf('validation_status');
          const valAtIdx   = headers.indexOf('validated_at');
          const insert = db.prepare(`
            INSERT INTO ats_boards (ats, slug, company_name, is_active, discovered_at, validated_at)
            VALUES ('lever', ?, ?, ?, ?, ?)
            ON CONFLICT (ats, slug) DO NOTHING
          `);
          const now = new Date().toISOString();
          let imported = 0;
          for (let i = 1; i < lines.length; i++) {
            const cols = lines[i].split(',');
            const slug    = cols[slugIdx]?.trim();
            const name    = cols[nameIdx]?.trim() || null;
            const status  = cols[statusIdx]?.trim();
            const valAt   = cols[valAtIdx]?.trim() || null;
            if (!slug) continue;
            const isActive = status === 'valid' ? 1 : 0;
            const result = insert.run(slug, name, isActive, now, valAt) as { changes: number };
            if (result.changes > 0) imported++;
          }
          console.log(`[db] Migration v_lever_discovery: imported ${imported} Lever companies from CSV`);
        }
      }

      db.exec(`INSERT INTO _migrations VALUES ('v_lever_discovery')`);
      console.log('[db] Migration v_lever_discovery: Lever settings columns added');
    }
  } catch (err) {
    console.warn('[db] Migration v_lever_discovery failed (non-fatal):', (err as Error).message);
  }

  // v_run_once_settings: persist Run Once date range + providers separately from the schedule
  try {
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_run_once_settings'`).get();
    if (!done) {
      const cols = (db.prepare(`PRAGMA table_info(settings)`).all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('run_date_range'))
        db.exec(`ALTER TABLE settings ADD COLUMN run_date_range TEXT NOT NULL DEFAULT '24h'`);
      if (!cols.includes('run_providers'))
        db.exec(`ALTER TABLE settings ADD COLUMN run_providers TEXT NOT NULL DEFAULT '${DEFAULT_PROVIDER_SELECTION_JSON}'`);
      db.exec(`INSERT INTO _migrations VALUES ('v_run_once_settings')`);
      console.log('[db] Migration v_run_once_settings: Run Once settings columns added');
    }
  } catch (err) {
    console.warn('[db] Migration v_run_once_settings failed (non-fatal):', (err as Error).message);
  }

  // v_hashed_sessions: session tokens are now stored as SHA-256 hashes. Existing rows hold raw
  // tokens that can no longer be matched, so drop them — everyone signs in again once.
  try {
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_hashed_sessions'`).get();
    if (!done) {
      db.exec(`DELETE FROM sessions`);
      db.exec(`INSERT INTO _migrations VALUES ('v_hashed_sessions')`);
      console.log('[db] Migration v_hashed_sessions: existing sessions cleared (tokens now hashed at rest)');
    }
  } catch (err) {
    console.warn('[db] Migration v_hashed_sessions failed (non-fatal):', (err as Error).message);
  }

  // vMT_repair: if job_profile_states is empty but jobs_backup_vMT has data, restore from backup
  try {
    const jpsCount = (db.prepare(`SELECT COUNT(*) AS c FROM job_profile_states`).get() as { c: number }).c;
    const backupExists = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='jobs_backup_vMT'`).get();
    if (jpsCount === 0 && backupExists) {
      const backupCount = (db.prepare(`SELECT COUNT(*) AS c FROM jobs_backup_vMT`).get() as { c: number }).c;
      if (backupCount > 0) {
        const result = db.prepare(`
          INSERT OR IGNORE INTO job_profile_states (
            job_id, profile_id, group_id, fetched_at,
            ai_score, ai_verdict, original_ai_verdict, ai_rationale, ai_summary,
            rejection_category, cv_assessment,
            is_duplicate, duplicate_of_job_id,
            seen, seen_at, applied, user_notes
          )
          SELECT
            b.id, b.profile_id, b.group_id, COALESCE(b.fetched_at, datetime('now')),
            COALESCE(b.ai_score, 0),
            COALESCE(b.ai_verdict, 'PENDING'),
            b.original_ai_verdict, b.ai_rationale, b.ai_summary,
            b.rejection_category, b.cv_assessment,
            COALESCE(b.is_duplicate, 0), b.duplicate_of_job_id,
            COALESCE(b.seen, 0), b.seen_at,
            COALESCE(b.applied, 0), b.user_notes
          FROM jobs_backup_vMT b
          WHERE EXISTS (SELECT 1 FROM jobs j WHERE j.id = b.id)
            AND b.profile_id IS NOT NULL
        `).run() as { changes: number };
        console.log(`[db] vMT_repair: restored ${result.changes} job_profile_states rows from backup`);
      }
    }
  } catch (err) {
    console.warn('[db] vMT_repair failed (non-fatal):', (err as Error).message);
  }

  // v_ats_pool: add pool fetch toggle columns to settings
  try {
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_ats_pool'`).get();
    if (!done) {
      const cols = (db.prepare(`PRAGMA table_info(settings)`).all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('ats_pool_gh_enabled'))
        db.exec(`ALTER TABLE settings ADD COLUMN ats_pool_gh_enabled INTEGER NOT NULL DEFAULT 0`);
      if (!cols.includes('ats_pool_ashby_enabled'))
        db.exec(`ALTER TABLE settings ADD COLUMN ats_pool_ashby_enabled INTEGER NOT NULL DEFAULT 0`);
      db.exec(`INSERT INTO _migrations VALUES ('v_ats_pool')`);
      console.log('[db] Migration v_ats_pool: ATS pool settings columns added');
    }
  } catch (err) {
    console.warn('[db] Migration v_ats_pool failed (non-fatal):', (err as Error).message);
  }

  // v_credits: add JH credits system columns to settings
  try {
    const cols = db.prepare(`PRAGMA table_info(settings)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'use_jh_credits')) {
      db.exec(`ALTER TABLE settings ADD COLUMN use_jh_credits INTEGER NOT NULL DEFAULT 1`);
      console.log('[db] Migration v_credits: settings.use_jh_credits added');
    }
    if (!cols.some((c) => c.name === 'user_apify_api_token')) {
      db.exec(`ALTER TABLE settings ADD COLUMN user_apify_api_token TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration v_credits: settings.user_apify_api_token added');
    }
    if (!cols.some((c) => c.name === 'user_openai_api_key')) {
      db.exec(`ALTER TABLE settings ADD COLUMN user_openai_api_key TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration v_credits: settings.user_openai_api_key added');
    }
    if (!cols.some((c) => c.name === 'credits_balance')) {
      db.exec(`ALTER TABLE settings ADD COLUMN credits_balance REAL NOT NULL DEFAULT 0.0`);
      console.log('[db] Migration v_credits: settings.credits_balance added');
    }
    // Running total of spend a run incurred but the balance could not cover. `credits_balance`
    // stays clamped at zero (the UI and the low-credits email both assume a non-negative figure),
    // so without this column an overspend left no trace anywhere. Any row above zero is spend that
    // reached the operator's keys without being paid for — treat it as an alarm, not a metric.
    if (!cols.some((c) => c.name === 'credits_overspent_usd')) {
      db.exec(`ALTER TABLE settings ADD COLUMN credits_overspent_usd REAL NOT NULL DEFAULT 0.0`);
      console.log('[db] Migration v_credits: settings.credits_overspent_usd added');
    }
  } catch (err) {
    console.warn('[db] Migration v_credits failed (non-fatal):', (err as Error).message);
  }

  // v_company_enrich: shared company basics for the company details modal.
  // fetched_at stays the logo-fetch date (bumped on every logo upsert); enriched_at is the
  // separate "company info saved" date shown in the modal.
  try {
    const cols = db.prepare(`PRAGMA table_info(companies)`).all() as Array<{ name: string }>;
    const have = new Set(cols.map((c) => c.name));
    const adds: Array<[string, string]> = [
      ['display_name', 'TEXT'],
      ['short_description', 'TEXT'],
      ['employee_count', 'INTEGER'],
      ['employee_range', 'TEXT'],
      ['is_agency', 'INTEGER'],
      ['source_note', 'TEXT'],
      ['enrich_status', 'TEXT'],
      ['enrich_attempted_at', 'TEXT'],
      ['enriched_at', 'TEXT'],
    ];
    for (const [name, type] of adds) {
      if (!have.has(name)) {
        db.exec(`ALTER TABLE companies ADD COLUMN ${name} ${type}`);
        console.log(`[db] Migration v_company_enrich: companies.${name} added`);
      }
    }
  } catch (err) {
    console.warn('[db] Migration v_company_enrich failed (non-fatal):', (err as Error).message);
  }

  // v_company_logo_attempt: explicit "we already tried to fetch a logo" marker.
  // companyLogos.ts used to infer this from the companies row merely existing, which broke once
  // enrichment started creating that row first — every ATS company was then skipped forever.
  // Backfilled from rows that already have a logo, so past successes are not re-fetched.
  try {
    const cols = db.prepare(`PRAGMA table_info(companies)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'logo_attempted_at')) {
      db.exec(`ALTER TABLE companies ADD COLUMN logo_attempted_at TEXT`);
      db.exec(`UPDATE companies SET logo_attempted_at = fetched_at WHERE logo_url IS NOT NULL`);
      console.log('[db] Migration v_company_logo_attempt: companies.logo_attempted_at added');
    }
  } catch (err) {
    console.warn('[db] Migration v_company_logo_attempt failed (non-fatal):', (err as Error).message);
  }

  // v_company_website: the company's real domain, straight from the provider. The favicon
  // fallback otherwise guesses it from the name, which fails for half of all companies.
  try {
    const cols = db.prepare(`PRAGMA table_info(companies)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'website')) {
      db.exec(`ALTER TABLE companies ADD COLUMN website TEXT`);
      console.log('[db] Migration v_company_website: companies.website added');
    }
  } catch (err) {
    console.warn('[db] Migration v_company_website failed (non-fatal):', (err as Error).message);
  }

  // v_company_agency_lock: 1 = the admin set is_agency by hand (manual-agency-state.md), so
  // enrichment must never overwrite it again.
  try {
    const cols = db.prepare(`PRAGMA table_info(companies)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'agency_locked')) {
      db.exec(`ALTER TABLE companies ADD COLUMN agency_locked INTEGER NOT NULL DEFAULT 0`);
      console.log('[db] Migration v_company_agency_lock: companies.agency_locked added');
    }
  } catch (err) {
    console.warn('[db] Migration v_company_agency_lock failed (non-fatal):', (err as Error).message);
  }

  // v_job_salary: the provider's stated pay, as one display-ready line. Only valig, harvestapi and
  // indeed return compensation at all; every other source leaves it NULL. Not backfillable — the
  // field is written when a posting is first stored, so existing rows stay NULL until re-fetched.
  try {
    const cols = db.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'salary')) {
      db.exec(`ALTER TABLE jobs ADD COLUMN salary TEXT`);
      console.log('[db] Migration v_job_salary: jobs.salary added');
    }
  } catch (err) {
    console.warn('[db] Migration v_job_salary failed (non-fatal):', (err as Error).message);
  }

  // v_company_key: canonicalize company-scoped keys to trim+lowercase and merge collisions,
  // so "Citi", "citi" and "Citi " share one record and one note per profile.
  // jobs.company and blacklisted_companies.company_name are left alone on purpose: job rows keep
  // their original display text, and blacklist matching already lowercases at compare time.
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_company_key'`).get();
    if (!done) {
      // Must stay identical to companyKey() in uiHelpers.ts (ASCII-only, matching SQL LOWER()).
      const key = (name: unknown) => String(name || '').trim().replace(/[A-Z]/g, (c) => c.toLowerCase());
      db.transaction(() => {
        // --- companies ---
        type CompanyRow = { company: string; logo_url: string | null; fetched_at: string; enriched_at: string | null };
        const cRows = db.prepare(`SELECT company, logo_url, fetched_at, enriched_at FROM companies`).all() as CompanyRow[];
        const cGroups = new Map<string, CompanyRow[]>();
        for (const row of cRows) {
          const k = key(row.company);
          if (!k) continue;
          const list = cGroups.get(k);
          if (list) list.push(row); else cGroups.set(k, [row]);
        }
        const cDel = db.prepare(`DELETE FROM companies WHERE company = ?`);
        const cUpd = db.prepare(`UPDATE companies SET company = ?, logo_url = ?, display_name = ? WHERE company = ?`);
        let cMerged = 0;
        for (const [k, list] of cGroups) {
          // Prefer an already-enriched row, then the most recently fetched one.
          const sorted = list.slice().sort((a, b) => {
            const ea = a.enriched_at ? 1 : 0, eb = b.enriched_at ? 1 : 0;
            if (ea !== eb) return eb - ea;
            return String(b.fetched_at || '').localeCompare(String(a.fetched_at || ''));
          });
          const winner = sorted[0];
          const logo = sorted.map((r) => r.logo_url).find((u) => u) ?? null;
          for (const loser of sorted.slice(1)) cDel.run(loser.company);
          cUpd.run(k, logo, winner.company, winner.company);
          if (list.length > 1) cMerged++;
        }

        // --- company_notes (per profile) ---
        type NoteRow = { id: number; profile_id: number; company: string; note: string; updated_at: string };
        const nRows = db.prepare(`SELECT id, profile_id, company, note, updated_at FROM company_notes`).all() as NoteRow[];
        const nGroups = new Map<string, NoteRow[]>();
        for (const row of nRows) {
          const k = key(row.company);
          if (!k) continue;
          // NUL separator, not a space: company keys contain spaces, so a space-joined
          // key would split back as "quik" instead of "quik hire staffing".
          const g = `${row.profile_id}\u0000${k}`;
          const list = nGroups.get(g);
          if (list) list.push(row); else nGroups.set(g, [row]);
        }
        const nDel = db.prepare(`DELETE FROM company_notes WHERE id = ?`);
        const nUpd = db.prepare(`UPDATE company_notes SET company = ?, note = ?, updated_at = ? WHERE id = ?`);
        let nMerged = 0;
        for (const [g, list] of nGroups) {
          const k = g.split('\u0000')[1];
          // Oldest first, so concatenation reads chronologically and the newest wins the timestamp.
          const sorted = list.slice().sort((a, b) => String(a.updated_at || '').localeCompare(String(b.updated_at || '')));
          const filled = sorted.filter((r) => String(r.note || '').trim());
          const winner = filled.length ? filled[filled.length - 1] : sorted[sorted.length - 1];
          const note = filled.map((r) => String(r.note).trim()).join('\n\n');
          for (const loser of sorted) if (loser.id !== winner.id) nDel.run(loser.id);
          nUpd.run(k, note, winner.updated_at, winner.id);
          if (list.length > 1) nMerged++;
        }

        db.exec(`INSERT INTO _migrations VALUES ('v_company_key')`);
        console.log(`[db] Migration v_company_key: keys lowercased (${cMerged} company merges, ${nMerged} note merges)`);
      });
    }
  } catch (err) {
    console.warn('[db] Migration v_company_key failed (non-fatal):', (err as Error).message);
  }

  // v8: seed default search group from settings row if groups table is empty
  try {
    const groupCount = (
      db.prepare('SELECT COUNT(*) as c FROM search_groups').get() as { c: number }
    ).c;
    if (groupCount === 0) {
      const settings = db
        .prepare('SELECT * FROM settings WHERE id = 1')
        .get() as SettingsRow | undefined;
      if (settings) {
        const now = new Date().toISOString();
        db.prepare(`
          INSERT INTO search_groups (locations, keywords, job_type, work_modes, ai_system_prompt, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          settings.search_locations,
          settings.search_keywords,
          settings.search_job_type,
          settings.search_work_modes,
          settings.ai_system_prompt,
          now,
          now,
        );
        console.log('[db] Migration applied: default search group seeded from settings.');
      }
    }
  } catch (err) {
    console.warn('[db] Migration (seed default group) failed (non-fatal):', (err as Error).message);
  }

  // vMT: split jobs into canonical jobs + per-user job_profile_states
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    const vmtDone = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'vMT_job_profile_states'`).get();
    if (!vmtDone) {
      db.transaction(() => {
        db.exec(`CREATE TABLE jobs_backup_vMT AS SELECT * FROM jobs`);
        db.exec(`CREATE TABLE IF NOT EXISTS job_profile_states (
          job_id              INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
          profile_id          INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
          group_id            INTEGER REFERENCES search_groups(id),
          fetched_at          TEXT    NOT NULL,
          ai_score            INTEGER NOT NULL DEFAULT 0,
          ai_verdict          TEXT    NOT NULL DEFAULT 'PENDING',
          original_ai_verdict TEXT,
          ai_rationale        TEXT,
          ai_summary          TEXT,
          rejection_category  TEXT,
          cv_assessment       TEXT,
          is_duplicate        INTEGER NOT NULL DEFAULT 0,
          duplicate_of_job_id INTEGER REFERENCES jobs(id),
          seen                INTEGER NOT NULL DEFAULT 0,
          seen_at             TEXT,
          applied             INTEGER NOT NULL DEFAULT 0,
          user_notes          TEXT,
          PRIMARY KEY (job_id, profile_id)
        )`);
        db.exec(`INSERT OR IGNORE INTO job_profile_states (
            job_id, profile_id, group_id, fetched_at,
            ai_score, ai_verdict, original_ai_verdict, ai_rationale, ai_summary,
            rejection_category, cv_assessment,
            is_duplicate, duplicate_of_job_id,
            seen, seen_at, applied, user_notes
          )
          SELECT
            id, profile_id, group_id, fetched_at,
            COALESCE(ai_score, 0),
            COALESCE(ai_verdict, 'PENDING'),
            original_ai_verdict, ai_rationale, ai_summary,
            rejection_category, cv_assessment,
            COALESCE(is_duplicate, 0), duplicate_of_job_id,
            COALESCE(seen, 0), seen_at,
            COALESCE(applied, 0), user_notes
          FROM jobs`);
        db.exec(`CREATE TABLE jobs_new (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          linkedin_job_id TEXT    NOT NULL,
          job_source      TEXT    NOT NULL DEFAULT 'LinkedIn',
          provider        TEXT    NOT NULL DEFAULT 'harvestapi',
          title           TEXT    NOT NULL,
          company         TEXT    NOT NULL,
          location        TEXT,
          work_mode       TEXT,
          description     TEXT    NOT NULL,
          url             TEXT,
          apply_url       TEXT,
          posted_date     TEXT,
          country         TEXT,
          fetched_at      TEXT    NOT NULL
        )`);
        db.exec(`INSERT INTO jobs_new
          SELECT id, linkedin_job_id, job_source, provider,
                 title, company, location, work_mode, description,
                 url, apply_url, posted_date, country, fetched_at
          FROM jobs`);
        db.exec(`DROP TABLE jobs`);
        db.exec(`ALTER TABLE jobs_new RENAME TO jobs`);
        db.exec(`CREATE UNIQUE INDEX idx_jobs_source_job_id ON jobs(linkedin_job_id, job_source)`);
        db.exec(`CREATE INDEX idx_jobs_company ON jobs(company)`);
        db.exec(`CREATE INDEX idx_jobs_fetched_at ON jobs(fetched_at)`);
        db.exec(`INSERT INTO _migrations VALUES ('vMT_job_profile_states')`);
      });
      console.log('[db] Migration vMT_job_profile_states: jobs split into canonical + job_profile_states');
    }
  } catch (err) {
    console.warn('[db] Migration vMT_job_profile_states failed:', (err as Error).message);
  }

  // v_rjl_job_source: add job_source to run_job_logs so the JOIN in reports can be source-scoped
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_rjl_job_source'`).get();
    if (!done) {
      const cols = (db.prepare(`PRAGMA table_info(run_job_logs)`).all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('job_source'))
        db.exec(`ALTER TABLE run_job_logs ADD COLUMN job_source TEXT NOT NULL DEFAULT 'LinkedIn'`);
      db.exec(`INSERT INTO _migrations VALUES ('v_rjl_job_source')`);
      console.log('[db] Migration v_rjl_job_source: job_source added to run_job_logs');
    }
  } catch (err) {
    console.warn('[db] Migration v_rjl_job_source failed (non-fatal):', (err as Error).message);
  }

  // v_rjl_job_source_backfill: correct job_source for existing Ashby/Greenhouse run log rows
  // that were inserted after the column was added with DEFAULT 'LinkedIn'.
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_rjl_job_source_backfill'`).get();
    if (!done) {
      db.exec(`
        UPDATE run_job_logs
        SET job_source = (
          SELECT COALESCE(sr.job_source, 'LinkedIn')
          FROM search_runs sr
          WHERE sr.id = run_job_logs.run_id
        )
        WHERE job_source = 'LinkedIn'
          AND EXISTS (
            SELECT 1 FROM search_runs sr
            WHERE sr.id = run_job_logs.run_id
              AND sr.job_source IS NOT NULL
              AND sr.job_source != 'LinkedIn'
          )
      `);
      db.exec(`INSERT INTO _migrations VALUES ('v_rjl_job_source_backfill')`);
      console.log('[db] Migration v_rjl_job_source_backfill: corrected job_source for ATS run log rows');
    }
  } catch (err) {
    console.warn('[db] Migration v_rjl_job_source_backfill failed (non-fatal):', (err as Error).message);
  }

  // v_description_split: move heavy descriptions out of canonical jobs and drop
  // unclaimed ATS pool descriptions.
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    db.exec(`CREATE TABLE IF NOT EXISTS job_descriptions (
      job_id           INTEGER PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
      description_text TEXT    NOT NULL,
      updated_at       TEXT    NOT NULL
    )`);

    const cols = db.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'ats_slug')) {
      db.exec(`ALTER TABLE jobs ADD COLUMN ats_slug TEXT`);
      console.log('[db] Migration v_description_split: jobs.ats_slug column added');
    }

    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_description_split'`).get();
    if (!done) {
      db.transaction(() => {
        db.exec(`
          INSERT OR REPLACE INTO job_descriptions (job_id, description_text, updated_at)
          SELECT id, description, COALESCE(fetched_at, datetime('now'))
          FROM jobs
          WHERE description IS NOT NULL AND description != ''
        `);
        db.exec(`UPDATE jobs SET description = '' WHERE description != ''`);
        db.exec(`
          UPDATE jobs
          SET ats_slug = substr(
            replace(url, 'https://jobs.ashbyhq.com/', ''),
            1,
            instr(replace(url, 'https://jobs.ashbyhq.com/', ''), '/') - 1
          )
          WHERE job_source = 'Ashby'
            AND (ats_slug IS NULL OR ats_slug = '')
            AND url LIKE 'https://jobs.ashbyhq.com/%/%'
        `);
        db.exec(`
          UPDATE jobs
          SET ats_slug = substr(
            replace(url, 'https://boards.greenhouse.io/', ''),
            1,
            instr(replace(url, 'https://boards.greenhouse.io/', ''), '/') - 1
          )
          WHERE job_source = 'Greenhouse'
            AND (ats_slug IS NULL OR ats_slug = '')
            AND url LIKE 'https://boards.greenhouse.io/%/%'
        `);
        db.exec(`
          UPDATE jobs
          SET ats_slug = substr(
            replace(url, 'https://job-boards.greenhouse.io/', ''),
            1,
            instr(replace(url, 'https://job-boards.greenhouse.io/', ''), '/') - 1
          )
          WHERE job_source = 'Greenhouse'
            AND (ats_slug IS NULL OR ats_slug = '')
            AND url LIKE 'https://job-boards.greenhouse.io/%/%'
        `);
        db.exec(`
          DELETE FROM job_descriptions
          WHERE job_id IN (
            SELECT id FROM jobs
            WHERE job_source IN ('Greenhouse', 'Ashby')
              AND ats_slug IS NOT NULL
              AND id NOT IN (SELECT job_id FROM job_profile_states)
          )
        `);
        db.exec(`INSERT INTO _migrations VALUES ('v_description_split')`);
      });
      console.log('[db] Migration v_description_split: descriptions split and unclaimed ATS text cleared');
    }
  } catch (err) {
    console.warn('[db] Migration v_description_split failed (non-fatal):', (err as Error).message);
  }

  // v_gh_unescape: Greenhouse descriptions were stored HTML-escaped ("&lt;p&gt;"),
  // which rendered as literal tag text. Decode them in place ("&amp;" last).
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_gh_unescape'`).get();
    if (!done) {
      const decode = (col: string) => `
        replace(replace(replace(replace(replace(${col},
          '&lt;', '<'), '&gt;', '>'), '&quot;', '"'), '&#39;', ''''), '&amp;', '&')
      `;
      db.transaction(() => {
        db.exec(`
          UPDATE job_descriptions
          SET description_text = ${decode('description_text')}
          WHERE description_text LIKE '%&lt;%'
            AND job_id IN (SELECT id FROM jobs WHERE job_source = 'Greenhouse')
        `);
        db.exec(`
          UPDATE jobs
          SET description = ${decode('description')}
          WHERE job_source = 'Greenhouse' AND description LIKE '%&lt;%'
        `);
        db.exec(`INSERT INTO _migrations VALUES ('v_gh_unescape')`);
      });
      console.log('[db] Migration v_gh_unescape: Greenhouse descriptions unescaped');
    }
  } catch (err) {
    console.warn('[db] Migration v_gh_unescape failed (non-fatal):', (err as Error).message);
  }

  // v_session_id: add session_id to search_runs to group provider runs from the same trigger
  try {
    const cols = db.prepare(`PRAGMA table_info(search_runs)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'session_id')) {
      db.exec(`ALTER TABLE search_runs ADD COLUMN session_id TEXT`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_runs_session ON search_runs(session_id)`);
      console.log('[db] Migration v_session_id: search_runs.session_id added');
    }
  } catch (err) {
    console.warn('[db] Migration v_session_id failed (non-fatal):', (err as Error).message);
  }

  // v_schedule_active: track whether a user's cron is currently running so it survives restarts
  try {
    const cols = db.prepare(`PRAGMA table_info(settings)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'schedule_active')) {
      db.exec(`ALTER TABLE settings ADD COLUMN schedule_active INTEGER NOT NULL DEFAULT 0`);
      console.log('[db] Migration v_schedule_active: settings.schedule_active added');
    }
  } catch (err) {
    console.warn('[db] Migration v_schedule_active failed (non-fatal):', (err as Error).message);
  }

  // v_app_url: deployment base URL stored in admin settings for use in email links
  try {
    const cols = db.prepare(`PRAGMA table_info(settings)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'app_url')) {
      db.exec(`ALTER TABLE settings ADD COLUMN app_url TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration v_app_url: settings.app_url column added');
    }
  } catch (err) {
    console.warn('[db] Migration v_app_url failed (non-fatal):', (err as Error).message);
  }

  // v_telegram: Telegram as a job source — raw posts table, channel allowlist, settings columns
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS telegram_posts (
        id                  INTEGER PRIMARY KEY AUTOINCREMENT,
        channel_username    TEXT NOT NULL,
        post_id             TEXT NOT NULL,
        post_url            TEXT NOT NULL,
        published_at        TEXT,
        text                TEXT,
        links               TEXT,
        text_hash           TEXT NOT NULL,
        links_hash          TEXT,
        post_hash           TEXT NOT NULL,
        canonical_link_hash TEXT,
        is_repost_of        INTEGER,
        extracted_hash      TEXT,
        first_seen_at       TEXT NOT NULL DEFAULT (datetime('now')),
        last_seen_at        TEXT NOT NULL DEFAULT (datetime('now')),
        edited_at           TEXT,
        UNIQUE(channel_username, post_id)
      );
      CREATE INDEX IF NOT EXISTS idx_tg_posts_canon ON telegram_posts(canonical_link_hash);
      CREATE INDEX IF NOT EXISTS idx_tg_posts_pub   ON telegram_posts(published_at);

      CREATE TABLE IF NOT EXISTS telegram_channels (
        channel_username TEXT PRIMARY KEY,
        added_at         TEXT NOT NULL DEFAULT (datetime('now')),
        is_active        INTEGER NOT NULL DEFAULT 1
      );
    `);
    const cols = db.prepare(`PRAGMA table_info(settings)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'telegram_ingest_enabled')) {
      db.exec(`ALTER TABLE settings ADD COLUMN telegram_ingest_enabled INTEGER NOT NULL DEFAULT 0`);
      console.log('[db] Migration v_telegram: settings.telegram_ingest_enabled added');
    }
    if (!cols.some((c) => c.name === 'telegram_extract_prompt')) {
      db.exec(`ALTER TABLE settings ADD COLUMN telegram_extract_prompt TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration v_telegram: settings.telegram_extract_prompt added');
    }
  } catch (err) {
    console.warn('[db] Migration v_telegram failed (non-fatal):', (err as Error).message);
  }

  // v_telegram_prompt_seed: seed the default extraction prompt for the admin profile if blank
  try {
    const TELEGRAM_DEFAULT_PROMPT = `Extract job openings from this Telegram post. Return jobs: [] for ads, news, or posts with no vacancy.

One object per job. Fields:
- title: job title in English — translate it if the post is written in another language. Skip the job if absent.
- company: real employer named in the text (not the channel). Keep it exactly as written in the post — do not translate or transliterate it. null if missing.
- location: in English — translate it if written in another language (e.g. "Berlin", "Remote"). null if not mentioned.
- applyUrl: best available link — prefer an application/careers page, then a t.me post, then a recruiter contact. Capture as-is. null if none.

The full post text is stored as the job description — do not repeat or summarise it.`;

    const adminProfile = db.prepare(`SELECT id FROM profiles WHERE is_admin = 1 LIMIT 1`).get() as { id: number } | undefined;
    if (adminProfile) {
      db.prepare(`
        UPDATE settings SET telegram_extract_prompt = ?
        WHERE profile_id = ? AND (telegram_extract_prompt IS NULL OR telegram_extract_prompt = '')
      `).run(TELEGRAM_DEFAULT_PROMPT, adminProfile.id);
      console.log('[db] Migration v_telegram_prompt_seed: default extraction prompt seeded for admin');
    }
  } catch (err) {
    console.warn('[db] Migration v_telegram_prompt_seed failed (non-fatal):', (err as Error).message);
  }

  // v_telegram_workmode_fix: work mode is now its own extracted field, so (1) reseed
  // the editable prompt (the old default told the LLM to store "Remote" as a location,
  // which then geocoded to a real place and dropped remote jobs), and (2) clean the
  // poisoned location→country cache + rescue the Telegram jobs it mislabeled.
  try {
    const NEW_EDITABLE_PROMPT = `Extract job openings from this Telegram post. Return jobs: [] for ads, news, or posts with no vacancy.`;
    const OLD_BUGGY_PROMPT = `Extract job openings from this Telegram post. Return jobs: [] for ads, news, or posts with no vacancy.

One object per job. Fields:
- title: job title in English — translate it if the post is written in another language. Skip the job if absent.
- company: real employer named in the text (not the channel). Keep it exactly as written in the post — do not translate or transliterate it. null if missing.
- location: in English — translate it if written in another language (e.g. "Berlin", "Remote"). null if not mentioned.
- applyUrl: best available link — prefer an application/careers page, then a t.me post, then a recruiter contact. Capture as-is. null if none.

The full post text is stored as the job description — do not repeat or summarise it.`;

    const adminProfile = db.prepare(`SELECT id FROM profiles WHERE is_admin = 1 LIMIT 1`).get() as { id: number } | undefined;
    if (adminProfile) {
      // Only reseed a blank prompt or the untouched old default — never clobber a customised one.
      db.prepare(`
        UPDATE settings SET telegram_extract_prompt = ?
        WHERE profile_id = ? AND (telegram_extract_prompt IS NULL OR telegram_extract_prompt = '' OR telegram_extract_prompt = ?)
      `).run(NEW_EDITABLE_PROMPT, adminProfile.id, OLD_BUGGY_PROMPT);
    }

    // Work-mode words that wrongly geocoded to real places (e.g. "Remote" → USA).
    const POISON = ['remote', 'hybrid', 'onsite', 'on-site', 'wfh', 'virtual', 'work from home'];
    const ph = POISON.map(() => '?').join(',');
    db.prepare(`DELETE FROM location_country WHERE LOWER(location) IN (${ph})`).run(...POISON);
    // Rescue Telegram jobs whose whole location was a work-mode word: clear the wrong
    // country + derived rows so they resolve as unknown (and reach the scorer) next run.
    db.prepare(`DELETE FROM job_countries WHERE job_id IN (SELECT id FROM jobs WHERE job_source = 'Telegram' AND LOWER(location) IN (${ph}))`).run(...POISON);
    db.prepare(`DELETE FROM job_locations WHERE job_id IN (SELECT id FROM jobs WHERE job_source = 'Telegram' AND LOWER(location) IN (${ph}))`).run(...POISON);
    db.prepare(`UPDATE jobs SET country = NULL WHERE job_source = 'Telegram' AND LOWER(location) IN (${ph})`).run(...POISON);
    console.log('[db] Migration v_telegram_workmode_fix: prompt reseeded + poisoned location cache cleaned');
  } catch (err) {
    console.warn('[db] Migration v_telegram_workmode_fix failed (non-fatal):', (err as Error).message);
  }

  // v_job_type_multi: Job Type becomes a multi-select. Add jobs.employment_type (Ashby-only,
  // nullable) and convert legacy single-string search_groups.job_type into a JSON-array form.
  try {
    const jobCols = db.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>;
    if (!jobCols.some((c) => c.name === 'employment_type')) {
      db.exec(`ALTER TABLE jobs ADD COLUMN employment_type TEXT`);
      console.log('[db] Migration v_job_type_multi: jobs.employment_type added');
    }
    // Convert legacy single values → JSON arrays (idempotent: skip rows already in array form).
    db.prepare(`UPDATE search_groups SET job_type = '["fulltime"]'  WHERE job_type = 'fullTime'`).run();
    db.prepare(`UPDATE search_groups SET job_type = '["parttime"]'  WHERE job_type = 'partTime'`).run();
    db.prepare(`UPDATE search_groups SET job_type = '["fixedterm"]' WHERE job_type = 'contract'`).run();
    db.prepare(`UPDATE search_groups SET job_type = '[]'            WHERE COALESCE(job_type, '') = ''`).run();
    db.prepare(`UPDATE search_groups SET job_type = '["fulltime"]'  WHERE job_type NOT LIKE '[%'`).run();
    console.log('[db] Migration v_job_type_multi: search_groups.job_type converted to JSON array');
  } catch (err) {
    console.warn('[db] Migration v_job_type_multi failed (non-fatal):', (err as Error).message);
  }

  // v_telegram_runs: persist per-ingest run stats for the admin "last ingest" display
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS telegram_ingest_runs (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at   TEXT NOT NULL,
        channels     INTEGER NOT NULL,
        posts        INTEGER NOT NULL,
        inserted     INTEGER NOT NULL,
        edited       INTEGER NOT NULL,
        jobs_created INTEGER NOT NULL,
        duration_ms  INTEGER NOT NULL
      );
    `);
  } catch (err) {
    console.warn('[db] Migration v_telegram_runs failed (non-fatal):', (err as Error).message);
  }

  // v_ats_pool_last_fetch: track last pool fetch timestamp per source for the admin display
  try {
    const cols = (db.prepare(`PRAGMA table_info(settings)`).all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes('ats_pool_gh_last_fetch'))
      db.exec(`ALTER TABLE settings ADD COLUMN ats_pool_gh_last_fetch TEXT`);
    if (!cols.includes('ats_pool_ashby_last_fetch'))
      db.exec(`ALTER TABLE settings ADD COLUMN ats_pool_ashby_last_fetch TEXT`);
  } catch (err) {
    console.warn('[db] Migration v_ats_pool_last_fetch failed (non-fatal):', (err as Error).message);
  }

  // v_ats_pool_lever: add Lever pool toggle + last-fetch columns
  try {
    const cols = (db.prepare(`PRAGMA table_info(settings)`).all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes('ats_pool_lever_enabled'))
      db.exec(`ALTER TABLE settings ADD COLUMN ats_pool_lever_enabled INTEGER NOT NULL DEFAULT 0`);
    if (!cols.includes('ats_pool_lever_last_fetch'))
      db.exec(`ALTER TABLE settings ADD COLUMN ats_pool_lever_last_fetch TEXT`);
  } catch (err) {
    console.warn('[db] Migration v_ats_pool_lever failed (non-fatal):', (err as Error).message);
  }

  // v_mc_regions_seed: seed DACH region members (EMEA/EU/EEA start empty — admin populates via UI)
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_mc_regions_seed'`).get();
    if (!done) {
      const now = new Date().toISOString();
      const insertRegion = db.prepare<unknown>(`INSERT OR IGNORE INTO region_definitions (name, country, is_active, updated_at) VALUES (?, ?, 1, ?)`);
      insertRegion.run('DACH', 'germany', now);
      insertRegion.run('DACH', 'austria', now);
      insertRegion.run('DACH', 'switzerland', now);
      db.exec(`INSERT INTO _migrations VALUES ('v_mc_regions_seed')`);
      console.log('[db] Migration v_mc_regions_seed: DACH members seeded');
    }
  } catch (err) {
    console.warn('[db] Migration v_mc_regions_seed failed (non-fatal):', (err as Error).message);
  }

  // v_mc_tables: multi-country support — job_postings, job_locations, job_countries, region_definitions
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_mc_tables'`).get();
    if (!done) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS job_postings (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          job_id          INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
          job_source      TEXT    NOT NULL,
          posting_job_id  TEXT    NOT NULL,
          url             TEXT,
          apply_url       TEXT,
          location        TEXT,
          created_at      TEXT    NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_job_postings_source_id ON job_postings(job_source, posting_job_id);
        CREATE INDEX IF NOT EXISTS idx_job_postings_job_id    ON job_postings(job_id);
        CREATE INDEX IF NOT EXISTS idx_job_postings_url       ON job_postings(url);
        CREATE INDEX IF NOT EXISTS idx_job_postings_apply_url ON job_postings(apply_url);

        CREATE TABLE IF NOT EXISTS job_locations (
          job_id  INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
          label   TEXT    NOT NULL,
          PRIMARY KEY (job_id, label)
        );
        CREATE INDEX IF NOT EXISTS idx_job_locations_job_id ON job_locations(job_id);

        CREATE TABLE IF NOT EXISTS job_countries (
          job_id  INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
          country TEXT    NOT NULL,
          PRIMARY KEY (job_id, country)
        );
        CREATE INDEX IF NOT EXISTS idx_job_countries_country ON job_countries(country, job_id);

        CREATE TABLE IF NOT EXISTS region_definitions (
          name       TEXT    NOT NULL,
          country    TEXT    NOT NULL,
          is_active  INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT    NOT NULL,
          PRIMARY KEY (name, country)
        );
        CREATE INDEX IF NOT EXISTS idx_region_definitions_name ON region_definitions(name);
      `);
      db.exec(`INSERT INTO _migrations VALUES ('v_mc_tables')`);
      console.log('[db] Migration v_mc_tables: job_postings, job_locations, job_countries, region_definitions created');
    }
  } catch (err) {
    console.warn('[db] Migration v_mc_tables failed (non-fatal):', (err as Error).message);
  }

  // mc_backfill_v1: populate job_postings/job_locations/job_countries from existing data
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'mc_backfill_v1'`).get();
    if (!done) {
      // Safety backup (idempotent — skipped if already exists)
      const backupExists = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='jobs_backup_mc'`).get();
      if (!backupExists) {
        db.exec(`CREATE TABLE IF NOT EXISTS jobs_backup_mc AS SELECT * FROM jobs`);
        db.prepare(`INSERT OR IGNORE INTO _migrations VALUES (?)`).run(`mc_backfill_backup_at=${new Date().toISOString()}`);
        console.log('[db] mc_backfill_v1: jobs_backup_mc created');
      }

      const BATCH = 2000;

      // Phase 1: job_postings for processed jobs only (scored jobs + their duplicates,
      // i.e. rows present in job_profile_states). Unscored pool candidates are skipped —
      // a posting means "processed by the runner", and giving the pool one would make
      // filterNewJobs treat it as already-seen and never score it.
      const selectPostingBatch = db.prepare<{
        id: number; job_source: string; linkedin_job_id: string;
        url: string | null; apply_url: string | null; location: string | null; fetched_at: string;
      }>(`SELECT id, job_source, linkedin_job_id, url, apply_url, location, fetched_at
          FROM jobs j WHERE j.id > ?
            AND EXISTS (SELECT 1 FROM job_profile_states jps WHERE jps.job_id = j.id)
          ORDER BY j.id ASC LIMIT ${BATCH}`);
      const insertPosting = db.prepare<unknown>(
        `INSERT OR IGNORE INTO job_postings (job_id, job_source, posting_job_id, url, apply_url, location, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      let lastId = 0;
      let totalPostings = 0;
      while (true) {
        const rows = selectPostingBatch.all(lastId);
        if (rows.length === 0) break;
        db.transaction(() => {
          for (const r of rows) insertPosting.run(r.id, r.job_source, r.linkedin_job_id, r.url, r.apply_url, r.location, r.fetched_at);
        });
        totalPostings += rows.length;
        lastId = rows[rows.length - 1].id;
        console.log(`[db] mc_backfill_v1: job_postings ${totalPostings} done, last_id=${lastId}`);
        db.exec(`PRAGMA wal_checkpoint(PASSIVE)`);
        if (rows.length < BATCH) break;
      }

      // Phase 2: job_locations + job_countries for visible non-duplicate jobs only
      const selectLocBatch = db.prepare<{ id: number; country: string }>(
        `SELECT j.id, j.country FROM jobs j
         WHERE j.country IS NOT NULL AND j.country != ''
           AND j.id > ?
           AND EXISTS (SELECT 1 FROM job_profile_states jps WHERE jps.job_id = j.id AND jps.is_duplicate = 0)
         ORDER BY j.id ASC LIMIT ${BATCH}`,
      );
      const insertLoc = db.prepare<unknown>(`INSERT OR IGNORE INTO job_locations (job_id, label) VALUES (?, ?)`);
      const checkRegion = db.prepare<{ c: number }>(
        `SELECT COUNT(*) as c FROM region_definitions WHERE name = ? COLLATE NOCASE AND is_active = 1`,
      );
      const insertCountryDirect = db.prepare<unknown>(
        `INSERT OR IGNORE INTO job_countries (job_id, country) VALUES (?, LOWER(?))`,
      );
      const insertCountryRegion = db.prepare<unknown>(
        `INSERT OR IGNORE INTO job_countries (job_id, country)
         SELECT ?, rd.country FROM region_definitions rd
         WHERE rd.name = ? COLLATE NOCASE AND rd.is_active = 1`,
      );

      lastId = 0;
      let totalLocs = 0;
      while (true) {
        const rows = selectLocBatch.all(lastId);
        if (rows.length === 0) break;
        db.transaction(() => {
          for (const r of rows) {
            insertLoc.run(r.id, r.country);
            const regionRow = checkRegion.get(r.country);
            if (regionRow && regionRow.c > 0) {
              insertCountryRegion.run(r.id, r.country);
            } else {
              insertCountryDirect.run(r.id, r.country);
            }
          }
        });
        totalLocs += rows.length;
        lastId = rows[rows.length - 1].id;
        console.log(`[db] mc_backfill_v1: job_locations/countries ${totalLocs} done, last_id=${lastId}`);
        db.exec(`PRAGMA wal_checkpoint(PASSIVE)`);
        if (rows.length < BATCH) break;
      }

      db.exec(`INSERT INTO _migrations VALUES ('mc_backfill_v1')`);
      console.log(`[db] mc_backfill_v1: complete (${totalPostings} postings, ${totalLocs} location rows)`);
    }
  } catch (err) {
    console.warn('[db] Migration mc_backfill_v1 failed (non-fatal):', (err as Error).message);
  }

  // mc_backfill_cleanup: drop backup + VACUUM after ~2 days (self-cleaning)
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    const cleanDone = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'mc_backfill_cleanup'`).get();
    if (!cleanDone) {
      const backupExists = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='jobs_backup_mc'`).get();
      if (backupExists) {
        const tsRow = db.prepare<{ name: string }>(`SELECT name FROM _migrations WHERE name LIKE 'mc_backfill_backup_at=%' LIMIT 1`).get();
        if (tsRow) {
          const ts = tsRow.name.replace('mc_backfill_backup_at=', '');
          const ageMs = Date.now() - new Date(ts).getTime();
          if (ageMs >= 2 * 24 * 60 * 60 * 1000) {
            db.exec(`DROP TABLE IF EXISTS jobs_backup_mc`);
            db.exec(`VACUUM`);
            db.exec(`INSERT INTO _migrations VALUES ('mc_backfill_cleanup')`);
            console.log('[db] mc_backfill_cleanup: backup dropped and VACUUM done');
          }
        }
      } else {
        db.exec(`INSERT OR IGNORE INTO _migrations VALUES ('mc_backfill_cleanup')`);
      }
    }
  } catch (err) {
    console.warn('[db] Migration mc_backfill_cleanup failed (non-fatal):', (err as Error).message);
  }

  // v_country_synonyms: admin-editable lowercase synonyms/folds → canonical country.
  // Seeded with the aliases previously hardcoded in COUNTRY_NAMES, plus Guam/Puerto Rico
  // folded into the United States. Canonical names match countries.json spellings.
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_country_synonyms'`).get();
    if (!done) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS country_synonyms (
          synonym TEXT PRIMARY KEY,
          country TEXT NOT NULL
        );
      `);
      const seed: Array<[string, string]> = [
        ['czech republic', 'Czechia'],
        ['congo', 'Republic of the Congo'],
        ['turkiye', 'Turkey'],
        ['uae', 'United Arab Emirates'],
        ['dubai', 'United Arab Emirates'],
        ['abu dhabi', 'United Arab Emirates'],
        ['usa', 'United States'],
        ['united states of america', 'United States'],
        ['uk', 'United Kingdom'],
        ['guam', 'United States'],
        ['puerto rico', 'United States'],
      ];
      const ins = db.prepare(`INSERT OR IGNORE INTO country_synonyms (synonym, country) VALUES (?, ?)`);
      for (const [synonym, country] of seed) ins.run(synonym, country);
      db.exec(`INSERT INTO _migrations VALUES ('v_country_synonyms')`);
      console.log('[db] Migration v_country_synonyms: country_synonyms table created + seeded');
    }
  } catch (err) {
    console.warn('[db] Migration v_country_synonyms failed (non-fatal):', (err as Error).message);
  }

  // v_region_aliases: alias → canonical region name (lowercase keys), admin-editable.
  // Lets several spellings share one member list (EU / European Union). The base
  // schema also creates this; the migration covers already-migrated DBs.
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_region_aliases'`).get();
    if (!done) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS region_aliases (
          alias       TEXT PRIMARY KEY,
          region_name TEXT NOT NULL,
          updated_at  TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_region_aliases_region ON region_aliases(region_name);
      `);
      db.exec(`INSERT INTO _migrations VALUES ('v_region_aliases')`);
      console.log('[db] Migration v_region_aliases: region_aliases table created');
    }
  } catch (err) {
    console.warn('[db] Migration v_region_aliases failed (non-fatal):', (err as Error).message);
  }

  // v_seed_geo_into_db: move the previously-hardcoded GEO_ALIASES/HARDCODED maps
  // out of locationNormalizer.ts and into the DB so they are admin-editable.
  //  - country aliases + metro areas → country_synonyms (resolved via lookupCountry)
  //  - macro-regions / region labels → region_aliases (canonical region created;
  //    members start empty except DACH, already seeded by v_mc_regions_seed)
  // EU/EEA fold their long spellings ("European Union"/"European Economic Area")
  // as aliases of one canonical region. INSERT OR IGNORE keeps re-runs and overlaps
  // with v_country_synonyms / v_mc_regions_seed safe.
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_seed_geo_into_db'`).get();
    if (!done) {
      const now = new Date().toISOString();

      // Country aliases + metro areas (string → canonical country)
      const countrySeed: Array<[string, string]> = [
        ['us', 'United States'], ['usa', 'United States'],
        ['u.s.', 'United States'], ['u.s.a.', 'United States'],
        ['uk', 'United Kingdom'], ['u.k.', 'United Kingdom'],
        ['britain', 'United Kingdom'], ['england', 'United Kingdom'],
        ['uae', 'United Arab Emirates'],
        ['greater alicante area', 'Spain'],
        ['greater barcelona metropolitan area', 'Spain'],
        ['greater bilbao metropolitan area', 'Spain'],
        ['greater madrid metropolitan area', 'Spain'],
        ['greater málaga metropolitan area', 'Spain'],
        ['greater orense area', 'Spain'],
        ['greater santander metropolitan area', 'Spain'],
        ['greater san sebastian area', 'Spain'],
        ['greater cádiz metropolitan area', 'Spain'],
        ['greater munich metropolitan area', 'Germany'],
        ['greater hamburg area', 'Germany'],
        ['greater dusseldorf area', 'Germany'],
        ['frankfurt rhine-main metropolitan area', 'Germany'],
        ['berlin metropolitan area', 'Germany'],
        ['berlin area', 'Germany'],
        ['greater paris metropolitan region', 'France'],
        ['greater marseille metropolitan area', 'France'],
        ['greater chicago area', 'United States'],
        ['greater houston', 'United States'],
        ['greater philadelphia', 'United States'],
        ['dallas-fort worth metroplex', 'United States'],
        ['greater hyderabad area', 'India'],
        ['greater johor bahru', 'Malaysia'],
        ['greater kempten area', 'Germany'],
        ['amsterdam area', 'Netherlands'],
        ['the randstad, netherlands', 'Netherlands'],
      ];
      const insSyn = db.prepare(`INSERT OR IGNORE INTO country_synonyms (synonym, country) VALUES (?, ?)`);

      // Region aliases (string → canonical region name). The canonical region is
      // listable/resolvable via its alias rows even with no members.
      const regionSeed: Array<[string, string]> = [
        ['eu', 'EU'], ['european union', 'EU'],
        ['eea', 'EEA'], ['european economic area', 'EEA'],
        ['emea', 'EMEA'], ['apac', 'APAC'], ['latam', 'LATAM'],
        ['europe', 'Europe'], ['africa', 'Africa'],
        ['americas', 'Americas'],
        ['north america', 'North America'], ['south america', 'South America'],
        ['dach', 'DACH'],
      ];
      const insAlias = db.prepare(`INSERT OR IGNORE INTO region_aliases (alias, region_name, updated_at) VALUES (?, ?, ?)`);

      db.transaction(() => {
        for (const [syn, country] of countrySeed) insSyn.run(syn, country);
        for (const [alias, region] of regionSeed) insAlias.run(alias, region, now);
      });
      db.exec(`INSERT INTO _migrations VALUES ('v_seed_geo_into_db')`);
      console.log('[db] Migration v_seed_geo_into_db: GEO/HARDCODED seeds moved into country_synonyms + region_aliases');
    }
  } catch (err) {
    console.warn('[db] Migration v_seed_geo_into_db failed (non-fatal):', (err as Error).message);
  }

  // v_region_label_backfill: historical job_locations rows hold the standalone
  // labels "European Union"/"European Economic Area" that are now aliases of the
  // canonical regions EU/EEA. Rewrite them to the canonical name so a region never
  // appears under two names. job_countries is unaffected (both old and new labels
  // expand to the same empty member set — EU/EEA have no members), so no re-derive
  // is needed here. OR IGNORE + a follow-up DELETE collapse any (canonical, alias)
  // pair already present on the same job.
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_region_label_backfill'`).get();
    if (!done) {
      const renames: Array<[string, string]> = [
        ['european union', 'EU'],
        ['european economic area', 'EEA'],
      ];
      db.transaction(() => {
        for (const [alias, canonical] of renames) {
          db.prepare(`UPDATE OR IGNORE job_locations SET label = ? WHERE LOWER(label) = ?`).run(canonical, alias);
          db.prepare(`DELETE FROM job_locations WHERE LOWER(label) = ?`).run(alias);
        }
      });
      db.exec(`INSERT INTO _migrations VALUES ('v_region_label_backfill')`);
      console.log('[db] Migration v_region_label_backfill: alias labels rewritten to canonical region names');
    }
  } catch (err) {
    console.warn('[db] Migration v_region_label_backfill failed (non-fatal):', (err as Error).message);
  }

  // v_unfold_territory_synonyms: countries.json is the immutable source of truth, so a
  // synonym must never use a country's own name as its key (that folds/removes the country).
  // The original seed folded Guam and Puerto Rico into the United States — un-fold them so
  // they are their own countries again, then re-derive any jobs that were tagged with those
  // labels (self-contained region-expand-else-country pattern; no synonym lookup needed).
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_unfold_territory_synonyms'`).get();
    if (!done) {
      const affected = db.prepare<{ job_id: number }>(
        `SELECT DISTINCT job_id FROM job_locations WHERE LOWER(label) IN ('guam', 'puerto rico')`,
      ).all().map((r) => r.job_id);
      db.prepare(`DELETE FROM country_synonyms WHERE LOWER(synonym) IN ('guam', 'puerto rico')`).run();

      if (affected.length > 0) {
        const checkRegion = db.prepare<{ c: number }>(
          `SELECT COUNT(*) as c FROM region_definitions WHERE name = ? COLLATE NOCASE AND is_active = 1`,
        );
        const insCountry = db.prepare<unknown>(`INSERT OR IGNORE INTO job_countries (job_id, country) VALUES (?, LOWER(?))`);
        const insRegion  = db.prepare<unknown>(
          `INSERT OR IGNORE INTO job_countries (job_id, country)
           SELECT ?, rd.country FROM region_definitions rd WHERE rd.name = ? COLLATE NOCASE AND rd.is_active = 1`,
        );
        db.transaction(() => {
          for (const jobId of affected) {
            const labels = db.prepare<{ label: string }>(`SELECT label FROM job_locations WHERE job_id = ?`).all(jobId);
            db.prepare(`DELETE FROM job_countries WHERE job_id = ?`).run(jobId);
            for (const { label } of labels) {
              const r = checkRegion.get(label) as { c: number } | undefined;
              if (r && r.c > 0) insRegion.run(jobId, label);
              else insCountry.run(jobId, label);
            }
          }
        });
      }
      db.exec(`INSERT INTO _migrations VALUES ('v_unfold_territory_synonyms')`);
      console.log(`[db] Migration v_unfold_territory_synonyms: un-folded Guam/Puerto Rico; re-derived ${affected.length} job(s)`);
    }
  } catch (err) {
    console.warn('[db] Migration v_unfold_territory_synonyms failed (non-fatal):', (err as Error).message);
  }

  // v_seed_macro_regions: populate the macro-regions with member countries (admin-approved
  // composition). Member names must match countries.json exactly (lowercased on insert).
  // Recreates Europe/MENA/CIS/Worldwide (new or previously deleted) and fills the rest +
  // EEA/APAC. Overlap between regions is expected (e.g. CIS members also in EMEA). Existing
  // jobs tagged with these regions are re-derived so their job_countries expand.
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_seed_macro_regions'`).get();
    if (!done) {
      const uniq = (...xs: string[][]): string[] => [...new Set(xs.flat())];

      const EU = ['Austria', 'Belgium', 'Bulgaria', 'Croatia', 'Cyprus', 'Czechia', 'Denmark', 'Estonia', 'Finland', 'France', 'Germany', 'Greece', 'Hungary', 'Ireland', 'Italy', 'Latvia', 'Lithuania', 'Luxembourg', 'Malta', 'Netherlands', 'Poland', 'Portugal', 'Romania', 'Slovakia', 'Slovenia', 'Spain', 'Sweden'];
      const EEA = uniq(EU, ['Iceland', 'Liechtenstein', 'Norway']);
      const EUROPE = ['Albania', 'Andorra', 'Austria', 'Belarus', 'Belgium', 'Bosnia and Herzegovina', 'Bulgaria', 'Croatia', 'Cyprus', 'Czechia', 'Denmark', 'Estonia', 'Finland', 'France', 'Germany', 'Greece', 'Hungary', 'Iceland', 'Ireland', 'Italy', 'Kosovo', 'Latvia', 'Liechtenstein', 'Lithuania', 'Luxembourg', 'Malta', 'Moldova', 'Monaco', 'Montenegro', 'Netherlands', 'North Macedonia', 'Norway', 'Poland', 'Portugal', 'Romania', 'San Marino', 'Serbia', 'Slovakia', 'Slovenia', 'Spain', 'Sweden', 'Switzerland', 'Ukraine', 'United Kingdom', 'Vatican City'];
      const MIDDLE_EAST = ['Bahrain', 'Iran', 'Iraq', 'Israel', 'Jordan', 'Kuwait', 'Lebanon', 'Oman', 'Palestine', 'Qatar', 'Saudi Arabia', 'Syria', 'Turkey', 'United Arab Emirates', 'Yemen'];
      const NORTH_AFRICA = ['Algeria', 'Egypt', 'Libya', 'Morocco', 'Tunisia', 'Western Sahara'];
      const MENA = uniq(MIDDLE_EAST, NORTH_AFRICA);
      const AFRICA = ['Algeria', 'Angola', 'Benin', 'Botswana', 'Burkina Faso', 'Burundi', 'Cameroon', 'Cape Verde', 'Central African Republic', 'Chad', 'Comoros', 'DR Congo', 'Djibouti', 'Egypt', 'Equatorial Guinea', 'Eritrea', 'Eswatini', 'Ethiopia', 'Gabon', 'Gambia', 'Ghana', 'Guinea', 'Guinea-Bissau', 'Ivory Coast', 'Kenya', 'Lesotho', 'Liberia', 'Libya', 'Madagascar', 'Malawi', 'Mali', 'Mauritania', 'Mauritius', 'Morocco', 'Mozambique', 'Namibia', 'Niger', 'Nigeria', 'Republic of the Congo', 'Rwanda', 'São Tomé and Príncipe', 'Senegal', 'Seychelles', 'Sierra Leone', 'Somalia', 'South Africa', 'South Sudan', 'Sudan', 'Tanzania', 'Togo', 'Tunisia', 'Uganda', 'Western Sahara', 'Zambia', 'Zimbabwe'];
      const CENTRAL_ASIA = ['Kazakhstan', 'Kyrgyzstan', 'Tajikistan', 'Turkmenistan', 'Uzbekistan'];
      const CAUCASUS = ['Georgia', 'Armenia', 'Azerbaijan'];
      const EMEA = uniq(EUROPE, MIDDLE_EAST, AFRICA, CENTRAL_ASIA, CAUCASUS);
      const NORTH_AMERICA = ['United States', 'Canada', 'Mexico'];
      const CENTRAL_AMERICA = ['Belize', 'Costa Rica', 'El Salvador', 'Guatemala', 'Honduras', 'Nicaragua', 'Panama'];
      const CARIBBEAN = ['Antigua and Barbuda', 'Bahamas', 'Barbados', 'Cuba', 'Dominica', 'Dominican Republic', 'Grenada', 'Haiti', 'Jamaica', 'Puerto Rico', 'Saint Kitts and Nevis', 'Saint Lucia', 'Saint Vincent and the Grenadines', 'Trinidad and Tobago'];
      const SOUTH_AMERICA = ['Argentina', 'Bolivia', 'Brazil', 'Chile', 'Colombia', 'Ecuador', 'Guyana', 'Paraguay', 'Peru', 'Suriname', 'Uruguay', 'Venezuela'];
      const AMERICAS = uniq(NORTH_AMERICA, CENTRAL_AMERICA, CARIBBEAN, SOUTH_AMERICA);
      const LATAM = ['Mexico', 'Guatemala', 'Honduras', 'El Salvador', 'Nicaragua', 'Costa Rica', 'Panama', 'Cuba', 'Dominican Republic', 'Argentina', 'Bolivia', 'Brazil', 'Chile', 'Colombia', 'Ecuador', 'Paraguay', 'Peru', 'Uruguay', 'Venezuela'];
      const EAST_ASIA = ['China', 'Hong Kong', 'Japan', 'Macau', 'Mongolia', 'North Korea', 'South Korea', 'Taiwan'];
      const SE_ASIA = ['Brunei', 'Cambodia', 'Indonesia', 'Laos', 'Malaysia', 'Myanmar', 'Philippines', 'Singapore', 'Thailand', 'Timor-Leste', 'Vietnam'];
      const SOUTH_ASIA = ['Afghanistan', 'Bangladesh', 'Bhutan', 'India', 'Maldives', 'Nepal', 'Pakistan', 'Sri Lanka'];
      const OCEANIA = ['Australia', 'Fiji', 'Kiribati', 'Marshall Islands', 'Micronesia', 'Nauru', 'New Zealand', 'Palau', 'Papua New Guinea', 'Samoa', 'Solomon Islands', 'Tonga', 'Tuvalu', 'Vanuatu'];
      const APAC = uniq(EAST_ASIA, SE_ASIA, SOUTH_ASIA, OCEANIA);
      const CIS = ['Russia', 'Belarus', 'Kazakhstan', 'Kyrgyzstan', 'Tajikistan', 'Uzbekistan', 'Armenia', 'Azerbaijan', 'Moldova', 'Turkmenistan'];
      const WORLDWIDE = (ALL_COUNTRIES as string[]);

      const REGIONS: Array<{ name: string; members: string[]; aliases: string[] }> = [
        { name: 'Worldwide', members: WORLDWIDE, aliases: ['anywhere'] },
        { name: 'EMEA', members: EMEA, aliases: [] },
        { name: 'EU', members: EU, aliases: [] },
        { name: 'MENA', members: MENA, aliases: [] },
        { name: 'Europe', members: EUROPE, aliases: [] },
        { name: 'LATAM', members: LATAM, aliases: [] },
        { name: 'North America', members: NORTH_AMERICA, aliases: [] },
        { name: 'South America', members: SOUTH_AMERICA, aliases: [] },
        { name: 'Africa', members: AFRICA, aliases: [] },
        { name: 'Americas', members: AMERICAS, aliases: [] },
        { name: 'EEA', members: EEA, aliases: [] },
        { name: 'APAC', members: APAC, aliases: [] },
        { name: 'CIS', members: CIS, aliases: [] },
      ];

      const now = new Date().toISOString();
      const insDef = db.prepare<unknown>(`INSERT OR IGNORE INTO region_definitions (name, country, is_active, updated_at) VALUES (?, ?, 1, ?)`);
      const insAlias = db.prepare<unknown>(`INSERT OR IGNORE INTO region_aliases (alias, region_name, updated_at) VALUES (?, ?, ?)`);
      db.transaction(() => {
        for (const r of REGIONS) {
          for (const m of r.members) insDef.run(r.name, m.toLowerCase(), now);
          for (const a of r.aliases) insAlias.run(a.toLowerCase(), r.name, now);
        }
      });

      // Re-derive jobs tagged with any of these regions so their job_countries expand.
      const labelKeys = [...REGIONS.map((r) => r.name.toLowerCase()), 'anywhere'];
      const ph = labelKeys.map(() => '?').join(',');
      const affected = db.prepare<{ job_id: number }>(
        `SELECT DISTINCT job_id FROM job_locations WHERE LOWER(label) IN (${ph})`,
      ).all(...labelKeys).map((r) => r.job_id);
      if (affected.length > 0) {
        const checkRegion = db.prepare<{ c: number }>(
          `SELECT COUNT(*) as c FROM region_definitions WHERE name = ? COLLATE NOCASE AND is_active = 1`,
        );
        const insCountry = db.prepare<unknown>(`INSERT OR IGNORE INTO job_countries (job_id, country) VALUES (?, LOWER(?))`);
        const insRegion = db.prepare<unknown>(
          `INSERT OR IGNORE INTO job_countries (job_id, country)
           SELECT ?, rd.country FROM region_definitions rd WHERE rd.name = ? COLLATE NOCASE AND rd.is_active = 1`,
        );
        const BATCH = 300;
        for (let i = 0; i < affected.length; i += BATCH) {
          const batch = affected.slice(i, i + BATCH);
          db.transaction(() => {
            for (const jobId of batch) {
              const labels = db.prepare<{ label: string }>(`SELECT label FROM job_locations WHERE job_id = ?`).all(jobId);
              db.prepare(`DELETE FROM job_countries WHERE job_id = ?`).run(jobId);
              for (const { label } of labels) {
                const rr = checkRegion.get(label) as { c: number } | undefined;
                if (rr && rr.c > 0) insRegion.run(jobId, label);
                else insCountry.run(jobId, label);
              }
            }
          });
          db.exec(`PRAGMA wal_checkpoint(PASSIVE)`);
        }
      }
      db.exec(`INSERT INTO _migrations VALUES ('v_seed_macro_regions')`);
      console.log(`[db] Migration v_seed_macro_regions: ${REGIONS.length} regions populated; re-derived ${affected.length} job(s)`);
    }
  } catch (err) {
    console.warn('[db] Migration v_seed_macro_regions failed (non-fatal):', (err as Error).message);
  }

  // v_disqualifier_checkboxes: structured disqualifier fields on search_groups + one-time backfill.
  // Existing roles are reset to the standard checkbox set (Industry = "gambling, betting",
  // Salary = "70k euro", Other off), and their no_match_criteria is regenerated to match.
  try {
    const cols = db.prepare(`PRAGMA table_info(search_groups)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'disqualifiers')) {
      db.exec(`ALTER TABLE search_groups ADD COLUMN disqualifiers TEXT NOT NULL DEFAULT ''`);
      db.exec(`ALTER TABLE search_groups ADD COLUMN hate_industries TEXT NOT NULL DEFAULT ''`);
      db.exec(`ALTER TABLE search_groups ADD COLUMN salary_expectation TEXT NOT NULL DEFAULT ''`);
      db.exec(`ALTER TABLE search_groups ADD COLUMN other_disqualifiers TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration v_disqualifier_checkboxes: columns added');
    }
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_disqualifier_checkboxes'`).get();
    if (!done) {
      const seededNoMatch = [
        "job location isn't in one of the Preferred locations countries",
        'job posting mostly written in any language besides the Preferred languages, or knowledge of any language besides the Preferred languages is stated as mandatory',
        "current location isn't in one of the Preferred locations countries, and the job description explicitly says no visa or relocation help provided, and no remote work allowed",
        'job is in one of these industries: gambling, betting',
        "salary figures are stated and their highest end is lower than 70k euro annually or the equivalent in another currency (if salary not mentioned, that's not a blocker)",
        'job is a fixed-term contract',
      ].join('\n');
      const seededStates = '{"language":true,"relocation":true,"industry":true,"salary":true,"contract":true,"other":false}';
      db.prepare(`
        UPDATE search_groups
        SET disqualifiers = ?, hate_industries = 'gambling, betting', salary_expectation = '70k euro',
            other_disqualifiers = '', no_match_criteria = ?
      `).run(seededStates, seededNoMatch);
      db.exec(`INSERT INTO _migrations VALUES ('v_disqualifier_checkboxes')`);
      console.log('[db] Migration v_disqualifier_checkboxes: existing roles backfilled');
    }
  } catch (err) {
    console.warn('[db] Migration v_disqualifier_checkboxes failed (non-fatal):', (err as Error).message);
  }

  // v_gpt56_models: the GPT-5.6 family replaces the two ends of the 5.4 line — 'gpt-5.4' → Terra,
  // 'gpt-5.4-nano' → Luna. 'gpt-5.4-mini' is deliberately untouched: it is still an offered option
  // and still the soft-model default. Without this remap an existing profile would hold a value no
  // longer in the AI Setup dropdowns, so the select would render the wrong entry as selected.
  try {
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_gpt56_models'`).get();
    if (!done) {
      db.exec(`UPDATE settings SET ai_model      = 'gpt-5.6-terra' WHERE ai_model      = 'gpt-5.4'`);
      db.exec(`UPDATE settings SET ai_model      = 'gpt-5.6-luna'  WHERE ai_model      = 'gpt-5.4-nano'`);
      db.exec(`UPDATE settings SET ai_model_hard = 'gpt-5.6-terra' WHERE ai_model_hard = 'gpt-5.4'`);
      db.exec(`UPDATE settings SET ai_model_hard = 'gpt-5.6-luna'  WHERE ai_model_hard = 'gpt-5.4-nano'`);
      db.exec(`INSERT INTO _migrations VALUES ('v_gpt56_models')`);
      console.log('[db] Migration v_gpt56_models: settings models remapped to GPT-5.6');
    }
  } catch (err) {
    console.warn('[db] Migration v_gpt56_models failed (non-fatal):', (err as Error).message);
  }

  // v_openai_tiers_2026_11: OpenAI replaced Tier 1–5 with Build / Launch / Grow and changed the
  // per-model limits. Stored 'tier1'..'tier5' labels no longer exist, and every stored measurement
  // predates the change — a stale entry for a model no longer in use would still vote in
  // deriveOpenAiTier and hide the name for good. Clearing makes the next run (or "Test key")
  // re-measure, which costs one ~$0.0003 probe per model.
  try {
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_openai_tiers_2026_11'`).get();
    if (!done) {
      db.exec(`UPDATE settings SET openai_tier = '', openai_limits_json = '', openai_limits_checked_at = ''`);
      db.exec(`INSERT INTO _migrations VALUES ('v_openai_tiers_2026_11')`);
      console.log('[db] Migration v_openai_tiers_2026_11: OpenAI limits cleared for re-measurement');
    }
  } catch (err) {
    console.warn('[db] Migration v_openai_tiers_2026_11 failed (non-fatal):', (err as Error).message);
  }

  // v_gpt6_models: the GPT-6 family replaces every 5.x option, which leave the AI Setup dropdowns.
  // Terra → GPT-6.1 Terra; Luna and mini → GPT-6 Luna. Both columns, regardless of how the value got
  // there — a stored value with no matching option would render the wrong entry as selected.
  try {
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_gpt6_models'`).get();
    if (!done) {
      for (const col of ['ai_model', 'ai_model_hard']) {
        db.exec(`UPDATE settings SET ${col} = 'gpt-6.1-terra' WHERE ${col} = 'gpt-5.6-terra'`);
        db.exec(`UPDATE settings SET ${col} = 'gpt-6-luna'    WHERE ${col} IN ('gpt-5.6-luna', 'gpt-5.4-mini')`);
      }
      db.exec(`INSERT INTO _migrations VALUES ('v_gpt6_models')`);
      console.log('[db] Migration v_gpt6_models: settings models remapped to GPT-6');
    }
  } catch (err) {
    console.warn('[db] Migration v_gpt6_models failed (non-fatal):', (err as Error).message);
  }

  // v_admin_stats_index: composite (profile_id, ran_at) for Admin → Stats. The table already
  // carries idx_runs_profile and idx_runs_ran_at separately, which makes SQLite pick one and
  // scan the rest; the cohort join filters on both at once. Index only — no data is rewritten.
  //
  // There is deliberately NO index on profiles.created_at. The column holds two formats —
  // `2026-05-09 15:33:47` (the SQLite datetime('now') default) and `2026-08-05T20:20:22.248Z`
  // (ISO, written by app code) — and a space sorts before 'T', so a raw string range scan
  // silently drops same-day rows in the older format. Admin Stats reads profiles with a
  // date()-normalised filter and buckets in JS; a full scan of a small table is the correct
  // shape here, and an index would only invite an unsafe comparison later.
  try {
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_admin_stats_index'`).get();
    if (!done) {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_runs_profile_ran_at ON search_runs(profile_id, ran_at)`);
      db.exec(`INSERT INTO _migrations VALUES ('v_admin_stats_index')`);
      console.log('[db] Migration v_admin_stats_index: created idx_runs_profile_ran_at');
    }
  } catch (err) {
    console.warn('[db] Migration v_admin_stats_index failed (non-fatal):', (err as Error).message);
  }

  // v_otp_new_account: flags a code as sent to an address that had no profile at send time, feeding
  // the new-account send cap in routes/auth.ts. Stamped on insert rather than derived later — sign-up
  // creates the profile on verify, so a retroactive join against `profiles` would stop counting a
  // code the moment its owner got in, and the cap would silently drift upward.
  try {
    const cols = db.prepare(`PRAGMA table_info(otp_codes)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'for_new_account')) {
      db.exec(`ALTER TABLE otp_codes ADD COLUMN for_new_account INTEGER NOT NULL DEFAULT 0`);
      console.log('[db] Migration v_otp_new_account: otp_codes.for_new_account added');
    }
  } catch (err) {
    console.warn('[db] Migration v_otp_new_account failed (non-fatal):', (err as Error).message);
  }

  // v_deleted_profiles: the tombstone left behind when an admin deletes a non-admin profile
  // (`POST /api/profiles/:id/delete`). Deletion erases every profile-scoped row, so without this the
  // account leaves no trace at all and "how many accounts has this instance ever had?" becomes
  // unanswerable. It deliberately holds **no email and no personal data** — just the id, when it went,
  // and the three money figures, which are the operator's own books rather than the user's: without
  // them a profile could overspend on the operator's keys and have the evidence deleted with it
  // (MONEYLEAK.md — `credits_overspent_usd` is the leak alarm). No FK to `profiles`: the row it
  // describes is gone by design.
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS deleted_profiles (
      profile_id                  INTEGER PRIMARY KEY,
      deleted_at                  TEXT NOT NULL,
      final_credits_balance       REAL NOT NULL DEFAULT 0,
      final_credits_overspent_usd REAL NOT NULL DEFAULT 0,
      lifetime_cost_usd           REAL NOT NULL DEFAULT 0
    )`);
  } catch (err) {
    console.warn('[db] Migration v_deleted_profiles failed (non-fatal):', (err as Error).message);
  }

  // v_api_limits: what each account's provider limits actually are, replacing the module constants
  // that used to hardcode them (APIlimits.md).
  //
  // None of these are settings. Both providers are asked directly — Apify's limits endpoint daily,
  // OpenAI's response headers monthly — and detection writes every column here. `openai_tier` and
  // `apify_plan` are *derived labels* for the UI, empty until measured and empty again whenever the
  // measurement matches no published plan, which is the normal case for a negotiated account.
  try {
    const cols = db.prepare(`PRAGMA table_info(settings)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'openai_tier')) {
      db.exec(`ALTER TABLE settings ADD COLUMN openai_tier TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration v_api_limits: settings.openai_tier added');
    }
    if (!cols.some((c) => c.name === 'apify_plan')) {
      db.exec(`ALTER TABLE settings ADD COLUMN apify_plan TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration v_api_limits: settings.apify_plan added');
    }
    // Last answer from `GET /v2/users/me/limits` for this row's token, and when it was asked.
    // 0 / '' mean "never detected" — the dropdown is used alone until a detection lands.
    if (!cols.some((c) => c.name === 'apify_concurrency_detected')) {
      db.exec(`ALTER TABLE settings ADD COLUMN apify_concurrency_detected INTEGER NOT NULL DEFAULT 0`);
      console.log('[db] Migration v_api_limits: settings.apify_concurrency_detected added');
    }
    if (!cols.some((c) => c.name === 'apify_limits_checked_at')) {
      db.exec(`ALTER TABLE settings ADD COLUMN apify_limits_checked_at TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration v_api_limits: settings.apify_limits_checked_at added');
    }
    // Measured OpenAI limits, keyed by model: {"gpt-6-luna":{"rpm":10000,"tpm":10000000,…}}.
    // Per model because the same tier gives `gpt-6.1-terra` less than half of `gpt-6-luna`'s TPM.
    if (!cols.some((c) => c.name === 'openai_limits_json')) {
      db.exec(`ALTER TABLE settings ADD COLUMN openai_limits_json TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration v_api_limits: settings.openai_limits_json added');
    }
    if (!cols.some((c) => c.name === 'openai_limits_checked_at')) {
      db.exec(`ALTER TABLE settings ADD COLUMN openai_limits_checked_at TEXT NOT NULL DEFAULT ''`);
      console.log('[db] Migration v_api_limits: settings.openai_limits_checked_at added');
    }

    // `openai_tier` and `apify_plan` are no longer anyone's choice — both providers are asked
    // directly and detection writes these columns as *labels* for the UI. The one-time admin seed
    // that used to live here (tier3 / custom) is deliberately gone: the operator's account reports
    // its own numbers within a run of deploying, and a hardcoded guess would only be right until
    // the plan changed. The column defaults stay as the conservative floor for a never-measured row.
  } catch (err) {
    console.warn('[db] Migration v_api_limits failed (non-fatal):', (err as Error).message);
  }

  // v_schedule_inactivity: the presence columns that drive the abandoned-schedule reaper
  // (schedule_disable.md). `sessions` cannot be the source of truth — an ordinary logout DELETEs
  // the row and `v_hashed_sessions` once deleted every row that existed — so "a human was here"
  // is denormalised onto `profiles`, where it survives both.
  //
  // The backfill deliberately does NOT derive from MAX(sessions.last_active): for anyone whose
  // rows were wiped the fallback would be months old and the very first sweep would pause a live
  // account. Every pre-existing profile is seeded with the migration timestamp and
  // `active_days_count = 2` — 2, not 1, because the short (10-day) track is meant for accounts
  // that never came back after signup day, which cannot be proven retroactively. The cost of
  // seeding this way is one extra 30-day window for genuinely dead accounts, once.
  try {
    const pCols = db.prepare(`PRAGMA table_info(profiles)`).all() as Array<{ name: string }>;
    if (!pCols.some((c) => c.name === 'last_active_at')) {
      db.exec(`ALTER TABLE profiles ADD COLUMN last_active_at TEXT`);
      db.exec(`ALTER TABLE profiles ADD COLUMN active_day_last TEXT`);
      db.exec(`ALTER TABLE profiles ADD COLUMN active_days_count INTEGER NOT NULL DEFAULT 0`);
      console.log('[db] Migration v_schedule_inactivity: profiles activity columns added');
    }
    const sCols = db.prepare(`PRAGMA table_info(settings)`).all() as Array<{ name: string }>;
    if (!sCols.some((c) => c.name === 'schedule_paused_at')) {
      db.exec(`ALTER TABLE settings ADD COLUMN schedule_paused_at TEXT`);
      db.exec(`ALTER TABLE settings ADD COLUMN schedule_paused_reason TEXT`);
      db.exec(`ALTER TABLE settings ADD COLUMN activity_warned_at TEXT`);
      console.log('[db] Migration v_schedule_inactivity: settings pause columns added');
    }
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_schedule_inactivity'`).get();
    if (!done) {
      db.prepare(
        `UPDATE profiles SET last_active_at = ?, active_days_count = 2 WHERE last_active_at IS NULL`
      ).run(new Date().toISOString());
      db.exec(`INSERT INTO _migrations VALUES ('v_schedule_inactivity')`);
      console.log('[db] Migration v_schedule_inactivity: existing profiles seeded');
    }
  } catch (err) {
    console.warn('[db] Migration v_schedule_inactivity failed (non-fatal):', (err as Error).message);
  }

  // v_profile_active_days: the per-day presence LOG, beside the presence SCALARS above.
  //
  // `active_days_count` is a counter and `active_day_last` holds one day — enough for the reaper,
  // which only asks "how long since last seen" and "did they ever come back", and both are
  // answerable without dates. Admin Stats DAU/WAU needs the (profile, day) pairs that the counter's
  // `+ 1` throws away, so they are appended here instead (§7.22).
  //
  // ON DELETE CASCADE is required, not a preference: `/api/profiles/:id/delete` ends its
  // transaction with `DELETE FROM profiles` under `PRAGMA foreign_keys = ON`, and a NO ACTION
  // reference would raise "FOREIGN KEY constraint failed" and break account deletion outright.
  // A deleted profile therefore leaves the historical chart, exactly as it already leaves every
  // other Admin Stats figure — all of which join `profiles`.
  //
  // No backfill. `active_day_last` holds only each profile's MOST RECENT day, so seeding from it
  // would state 1 active user on a day that really had ten — a chart that reads as a collapse.
  // The series simply starts on deploy day; `MIN(day)` is what the card reports as its start.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS profile_active_days (
        profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        day        TEXT    NOT NULL,
        PRIMARY KEY (profile_id, day)
      );
      CREATE INDEX IF NOT EXISTS idx_pad_day ON profile_active_days(day);
    `);
  } catch (err) {
    console.warn('[db] Migration v_profile_active_days failed (non-fatal):', (err as Error).message);
  }

  // v_statuses: custom job statuses replace the three-state `applied` column
  // (application_status.md §12.2). Four steps, in this order — the seed has to exist before
  // anything can point at it.
  //
  // Step 4 writes ONE event per job: `New`, dated `fetched_at`. That date is a fact, not a guess —
  // it is the day the job arrived, which is exactly what D34 says the first step of every history
  // is. No event is written for the applied/won't-apply transition, because there is no timestamp
  // for when it happened and inventing one from `fetched_at` would put fiction in an audit log
  // (D8). Those jobs carry their status on `status_id` and pick up real history the first time
  // the user touches them; `everAppliedSql` reads the current status as well as the log so their
  // Applied statistics survive the migration intact.
  try {
    const cols = db.prepare(`PRAGMA table_info(job_profile_states)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'status_id')) {
      db.exec(`ALTER TABLE job_profile_states ADD COLUMN status_id INTEGER REFERENCES statuses(id)`);
      console.log('[db] Migration v_statuses: job_profile_states.status_id added');
    }

    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_statuses'`).get();
    if (!done) {
      db.transaction(() => {
        const profiles = db.prepare('SELECT id FROM profiles ORDER BY id ASC').all() as Array<{ id: number }>;
        for (const { id: profileId } of profiles) {
          seedStatusesForProfile(db, profileId);

          const byType = (t: StatusType): number | null => {
            const r = db.prepare(
              'SELECT id FROM statuses WHERE profile_id = ? AND type = ? AND is_builtin = 1 ORDER BY sort_order ASC LIMIT 1',
            ).get(profileId, t) as { id: number } | undefined;
            return r ? r.id : null;
          };
          const newId = byType('new');
          const appliedId = byType('applied');
          const wontId = byType('wont');
          if (newId === null || appliedId === null || wontId === null) continue;

          // 0 → New, 1 → Applied, 2 → Not applying.
          db.prepare('UPDATE job_profile_states SET status_id = ? WHERE profile_id = ? AND status_id IS NULL AND applied = 0').run(newId, profileId);
          db.prepare('UPDATE job_profile_states SET status_id = ? WHERE profile_id = ? AND status_id IS NULL AND applied = 1').run(appliedId, profileId);
          db.prepare('UPDATE job_profile_states SET status_id = ? WHERE profile_id = ? AND status_id IS NULL AND applied = 2').run(wontId, profileId);

          // The opening `New` step, dated the day the job arrived — **in the profile's own
          // timezone**, not UTC. `DATE(fetched_at)` would be the UTC day, and history dates are
          // shown local (§5), so for anyone far from Greenwich the step would contradict the
          // "Fetched …" line directly above it in the same card: measured against real rows, the
          // UTC day is wrong for 28% of jobs in Los Angeles, 31% in Tokyo and 44% in Auckland.
          // SQLite has no IANA timezone support, so the day is computed here, with one formatter
          // per profile.
          const tzRow = db.prepare('SELECT timezone FROM settings WHERE profile_id = ?')
            .get(profileId) as { timezone?: string } | undefined;
          let localDayOf: (iso: string) => string;
          try {
            const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tzRow?.timezone || 'UTC' });
            localDayOf = (iso) => fmt.format(new Date(iso));
          } catch {
            // A timezone string SQLite/ICU rejects: fall back to UTC rather than skip the profile.
            localDayOf = (iso) => String(iso).slice(0, 10);
          }
          const arrivals = db.prepare(
            'SELECT job_id, fetched_at FROM job_profile_states WHERE profile_id = ? AND fetched_at IS NOT NULL',
          ).all(profileId) as Array<{ job_id: number; fetched_at: string }>;
          const insertArrival = db.prepare(
            "INSERT INTO job_status_events (profile_id, job_id, status_id, changed_at, source) VALUES (?, ?, ?, ?, 'backfill')",
          );
          for (const a of arrivals) {
            let day: string;
            try {
              day = localDayOf(a.fetched_at);
            } catch {
              day = String(a.fetched_at).slice(0, 10);
            }
            insertArrival.run(profileId, a.job_id, newId, day);
          }
        }
        db.exec(`INSERT INTO _migrations VALUES ('v_statuses')`);
      });
      console.log('[db] Migration v_statuses: statuses seeded, status_id backfilled, New history written');
    }

    // ── Post-migration assertion ──────────────────────────────────────────────────────────
    // Nothing downstream can tell a failed migration from an empty one: a NULL `status_id` reads
    // as `New` everywhere, so a half-applied migration would quietly present every applied job as
    // un-applied. Check the result rather than trust it, and refuse to serve a wrong app.
    //
    // Scoped to LIVE profiles. Rows whose profile is not in `profiles` cannot be migrated at all —
    // `statuses.profile_id` has a foreign key to `profiles`, so there is no list to point them at —
    // and they are unreachable anyway, because nobody can log in as a profile that does not exist.
    // Those are reported, not fatal.
    const unmappedLive = (db.prepare(`
      SELECT COUNT(*) AS c FROM job_profile_states
      WHERE status_id IS NULL AND profile_id IN (SELECT id FROM profiles)
    `).get() as { c: number }).c;
    if (unmappedLive > 0) {
      throw new Error(
        `${unmappedLive} job_profile_states row(s) still have no status_id after migration. ` +
        'Refusing to start: every one of them would render as "New" and look like lost data.',
      );
    }

    const orphanRows = db.prepare(`
      SELECT profile_id AS p, COUNT(*) AS c FROM job_profile_states
      WHERE status_id IS NULL GROUP BY profile_id ORDER BY profile_id
    `).all() as Array<{ p: number; c: number }>;
    if (orphanRows.length > 0) {
      console.warn(
        '[db] v_statuses: ' + orphanRows.reduce((n, r) => n + r.c, 0) + ' row(s) left unmigrated because ' +
        'their profile no longer exists — ' + orphanRows.map((r) => `profile ${r.p}: ${r.c}`).join(', ') +
        '. They are unreachable (no profile, no login) and safe to ignore; delete them if you want the ' +
        'table clean.',
      );
    }
  } catch (err) {
    // Deliberately fatal, unlike every other migration in this file. The others degrade to a
    // missing column or an unseeded default; this one decides what every job in the app *is*.
    console.error('[db] Migration v_statuses FAILED — refusing to start:', (err as Error).message);
    throw err;
  }

  // ── Manually added jobs (PRD §7.26, §8) ───────────────────────────────────────────────
  //
  // Three migrations, and all three are **fatal**, against the house style above. The others here
  // degrade to a missing column nothing reads yet; nothing in this feature works without all of
  // these, and a swallowed failure would give a booted app that throws on the user's first click
  // instead of a clean failure visible in the log.
  //
  // Every column is nullable with a NULL default, so each ALTER is instant even on a 100MB file —
  // and a `REFERENCES` clause is legal here only *because* the default is NULL; SQLite refuses it
  // with a non-NULL default while foreign keys are on.
  //
  // `ON DELETE SET NULL` is load-bearing, not decoration. Profile deletion runs
  // `DELETE FROM profiles WHERE id = ?` inside a transaction with foreign keys on
  // (`routes/api.ts`), so a plain `REFERENCES` would make deleting any account that ever added a
  // job by hand throw — months later, on the first deletion.
  try {
    const jobCols = db.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>;
    if (!jobCols.some((c) => c.name === 'created_by_profile_id')) {
      db.exec(`ALTER TABLE jobs ADD COLUMN created_by_profile_id INTEGER REFERENCES profiles(id) ON DELETE SET NULL`);
      db.exec(`ALTER TABLE jobs ADD COLUMN merged_from TEXT`);
      // Distinct from `fetched_at`, which holds the date the *user typed*. The daily cap has to
      // count real clock time or a script backdating every job would never trip it (§8.3).
      db.exec(`ALTER TABLE jobs ADD COLUMN created_at TEXT`);
      console.log('[db] Migration v_manual_jobs_cols: jobs manual columns added');
    }
    // The rate-limit count runs against every row of `jobs` on every add.
    db.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_manual ON jobs(created_by_profile_id, created_at)`);
  } catch (err) {
    console.error('[db] Migration v_manual_jobs_cols FAILED — refusing to start:', (err as Error).message);
    throw err;
  }

  try {
    const compCols = db.prepare(`PRAGMA table_info(companies)`).all() as Array<{ name: string }>;
    if (!compCols.some((c) => c.name === 'created_by_profile_id')) {
      db.exec(`ALTER TABLE companies ADD COLUMN created_by_profile_id INTEGER REFERENCES profiles(id) ON DELETE SET NULL`);
      console.log('[db] Migration v_companies_created_by: companies.created_by_profile_id added');
    }
  } catch (err) {
    console.error('[db] Migration v_companies_created_by FAILED — refusing to start:', (err as Error).message);
    throw err;
  }

  // The built-in `Incoming` status, for every profile that already exists. `seedStatusesForProfile`
  // cannot do this — it returns early for any profile that already has rows, which is all of them,
  // so the feature would work perfectly on a fresh dev database and silently do nothing in
  // production.
  //
  // **The `NOT EXISTS` clause is not belt-and-braces.** `v_statuses` runs first and calls
  // `seedStatusesForProfile`, which writes all of `DEFAULT_STATUSES` — and `Incoming` has been in
  // that list since this shipped. On a database where *both* migrations run in the same boot, the
  // unconditional INSERT this used to be gave every profile a **second, undeletable `Incoming`**.
  // That never showed on a database that had already run `v_statuses` against the older ten-status
  // default, which is every database this had met until the production one. Measured on a copy of
  // it: 587 profiles, 1,174 `Incoming` rows.
  //
  // `sort_order` is MAX+1 per profile, i.e. **after** `New` — see DEFAULT_STATUSES. That ordering
  // also protects a rollback: the old `newStatusId()` picks the lowest-sorted built-in `new` row,
  // which is still `New`.
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_status_incoming'`).get();
    if (!done) {
      db.transaction(() => {
        const res = db.prepare(`
          INSERT INTO statuses (profile_id, name, type, sort_order, is_builtin)
          SELECT p.id, ?, 'new',
                 (SELECT COALESCE(MAX(s.sort_order), -1) + 1 FROM statuses s WHERE s.profile_id = p.id),
                 1
          FROM profiles p
          WHERE NOT EXISTS (
            SELECT 1 FROM statuses s WHERE s.profile_id = p.id AND s.name = ?
          )
        `).run(INCOMING_STATUS_NAME, INCOMING_STATUS_NAME);
        db.exec(`INSERT INTO _migrations VALUES ('v_status_incoming')`);
        console.log(`[db] Migration v_status_incoming: "${INCOMING_STATUS_NAME}" seeded for ${res.changes} profile(s)`);
      });
    }
  } catch (err) {
    console.error('[db] Migration v_status_incoming FAILED — refusing to start:', (err as Error).message);
    throw err;
  }

  // ── v_statuses_v2 ───────────────────────────────────────────────────────────────────────────
  // Three interview stages the default list was missing: `Hard skills`, `Final` and `Other stage`.
  //
  // **One rename, two inserts — not three inserts.** `Team call` shipped in the original defaults
  // and was never used: nought jobs and nought history events on every profile. Renaming it to
  // `Hard skills` therefore rewrites nothing, and keeps the list at thirteen of fifteen rather than
  // fourteen. `Hiring Manager` → `Hiring manager` is the same operation for the same reason — the
  // capital M was the odd one out in a list that is otherwise sentence case.
  //
  // Renaming is safe by construction: the app reads a status through its `type`, never its name
  // (PRD §7.24, principle 30). The only two name-based lookups are `newStatusId()` ('New') and
  // `incomingStatusId()` ('Incoming'), and neither name is touched.
  //
  // Three things this has to get right:
  //
  //  1. **The rename can produce a duplicate.** There is no unique index on
  //     `statuses(profile_id, name)`, and a profile that archived `Team call` and then re-created it
  //     holds two rows. Renaming both would leave two `Hard skills`. So the duplicates are merged:
  //     jobs and history events are repointed at the survivor — the live row, else the lowest id —
  //     before the extra row is deleted. Nothing loses its history.
  //  2. **The guard reads live rows only.** An archived status is one the user retired, not one they
  //     invented, and `listStatuses()` draws the same line. A guard over every row would refuse to
  //     start on a database that has ever archived anything.
  //  3. **`NOT EXISTS` on every insert.** `seedStatusesForProfile` writes the whole of
  //     `DEFAULT_STATUSES`, which now contains `Final` and `Other stage`, so on a fresh database this
  //     migration must find them already present and do nothing. That is the same trap
  //     `v_status_incoming` fell into above.
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)`);
    const done = db.prepare(`SELECT 1 FROM _migrations WHERE name = 'v_statuses_v2'`).get();
    if (!done) {
      db.transaction(() => {
        // Every name this migration expects to meet — the old defaults plus the new ones, since a
        // fresh database is seeded with the new list before this runs.
        const KNOWN = [
          'New', 'Not applying', 'Applied', 'Recruiter', 'Hiring Manager', 'Hiring manager',
          'Case', 'Team call', 'Hard skills', 'Final', 'Other stage', 'Offer', 'Rejected', 'I declined',
          INCOMING_STATUS_NAME,
        ];
        const stray = db.prepare(`
          SELECT profile_id, name FROM statuses
          WHERE archived_at IS NULL AND name NOT IN (${KNOWN.map(() => '?').join(',')})
        `).all(...KNOWN) as Array<{ profile_id: number; name: string }>;
        if (stray.length > 0) {
          throw new Error(
            `refusing to rewrite a list that has been customised — ${stray.length} unexpected live ` +
            `status(es), e.g. profile ${stray[0].profile_id} has "${stray[0].name}"`,
          );
        }

        const renamed = ['Hiring Manager', 'Team call'].reduce((n, from) => {
          const to = from === 'Team call' ? 'Hard skills' : 'Hiring manager';
          return n + db.prepare('UPDATE statuses SET name = ? WHERE name = ?').run(to, from).changes;
        }, 0);

        // Merge any duplicate the rename created. Live row wins; otherwise the lowest id.
        const dupes = db.prepare(`
          SELECT profile_id, name FROM statuses
          GROUP BY profile_id, name HAVING COUNT(*) > 1
        `).all() as Array<{ profile_id: number; name: string }>;
        let merged = 0;
        for (const d of dupes) {
          const rows = db.prepare(`
            SELECT id FROM statuses WHERE profile_id = ? AND name = ?
            ORDER BY (archived_at IS NULL) DESC, id ASC
          `).all(d.profile_id, d.name) as Array<{ id: number }>;
          const [keep, ...drop] = rows.map((r) => r.id);
          for (const id of drop) {
            db.prepare('UPDATE job_profile_states SET status_id = ? WHERE status_id = ?').run(keep, id);
            db.prepare('UPDATE job_status_events  SET status_id = ? WHERE status_id = ?').run(keep, id);
            db.prepare('DELETE FROM statuses WHERE id = ?').run(id);
            merged++;
          }
        }

        const added = ['Final', 'Other stage'].reduce((n, name) => n + db.prepare(`
          INSERT INTO statuses (profile_id, name, type, sort_order, is_builtin)
          SELECT p.id, ?, 'progress',
                 (SELECT COALESCE(MAX(s.sort_order), -1) + 1 FROM statuses s WHERE s.profile_id = p.id),
                 0
          FROM profiles p
          WHERE NOT EXISTS (SELECT 1 FROM statuses s WHERE s.profile_id = p.id AND s.name = ?)
        `).run(name, name).changes, 0);

        db.exec(`INSERT INTO _migrations VALUES ('v_statuses_v2')`);
        console.log(
          `[db] Migration v_statuses_v2: ${renamed} renamed, ${merged} duplicate(s) merged, ${added} added`,
        );
      });
    }
  } catch (err) {
    console.error('[db] Migration v_statuses_v2 FAILED — refusing to start:', (err as Error).message);
    throw err;
  }
}

function initSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS search_groups (
      id                      INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id              INTEGER NOT NULL DEFAULT 1,
      locations               TEXT    NOT NULL,
      keywords                TEXT    NOT NULL,
      job_type                TEXT    NOT NULL DEFAULT '["fulltime"]',
      work_modes              TEXT    NOT NULL,
      ai_system_prompt        TEXT    NOT NULL,
      score_no_match_max      INTEGER NOT NULL DEFAULT 50,
      score_weak_match_max    INTEGER NOT NULL DEFAULT 70,
      score_strong_match_min  INTEGER NOT NULL DEFAULT 71,
      created_at              TEXT    NOT NULL,
      updated_at              TEXT    NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id            INTEGER NOT NULL DEFAULT 1,
      linkedin_job_id       TEXT    UNIQUE NOT NULL,
      title                 TEXT    NOT NULL,
      company               TEXT    NOT NULL,
      location              TEXT,
      work_mode             TEXT,
      salary                TEXT,
      description           TEXT    NOT NULL,
      url                   TEXT,
      posted_date           TEXT,
      fetched_at            TEXT    NOT NULL,
      ai_score              INTEGER NOT NULL,
      ai_rationale          TEXT,
      ai_summary            TEXT,
      ai_verdict            TEXT    NOT NULL,
      is_duplicate          INTEGER NOT NULL DEFAULT 0,
      duplicate_of_job_id   INTEGER,
      seen                  INTEGER NOT NULL DEFAULT 0,
      seen_at               TEXT,
      group_id              INTEGER REFERENCES search_groups(id),
      provider              TEXT    NOT NULL DEFAULT 'harvestapi',
      ats_slug              TEXT,
      original_ai_verdict   TEXT,
      FOREIGN KEY (duplicate_of_job_id) REFERENCES jobs(id)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_linkedin_id ON jobs(linkedin_job_id);
    CREATE INDEX IF NOT EXISTS idx_jobs_company       ON jobs(company);
    CREATE INDEX IF NOT EXISTS idx_jobs_fetched_at    ON jobs(fetched_at);

    CREATE TABLE IF NOT EXISTS job_descriptions (
      job_id           INTEGER PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
      description_text TEXT    NOT NULL,
      updated_at       TEXT    NOT NULL
    );

    CREATE TABLE IF NOT EXISTS job_profile_states (
      job_id              INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      profile_id          INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      group_id            INTEGER REFERENCES search_groups(id),
      fetched_at          TEXT    NOT NULL,
      ai_score            INTEGER NOT NULL DEFAULT 0,
      ai_verdict          TEXT    NOT NULL DEFAULT 'PENDING',
      original_ai_verdict TEXT,
      ai_rationale        TEXT,
      ai_summary          TEXT,
      rejection_category  TEXT,
      cv_assessment       TEXT,
      is_duplicate        INTEGER NOT NULL DEFAULT 0,
      duplicate_of_job_id INTEGER REFERENCES jobs(id),
      seen                INTEGER NOT NULL DEFAULT 0,
      seen_at             TEXT,
      applied             INTEGER NOT NULL DEFAULT 0,
      status_id           INTEGER REFERENCES statuses(id),
      user_notes          TEXT,
      PRIMARY KEY (job_id, profile_id)
    );

    -- Custom statuses: one ordered list per profile, capped at 15 live rows (application_status.md
    -- §12.1). Deleting is a soft delete — an archived status disappears from every menu but still
    -- renders, correctly named and coloured, in the history of jobs that passed through it (§7).
    CREATE TABLE IF NOT EXISTS statuses (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id  INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      name        TEXT    NOT NULL,
      type        TEXT    NOT NULL,   -- new | wont | applied | progress | offer | rejected
      sort_order  INTEGER NOT NULL,
      is_builtin  INTEGER NOT NULL DEFAULT 0,
      archived_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_statuses_profile ON statuses(profile_id, sort_order);

    -- The diary. One row per move, oldest first when read. CASCADE on the job matches
    -- job_profile_states, or a deleted job leaves orphan history (§9).
    CREATE TABLE IF NOT EXISTS job_status_events (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      job_id     INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      status_id  INTEGER NOT NULL REFERENCES statuses(id),
      changed_at TEXT    NOT NULL,   -- profile timezone, never in the future (D9)
      source     TEXT    NOT NULL DEFAULT 'user'
    );
    CREATE INDEX IF NOT EXISTS idx_jse_job ON job_status_events(profile_id, job_id, changed_at, id);

    CREATE TABLE IF NOT EXISTS search_runs (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id          INTEGER NOT NULL DEFAULT 1,
      ran_at              TEXT    NOT NULL,
      jobs_fetched        INTEGER NOT NULL DEFAULT 0,
      jobs_scored         INTEGER NOT NULL DEFAULT 0,
      jobs_strong_match   INTEGER NOT NULL DEFAULT 0,
      jobs_weak_match     INTEGER NOT NULL DEFAULT 0,
      jobs_no_match       INTEGER NOT NULL DEFAULT 0,
      jobs_duplicate      INTEGER NOT NULL DEFAULT 0,
      status              TEXT    NOT NULL DEFAULT 'success',
      error_log           TEXT,
      duration_ms         INTEGER,
      trigger             TEXT    NOT NULL DEFAULT 'scheduled'
    );

    CREATE INDEX IF NOT EXISTS idx_runs_ran_at ON search_runs(ran_at);

    CREATE TABLE IF NOT EXISTS run_job_logs (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id              INTEGER NOT NULL,
      group_id            INTEGER,
      linkedin_job_id     TEXT    NOT NULL,
      title               TEXT    NOT NULL,
      company             TEXT    NOT NULL,
      location            TEXT,
      url                 TEXT,
      ai_score            INTEGER,
      ai_verdict          TEXT    NOT NULL,
      ai_rationale        TEXT,
      rejection_category  TEXT,
      logged_at           TEXT    NOT NULL,
      FOREIGN KEY (run_id)   REFERENCES search_runs(id),
      FOREIGN KEY (group_id) REFERENCES search_groups(id)
    );

    CREATE INDEX IF NOT EXISTS idx_run_job_logs_run_id ON run_job_logs(run_id);

    CREATE TABLE IF NOT EXISTS blacklisted_companies (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id   INTEGER NOT NULL DEFAULT 1,
      company_name TEXT    NOT NULL,
      notes        TEXT    NOT NULL DEFAULT '',
      created_at   TEXT    NOT NULL,
      UNIQUE (profile_id, company_name)
    );

    CREATE TABLE IF NOT EXISTS location_country (
      location   TEXT PRIMARY KEY,
      country    TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS company_notes (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id INTEGER NOT NULL DEFAULT 1,
      company    TEXT    NOT NULL,
      note       TEXT    NOT NULL DEFAULT '',
      updated_at TEXT    NOT NULL,
      UNIQUE (profile_id, company)
    );

    CREATE TABLE IF NOT EXISTS cvs (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id   INTEGER NOT NULL DEFAULT 1,
      filename     TEXT    NOT NULL,
      mime_type    TEXT    NOT NULL DEFAULT 'application/pdf',
      content_b64  TEXT    NOT NULL,
      file_size    INTEGER NOT NULL,
      uploaded_at  TEXT    NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      id                     INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id             INTEGER NOT NULL DEFAULT 1,
      search_keywords        TEXT    NOT NULL DEFAULT '',
      search_locations       TEXT    NOT NULL DEFAULT '',
      search_work_modes      TEXT    NOT NULL DEFAULT '',
      search_job_type        TEXT    NOT NULL DEFAULT 'fullTime',
      cron_schedule          TEXT    NOT NULL DEFAULT '0 7 * * *',
      ai_system_prompt       TEXT    NOT NULL DEFAULT '',
      ai_model               TEXT    NOT NULL DEFAULT 'gpt-6-luna',
      ai_model_hard          TEXT    NOT NULL DEFAULT 'gpt-6.1-terra',
      dedup_system_prompt    TEXT    NOT NULL DEFAULT '',
      score_no_match_max     INTEGER NOT NULL DEFAULT 50,
      score_weak_match_max   INTEGER NOT NULL DEFAULT 70,
      score_strong_match_min INTEGER NOT NULL DEFAULT 71,
      email_recipient        TEXT    NOT NULL DEFAULT '',
      email_send_time        TEXT    NOT NULL DEFAULT '07:00',
      summary_prompt         TEXT    NOT NULL DEFAULT '',
      cv_comparison_prompt   TEXT    NOT NULL DEFAULT '',
      apify_api_token        TEXT    NOT NULL DEFAULT '',
      openai_api_key         TEXT    NOT NULL DEFAULT '',
      resend_api_key         TEXT    NOT NULL DEFAULT '',
      email_from             TEXT    NOT NULL DEFAULT '',
      email_enabled          INTEGER NOT NULL DEFAULT 1,
      timezone               TEXT    NOT NULL DEFAULT 'UTC',
      profile_description    TEXT    NOT NULL DEFAULT '',
      scoring_criteria       TEXT    NOT NULL DEFAULT '',
      scoring_guide          TEXT    NOT NULL DEFAULT '',
      no_match_criteria      TEXT    NOT NULL DEFAULT '',
      scraping_provider      TEXT    NOT NULL DEFAULT 'harvestapi',
      scraping_providers     TEXT    NOT NULL DEFAULT '${DEFAULT_PROVIDER_SELECTION_JSON}',
      profile_updated_at     TEXT    NOT NULL DEFAULT '',
      ai_updated_at          TEXT    NOT NULL DEFAULT '',
      updated_at             TEXT    NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS profiles (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      email      TEXT NOT NULL UNIQUE,
      is_admin   INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      token       TEXT NOT NULL UNIQUE,
      profile_id  INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at  TEXT NOT NULL,
      last_active TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS otp_codes (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      email      TEXT NOT NULL,
      code       TEXT NOT NULL,
      attempts   INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL,
      used       INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS email_change_requests (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      new_email  TEXT NOT NULL,
      token      TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL,
      used       INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS ats_boards (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      ats           TEXT    NOT NULL,
      slug          TEXT    NOT NULL,
      company_name  TEXT,
      is_active     INTEGER NOT NULL DEFAULT 1,
      discovered_at TEXT    NOT NULL,
      validated_at  TEXT,
      UNIQUE (ats, slug)
    );
    CREATE INDEX IF NOT EXISTS idx_ats_boards_ats    ON ats_boards(ats);
    CREATE INDEX IF NOT EXISTS idx_ats_boards_active ON ats_boards(is_active);

    CREATE TABLE IF NOT EXISTS companies (
      company    TEXT PRIMARY KEY,
      logo_url   TEXT,
      fetched_at TEXT NOT NULL,
      display_name        TEXT,
      short_description   TEXT,
      employee_count      INTEGER,
      employee_range      TEXT,
      is_agency           INTEGER,
      source_note         TEXT,
      enrich_status       TEXT,
      enrich_attempted_at TEXT,
      enriched_at         TEXT,
      logo_attempted_at   TEXT,
      website             TEXT
    );

    CREATE TABLE IF NOT EXISTS job_postings (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id          INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      job_source      TEXT    NOT NULL,
      posting_job_id  TEXT    NOT NULL,
      url             TEXT,
      apply_url       TEXT,
      location        TEXT,
      created_at      TEXT    NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_job_postings_source_id ON job_postings(job_source, posting_job_id);
    CREATE INDEX IF NOT EXISTS idx_job_postings_job_id    ON job_postings(job_id);
    CREATE INDEX IF NOT EXISTS idx_job_postings_url       ON job_postings(url);
    CREATE INDEX IF NOT EXISTS idx_job_postings_apply_url ON job_postings(apply_url);

    CREATE TABLE IF NOT EXISTS job_locations (
      job_id  INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      label   TEXT    NOT NULL,
      PRIMARY KEY (job_id, label)
    );
    CREATE INDEX IF NOT EXISTS idx_job_locations_job_id ON job_locations(job_id);

    CREATE TABLE IF NOT EXISTS job_countries (
      job_id  INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      country TEXT    NOT NULL,
      PRIMARY KEY (job_id, country)
    );
    CREATE INDEX IF NOT EXISTS idx_job_countries_country ON job_countries(country, job_id);

    CREATE TABLE IF NOT EXISTS region_definitions (
      name       TEXT    NOT NULL,
      country    TEXT    NOT NULL,
      is_active  INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT    NOT NULL,
      PRIMARY KEY (name, country)
    );
    CREATE INDEX IF NOT EXISTS idx_region_definitions_name ON region_definitions(name);

    CREATE TABLE IF NOT EXISTS region_aliases (
      alias       TEXT PRIMARY KEY,
      region_name TEXT NOT NULL,
      updated_at  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_region_aliases_region ON region_aliases(region_name);
  `);
}

// Create profile_id indexes after migrations have added the columns (safe with IF NOT EXISTS)
function ensureProfileIndexes(db: Database): void {
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_profile_id ON jobs(profile_id)`); } catch (_) {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_seen ON jobs(seen)`); } catch (_) {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_verdict ON jobs(ai_verdict)`); } catch (_) {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_runs_profile ON search_runs(profile_id)`); } catch (_) {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_blacklist_profile ON blacklisted_companies(profile_id)`); } catch (_) {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_jps_match_fetch ON job_profile_states(profile_id, ai_verdict, is_duplicate, fetched_at, ai_score, job_id)`); } catch (_) {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_jps_dedup ON job_profile_states(profile_id, is_duplicate)`); } catch (_) {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_jps_job_id ON job_profile_states(job_id)`); } catch (_) {}
  // Foreign-key lookups for deleting a job. Without them every deleted job scans both tables in
  // full, which froze the event loop for minutes during the 03:00 UTC pool cleanup.
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_jps_duplicate_of ON job_profile_states(duplicate_of_job_id)`); } catch (_) {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_jse_job_id ON job_status_events(job_id)`); } catch (_) {}
}

function seedSettings(db: Database): void {
  const now = new Date().toISOString();

  // Seed Mikhail's settings (profile_id=1)
  const existing1 = db.prepare('SELECT id FROM settings WHERE profile_id = 1').get();
  if (!existing1) {
    db.prepare(`
      INSERT INTO settings (
        profile_id, search_keywords, search_locations, search_work_modes,
        search_job_type, cron_schedule, ai_system_prompt, ai_model, ai_model_hard,
        dedup_system_prompt, summary_prompt, cv_comparison_prompt,
        score_no_match_max, score_weak_match_max, score_strong_match_min,
        email_recipient, email_send_time, scraping_providers, run_providers, updated_at
      ) VALUES (
        1, ?, ?, ?,
        'fullTime', '0 7 * * *', ?, ?, ?,
        ?, ?, ?,
        50, 70, 71,
        '', '07:00', ?, ?, ?
      )
    `).run(
      DEFAULT_KEYWORDS,
      DEFAULT_LOCATIONS,
      JSON.stringify(['remote', 'hybrid', 'onsite']),
      DEFAULT_AI_SYSTEM_PROMPT,
      DEFAULT_AI_MODEL,
      DEFAULT_AI_MODEL_HARD,
      DEFAULT_DEDUP_SYSTEM_PROMPT,
      DEFAULT_SUMMARY_PROMPT,
      DEFAULT_CV_COMPARISON_PROMPT,
      DEFAULT_PROVIDER_SELECTION_JSON,
      DEFAULT_PROVIDER_SELECTION_JSON,
      now,
    );
    console.log('[db] Settings seeded for Mikhail (profile_id=1).');
  }

  // Seed Arina's settings (profile_id=2)
  const existing2 = db.prepare('SELECT id FROM settings WHERE profile_id = 2').get();
  if (!existing2) {
    db.prepare(`
      INSERT INTO settings (
        profile_id, search_keywords, search_locations, search_work_modes,
        search_job_type, cron_schedule, ai_system_prompt, ai_model, ai_model_hard,
        dedup_system_prompt, summary_prompt, cv_comparison_prompt,
        score_no_match_max, score_weak_match_max, score_strong_match_min,
        email_recipient, email_send_time, scraping_providers, run_providers, updated_at
      ) VALUES (
        2, ?, ?, ?,
        'fullTime', '0 7 * * *', ?, ?, ?,
        ?, ?, ?,
        50, 70, 71,
        '', '07:00', ?, ?, ?
      )
    `).run(
      DEFAULT_KEYWORDS,
      DEFAULT_LOCATIONS,
      JSON.stringify(['remote', 'hybrid', 'onsite']),
      DEFAULT_AI_SYSTEM_PROMPT,
      DEFAULT_AI_MODEL,
      DEFAULT_AI_MODEL_HARD,
      DEFAULT_DEDUP_SYSTEM_PROMPT,
      DEFAULT_SUMMARY_PROMPT,
      DEFAULT_CV_COMPARISON_PROMPT,
      DEFAULT_PROVIDER_SELECTION_JSON,
      DEFAULT_PROVIDER_SELECTION_JSON,
      now,
    );
    console.log('[db] Settings seeded for Arina (profile_id=2).');
  }

  // Also seed the first search group for brand-new installs (under Mikhail)
  const groupCount = (
    db.prepare('SELECT COUNT(*) as c FROM search_groups').get() as { c: number }
  ).c;
  if (groupCount === 0) {
    db.prepare(`
      INSERT INTO search_groups (profile_id, locations, keywords, job_type, work_modes, ai_system_prompt, created_at, updated_at)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      DEFAULT_LOCATIONS,
      DEFAULT_KEYWORDS,
      'fullTime',
      JSON.stringify(['remote', 'hybrid', 'onsite']),
      DEFAULT_AI_SYSTEM_PROMPT,
      now,
      now,
    );
  }
}

/**
 * Create a profile and its settings row. Shared by the admin "create profile" endpoint
 * (routes/api.ts) and self-service sign-up (routes/auth.ts) so the two can never seed a new account
 * differently. No Role is created — a new account starts with an empty onboarding checklist.
 *
 * Seeds the three editable AI prompts (Settings → AI) so a new profile starts with the same
 * working text the app ships, not blank boxes. `ai_system_prompt` is deliberately left empty —
 * the scorer rebuilds it per run (buildScoringSystemPrompt) and never reads the stored value.
 * `ai_model` and `ai_model_hard` are written explicitly for the reason given at
 * DEFAULT_AI_MODEL — the column defaults still read 'gpt-5.4' on migrated schemas. Everything
 * else (thresholds, cron, timezone) comes from the column defaults.
 *
 * `use_jh_credits = 0` overrides that column's default of 1: a new account starts on its own API
 * keys, so it can never spend the operator's balance before anyone decided to fund it.
 *
 * Throws on a duplicate email — `profiles.email` is UNIQUE, so callers that can race must catch it.
 */
export function createProfile(db: Database, email: string): { id: number; createdAt: string } {
  const now = new Date().toISOString();
  const result = db.prepare('INSERT INTO profiles (email, is_admin, created_at) VALUES (?, 0, ?)').run(email, now);
  const newId = result.lastInsertRowid as number;

  const settingsExist = db.prepare('SELECT id FROM settings WHERE profile_id = ?').get(newId);
  if (!settingsExist) {
    db.prepare(`
      INSERT INTO settings (
        profile_id, email_recipient, email_send_time, updated_at,
        ai_model, ai_model_hard, summary_prompt, dedup_system_prompt, cv_comparison_prompt,
        scraping_providers, run_providers, use_jh_credits
      )
      VALUES (?, ?, '07:00', ?, ?, ?, ?, ?, ?, ?, ?, 0)
    `).run(newId, email, now, DEFAULT_AI_MODEL, DEFAULT_AI_MODEL_HARD, DEFAULT_SUMMARY_PROMPT, DEFAULT_DEDUP_SYSTEM_PROMPT, DEFAULT_CV_COMPARISON_PROMPT, DEFAULT_PROVIDER_SELECTION_JSON, DEFAULT_PROVIDER_SELECTION_JSON);
  }

  // Every profile owns its own status list from the moment it exists (D5) — the migration only
  // covers profiles that were already here.
  seedStatusesForProfile(db, newId);

  return { id: newId, createdAt: now };
}

/** Formatters, kept rather than rebuilt: the auth gate asks for the local day on EVERY authed
 *  request, and constructing one costs ~27 us against ~0.6 us to reuse it. One entry per timezone
 *  in use, so the map is bounded by the number of distinct `settings.timezone` values. */
const dayFormatters = new Map<string, Intl.DateTimeFormat>();

/** `YYYY-MM-DD` for `when` as seen in `tz`, falling back to UTC for a timezone SQLite/ICU rejects. */
export function localDay(when: Date, tz: string): string {
  let fmt = dayFormatters.get(tz);
  if (!fmt) {
    const opts: Intl.DateTimeFormatOptions = { year: 'numeric', month: '2-digit', day: '2-digit' };
    try {
      fmt = new Intl.DateTimeFormat('en-CA', { ...opts, timeZone: tz });
    } catch {
      fmt = new Intl.DateTimeFormat('en-CA', { ...opts, timeZone: 'UTC' });
    }
    dayFormatters.set(tz, fmt);
  }
  return fmt.format(when);
}

/**
 * Record that a human was here, on `profiles` rather than on `sessions` — a logout DELETEs the
 * session row, so reading presence from there would make a heavy user look like they never came
 * (schedule_disable.md §2). Feeds the abandoned-schedule reaper and nothing else.
 *
 * Two call sites, both already rate-limited by something other than this function: the auth gate's
 * once-an-hour session refresh (`index.ts`), and session creation on login (`auth.ts`) — which the
 * gate's throttle would otherwise miss entirely, since a fresh session's `last_active` is never stale.
 *
 * `active_days_count` counts **distinct calendar days in the user's own timezone**, so a session
 * spanning local midnight counts twice. That errs toward the longer threshold, which is the safe
 * direction. A scheduled run is not a user action and never reaches here.
 *
 * Non-fatal by construction: presence bookkeeping must never break a page load.
 */
export function touchProfileActivity(db: Database, profileId: number): void {
  try {
    const row = db.prepare<{ active_day_last: string | null; timezone: string | null; activity_warned_at: string | null }>(`
      SELECT p.active_day_last, s.timezone, s.activity_warned_at
      FROM profiles p LEFT JOIN settings s ON s.profile_id = p.id
      WHERE p.id = ?
    `).get(profileId);
    if (!row) return;

    const now = new Date();
    const today = localDay(now, row.timezone || 'UTC');

    if (row.active_day_last === today) {
      db.prepare('UPDATE profiles SET last_active_at = ? WHERE id = ?').run(now.toISOString(), profileId);
    } else {
      db.prepare(
        'UPDATE profiles SET last_active_at = ?, active_day_last = ?, active_days_count = active_days_count + 1 WHERE id = ?'
      ).run(now.toISOString(), today, profileId);
    }

    // The silence streak is over, so the next lapse gets its own warning email.
    if (row.activity_warned_at) {
      db.prepare('UPDATE settings SET activity_warned_at = NULL WHERE profile_id = ?').run(profileId);
    }

    // The presence LOG (§7.22), written LAST and nowhere else. Order is load-bearing: the gate
    // re-enters this function on every request until `active_day_last` reaches today, so a throw
    // from here ahead of the writes above would leave the day unrecorded, re-arm that condition on
    // the next request, and turn the gate's once-an-hour session write into a per-request one —
    // while `last_active_at`, the reaper's only signal (§7.9), silently froze. Everything the
    // reaper reads is committed before this line can fail.
    //
    // Outside the branch above, not inside it: on the day the migration lands every already-active
    // profile has `active_day_last` set to today and would otherwise record nothing until tomorrow.
    // An INSERT the row already holds is an indexed no-op on the (profile_id, day) key.
    //
    // Admins are NOT skipped. Unlike every other Admin Stats figure this one counts the operator
    // as a user, so the row has to exist for them too (§7.22).
    db.prepare('INSERT OR IGNORE INTO profile_active_days (profile_id, day) VALUES (?, ?)')
      .run(profileId, today);
  } catch (err) {
    console.warn('[activity] touchProfileActivity failed (non-fatal):', (err as Error).message);
  }
}

/**
 * True when a profile's chosen payment mode can actually pay for a run: both own keys saved, or a
 * balance clearing the floor `/api/run` enforces. **Choosing a mode is not readiness** — that
 * conflation is what let the onboarding checklist tick "Add or buy API keys" on a fresh account and
 * the Run button offer runs the server then refused.
 *
 * Own-keys deliberately ignores the `config.*` env fallback: on an instance that sets those vars
 * every account would read as ready without saving anything.
 *
 * Shared by the onboarding checklist (index.ts) and the Run button (dashboard.ts) so the two cannot
 * drift apart again. `/api/run` keeps its own per-key checks — it needs to name which key is missing.
 */
export function isPaymentReady(s: {
  use_jh_credits?: number;
  credits_balance?: number;
  user_openai_api_key?: string;
  user_apify_api_token?: string;
} | undefined): boolean {
  if ((s?.use_jh_credits ?? 1) === 0) {
    return !!(s?.user_openai_api_key?.trim() && s?.user_apify_api_token?.trim());
  }
  return (s?.credits_balance ?? 0) >= MIN_RUN_CREDITS;
}

/**
 * Thrown by `resolveSpendKeys` when a profile cannot pay for the work it is asking for. Callers
 * distinguish it from a genuine failure: an HTTP handler answers 402, and the pipeline stops the
 * schedule rather than retrying the same refusal every night.
 */
export class PaymentError extends Error {
  constructor(message: string) { super(message); this.name = 'PaymentError'; }
}

/** The operator's global keys: admin's saved settings, falling back to the env vars (PRD §7.12). */
function adminKeys(db: Database): { openAiKey: string; apifyToken: string } {
  const admin = db.prepare('SELECT id FROM profiles WHERE is_admin = 1 LIMIT 1').get() as { id: number } | undefined;
  const s = admin
    ? db.prepare('SELECT openai_api_key, apify_api_token FROM settings WHERE profile_id = ?').get(admin.id) as
        { openai_api_key: string; apify_api_token: string } | undefined
    : undefined;
  return {
    openAiKey:  s?.openai_api_key?.trim()  || config.openAiKey     || '',
    apifyToken: s?.apify_api_token?.trim() || config.apifyApiToken || '',
  };
}

/**
 * **The only code permitted to return the operator's keys.** Every path that spends money on a
 * profile's behalf resolves through here, so the balance check cannot be forgotten by a handler
 * added later — which is exactly how `/api/jobs/:id/cv-compare` and the scheduled-run path both
 * ended up spending the operator's keys unmetered. See MONEYLEAK.md.
 *
 * Credits mode returns the operator's keys, but only above `MIN_RUN_CREDITS`. Own-keys mode returns
 * the profile's own keys and deliberately never falls back to `config.*` (PRD §7.12) — that fallback
 * is what let any profile run on the instance's keys with the spend recorded nowhere.
 *
 * `telegramIngest.ts` is intentionally not a caller: it is a system cron with no profile, reads the
 * admin key directly, and carries no `config.*` fallback to relocate.
 *
 * Throws `PaymentError`; callers must not treat that as a transient failure.
 */
export function resolveSpendKeys(db: Database, profileId: number): { openAiKey: string; apifyToken: string } {
  const s = db.prepare(`
    SELECT use_jh_credits, credits_balance, user_openai_api_key, user_apify_api_token
    FROM settings WHERE profile_id = ?
  `).get(profileId) as {
    use_jh_credits: number; credits_balance: number;
    user_openai_api_key: string; user_apify_api_token: string;
  } | undefined;

  if ((s?.use_jh_credits ?? 1) === 0) {
    const openAiKey  = s?.user_openai_api_key?.trim() || '';
    const apifyToken = s?.user_apify_api_token?.trim() || '';
    if (!openAiKey || !apifyToken) {
      throw new PaymentError(
        'Own API keys are not set. Add your OpenAI key and Apify token in Settings → AI Setup, or switch to credits.',
      );
    }
    return { openAiKey, apifyToken };
  }

  const balance = s?.credits_balance ?? 0;
  if (balance < MIN_RUN_CREDITS) {
    throw new PaymentError(
      `Insufficient credits ($${balance.toFixed(2)}). Please top up to at least $${MIN_RUN_CREDITS.toFixed(2)} to run.`,
    );
  }
  return adminKeys(db);
}

/** How long a detected Apify ceiling is trusted before it is re-read (APIlimits.md §4.4). */
export const APIFY_LIMITS_TTL_MS = 24 * 3600_000;

export interface ResolvedLimits {
  /** The settings row these limits came from — the admin's in credits mode, the profile's own
   *  otherwise. Detection must be cached back to this row, not to the running profile's. */
  rowId: number;

  /** Concurrent Actor runs for this account, measurement and env override already applied. */
  apifyConcurrency: number;
  /** True when the measurement is missing or older than 24h, i.e. worth taking before a run. */
  apifyDetectionStale: boolean;
  /** Raw `maxConcurrentActorJobs` last reported by the account; 0 when never measured. */
  apifyConcurrencyDetected: number;
  apifyCheckedAt: string;
  /** Plan name derived from the measurement, or '' for a negotiated plan. Display only. */
  apifyPlan: string;

  /** Measured per-model limits for this account, keyed by model id. Each entry carries its own
   *  timestamp — the account is measured a model at a time, so there is no row-level "checked at"
   *  that would be true of all of them. */
  openAiLimits: OpenAiLimitsMap;
  /** Tier every measured model agrees on, or '' when they disagree. Display only. */
  openAiTier: string;

  /** Concurrent scoring calls allowed for a given model. Falls back conservatively. */
  openAiConcurrencyFor(model: string): number;
}

/**
 * **The only code permitted to decide how hard we may push a provider.** The twin of
 * `resolveSpendKeys`, and it must stay a twin: a limit resolved from a row whose key is not the one
 * being used is worse than no limit at all, because it protects an account nobody is calling while
 * over-committing the account we are.
 *
 *   credits mode  (use_jh_credits != 0)  →  the ADMIN row   (mirrors `adminKeys`)
 *   own-keys mode (use_jh_credits == 0)  →  the PROFILE row
 *
 * For Apify, a **fresh detection wins outright** over the dropdown. `maxConcurrentActorJobs` read
 * from the account itself is better data than a human's self-report in both directions, and the
 * dropdown's conservative default would otherwise throttle every existing own-keys profile to 4
 * with no way for detection to lift it. The dropdown is the fallback for when detection is down.
 *
 * `telegramIngest.ts` is a system cron with no profile: it reads the admin key directly, bypasses
 * `resolveSpendKeys`, and bypasses this too (APIlimits.md caveat C4).
 */
export function resolveLimits(db: Database, profileId: number): ResolvedLimits {
  const own = db.prepare('SELECT use_jh_credits FROM settings WHERE profile_id = ?').get(profileId) as
    { use_jh_credits: number } | undefined;

  let rowId = profileId;
  if ((own?.use_jh_credits ?? 1) !== 0) {
    const admin = db.prepare('SELECT id FROM profiles WHERE is_admin = 1 LIMIT 1').get() as { id: number } | undefined;
    if (admin) rowId = admin.id;
  }

  const s = db.prepare(`
    SELECT openai_tier, apify_plan, apify_concurrency_detected, apify_limits_checked_at,
           openai_limits_json, openai_limits_checked_at
    FROM settings WHERE profile_id = ?
  `).get(rowId) as {
    openai_tier: string; apify_plan: string;
    apify_concurrency_detected: number; apify_limits_checked_at: string;
    openai_limits_json: string; openai_limits_checked_at: string;
  } | undefined;

  // ── Apify ──
  const detected = Number(s?.apify_concurrency_detected) || 0;
  const apifyCheckedAt = s?.apify_limits_checked_at || '';
  const apifyAge = apifyCheckedAt ? Date.now() - Date.parse(apifyCheckedAt) : Infinity;
  const apifyFresh = detected > 0 && Number.isFinite(apifyAge) && apifyAge < APIFY_LIMITS_TTL_MS;

  // `Number(env) || x` is deliberate: APIFY_CONCURRENCY=0 falls through to the measured value
  // rather than disabling the gate (PRD §11). The env var is the only override left.
  const apifyConcurrency = Number(process.env.APIFY_CONCURRENCY)
    || (apifyFresh ? apifyConcurrencyFromCeiling(detected) : APIFY_FALLBACK_CONCURRENCY);

  // ── OpenAI ──
  const openAiLimits = parseOpenAiLimits(s?.openai_limits_json ?? '');

  return {
    rowId,
    apifyConcurrency,
    apifyDetectionStale: !apifyFresh,
    apifyConcurrencyDetected: detected,
    apifyCheckedAt,
    apifyPlan: s?.apify_plan || '',
    openAiLimits,
    openAiTier: s?.openai_tier || '',
    openAiConcurrencyFor(model: string): number {
      const override = Number(process.env.SCORING_CONCURRENCY);
      if (override > 0) return override;
      return openAiLimits[model]?.concurrency || OPENAI_FALLBACK_CONCURRENCY;
    },
  };
}

/**
 * Caveat C9 tripwire. In credits mode every user resolves to the admin row's `apify_api_token`,
 * while the admin's own runs resolve to `user_apify_api_token` on that same row. The gate is keyed
 * by token **string**, so two different strings for one Apify account would build two independent
 * limiters — 56 concurrent runs against a ceiling of 29, gate silently defeated.
 *
 * We assume the two columns never hold different tokens for the same account. This costs nothing
 * and makes a future edit to one column impossible to miss. Warn only; never fail a boot.
 */
export function warnOnSplitApifyTokens(db: Database): void {
  try {
    const admin = db.prepare('SELECT id FROM profiles WHERE is_admin = 1 LIMIT 1').get() as { id: number } | undefined;
    if (!admin) return;
    const s = db.prepare('SELECT apify_api_token, user_apify_api_token FROM settings WHERE profile_id = ?')
      .get(admin.id) as { apify_api_token: string; user_apify_api_token: string } | undefined;
    const global = s?.apify_api_token?.trim() || '';
    const personal = s?.user_apify_api_token?.trim() || '';
    if (global && personal && global !== personal) {
      console.warn(
        '[db] ⚠ APIlimits caveat C9: the admin row holds two different Apify tokens ' +
        '(apify_api_token vs user_apify_api_token). The concurrency gate is keyed by token string, ' +
        'so if these belong to the SAME Apify account the ceiling is being enforced twice over and ' +
        'the account can be over-committed. Make them identical, or confirm they are separate accounts.',
      );
    }
  } catch {
    // A tripwire must never be the reason a boot fails.
  }
}

// ---- Row types ----

export interface ProfileRow {
  id: number;
  email: string;
  is_admin: number;   // 1 = admin, 0 = regular
  created_at: string;
  // Presence, denormalised off `sessions` so it survives logout (migration `v_schedule_inactivity`).
  last_active_at: string | null;     // ISO-8601, last authed human request
  active_day_last: string | null;    // YYYY-MM-DD in the profile's own settings.timezone
  active_days_count: number;         // distinct calendar days the profile was ever active
}

/** Tombstone for a deleted profile — no email, no personal data (migration `v_deleted_profiles`). */
export interface DeletedProfileRow {
  profile_id: number;
  deleted_at: string;
  final_credits_balance: number;
  final_credits_overspent_usd: number;
  lifetime_cost_usd: number;
}

export interface SessionRow {
  id: number;
  token: string;
  profile_id: number;
  created_at: string;
  expires_at: string;
  last_active: string;
}

export interface OtpCodeRow {
  id: number;
  email: string;
  code: string;
  attempts: number;
  created_at: string;
  expires_at: string;
  used: number;  // 0 = active, 1 = consumed/invalidated
  for_new_account: number;  // 1 = the address had no profile when this code was sent
}

export interface EmailChangeRequestRow {
  id: number;
  profile_id: number;
  new_email: string;
  token: string;
  created_at: string;
  expires_at: string;
  used: number;  // 0 = pending, 1 = confirmed/cancelled
}

export interface JobRow {
  id: number;
  linkedin_job_id: string;
  job_source: string;
  provider: string;
  ats_slug: string | null;
  title: string;
  company: string;
  location: string | null;
  work_mode: string | null;
  salary: string | null;
  description: string;
  url: string | null;
  apply_url: string | null;
  posted_date: string | null;
  country: string | null;
  fetched_at: string;
  logo_url?: string | null; // populated by LEFT JOIN with companies
}

export interface JobProfileStateRow {
  job_id: number;
  profile_id: number;
  group_id: number | null;
  fetched_at: string;
  ai_score: number;
  ai_verdict: string;
  original_ai_verdict: string | null;
  ai_rationale: string | null;
  ai_summary: string | null;
  rejection_category: string | null;
  cv_assessment: string | null;
  is_duplicate: number;
  duplicate_of_job_id: number | null;
  seen: number;
  seen_at: string | null;
  /** Legacy three-state column. Still written for one release, read by nothing (§12.2 step 5). */
  applied: number;
  /** The job's current status. Denormalised from `job_status_events` so list queries can filter
   *  and group on it without digging through the log per row (§5, Trap 1). */
  status_id: number | null;
  user_notes: string | null;
}

export type JobWithState = JobRow & JobProfileStateRow;

export interface SearchRunRow {
  id: number;
  profile_id: number;
  ran_at: string;
  jobs_fetched: number;
  jobs_scored: number;
  jobs_strong_match: number;
  jobs_weak_match: number;
  jobs_no_match: number;
  jobs_duplicate: number;
  status: string;
  error_log: string | null;
  duration_ms: number | null;
  trigger: string;
  cost_openai_usd: number | null;
  cost_apify_usd: number | null;
  scraping_provider: string | null;
  job_source: string | null;
}

export interface SettingsRow {
  id: number;
  profile_id: number;
  search_keywords: string;
  search_locations: string;
  search_work_modes: string;
  search_job_type: string;
  cron_schedule: string;
  ai_system_prompt: string;
  ai_model: string;
  ai_model_hard: string;
  dedup_system_prompt: string;
  summary_prompt: string;
  score_no_match_max: number;
  score_weak_match_max: number;
  score_strong_match_min: number;
  email_recipient: string;
  email_send_time: string;
  apify_api_token: string;
  openai_api_key: string;
  resend_api_key: string;
  email_from: string;
  email_enabled: number;  // 1 = send email, 0 = skip
  timezone: string;       // IANA timezone, e.g. 'Europe/London'
  profile_description: string;
  scoring_criteria: string;
  scoring_guide: string;
  no_match_criteria: string;
  schedule_date_range: string;  // '24h' | '7d' | 'month'
  schedule_group_ids: string;   // JSON number[] | '' for all active
  scraping_provider: string;    // 'harvestapi' | 'valig' (legacy single value)
  scraping_providers: string;  // JSON string[] e.g. '["harvestapi","valig"]'
  run_date_range: string;       // '24h' | '7d' | 'month' — Run Once, separate from schedule
  run_providers: string;        // JSON string[] — Run Once providers, separate from schedule
  cv_comparison_prompt: string;
  languages: string;            // comma-separated professional languages
  current_location: string;    // user's current country
  profile_updated_at: string;
  ai_updated_at: string;
  updated_at: string;
  ats_discovery_enabled: number;
  ats_discovery_cron: string;
  ats_validation_enabled: number;
  ats_validation_cron: string;
  ats_pool_gh_enabled: number;
  ats_pool_ashby_enabled: number;
  ats_pool_gh_last_fetch: string | null;
  ats_pool_ashby_last_fetch: string | null;
  ats_pool_lever_enabled: number;
  ats_pool_lever_last_fetch: string | null;
  ats_disc_last_run_at: string | null;
  ats_disc_last_result: string | null;   // JSON: inserted, skipped, pages_ok, pages_failed, snapshots, cancelled
  ats_disc_last_error: string | null;
  use_jh_credits: number;          // 1 = use JH credits (global admin keys), 0 = use own keys
  user_apify_api_token: string;    // user-specific Apify key (used when use_jh_credits = 0)
  user_openai_api_key: string;     // user-specific OpenAI key (used when use_jh_credits = 0)
  credits_balance: number;         // USD balance when using JH credits
  credits_overspent_usd: number;   // running total of spend the balance could not cover
  app_url: string;                 // deployment base URL used in email links (e.g. https://hunter.example.com)
  telegram_ingest_enabled: number;
  telegram_extract_prompt: string;
  openai_tier: string;                  // 'build' | 'launch' | 'grow' — see pipeline/limitTables.ts
  apify_plan: string;                   // 'free' | 'custom' | 'starter' | 'scale' | 'business'
  apify_concurrency_detected: number;   // last `maxConcurrentActorJobs` seen; 0 = never detected
  apify_limits_checked_at: string;      // ISO timestamp of that detection; '' = never
  schedule_paused_at: string | null;     // ISO — when the inactivity reaper stopped the schedule
  schedule_paused_reason: string | null; // 'inactivity'; NULL for a user or credits stop
  activity_warned_at: string | null;     // ISO — warning email sent, once per silence streak
}

export interface CvRow {
  id: number;
  profile_id: number;
  filename: string;
  mime_type: string;
  content_b64: string;
  file_size: number;
  uploaded_at: string;
}

export interface RunJobLogRow {
  id: number;
  run_id: number;
  group_id: number | null;
  linkedin_job_id: string;
  job_source: string;
  title: string;
  company: string;
  location: string | null;
  url: string | null;
  ai_score: number | null;
  ai_verdict: string;
  ai_rationale: string | null;
  rejection_category: string | null;
  logged_at: string;
  country?: string | null;  // populated by LEFT JOIN with jobs
  logo_url?: string | null; // populated by LEFT JOIN with companies
}

export interface BlacklistedCompanyRow {
  id: number;
  profile_id: number;
  company_name: string;
  notes: string;
  created_at: string;
}

export interface SearchGroupRow {
  id: number;
  profile_id: number;
  group_name: string;
  locations: string;         // JSON string[]
  keywords: string;          // JSON string[]
  job_type: string;
  work_modes: string;        // JSON string[]
  ai_system_prompt: string;
  title_filter: string;
  score_no_match_max: number;
  score_weak_match_max: number;
  score_strong_match_min: number;
  profile_description: string;
  use_main_profile_description: number;  // 1 = use main profile from settings, 0 = use role-specific
  industries_list: string;
  other_expectations: string;
  scoring_criteria: string;
  scoring_guide: string;
  no_match_criteria: string;
  disqualifiers: string;     // JSON of toggleable checkbox states
  hate_industries: string;
  salary_expectation: string;
  other_disqualifiers: string;
  is_active: number;         // 1 = active, 0 = inactive
  created_at: string;
  updated_at: string;
}
