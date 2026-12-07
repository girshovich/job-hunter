/**
 * Shared types and utilities for scraping providers.
 */

// `Manual` is the one source no provider produces: the user typed the job in themselves
// (PRD §7.26). It never reaches `providerToSource` — nothing fetches it — but it is a real
// `jobs.job_source` value and every display map has to know the word.
export type JobSource = 'LinkedIn' | 'Indeed' | 'StepStone' | 'Greenhouse' | 'Ashby' | 'Lever' | 'Telegram' | 'Manual';

export function providerToSource(provider: string): JobSource {
  if (provider === 'indeed')      return 'Indeed';
  if (provider === 'stepstone')   return 'StepStone';
  if (provider === 'greenhouse')  return 'Greenhouse';
  if (provider === 'ashby')       return 'Ashby';
  if (provider === 'lever')       return 'Lever';
  if (provider === 'telegram')    return 'Telegram';
  return 'LinkedIn';
}

// Company facts a provider ships alongside the job. Fed to company enrichment; absent for
// providers that expose no company object (Greenhouse, Ashby, Lever, StepStone, Telegram).
export interface ProviderCompanyData {
  description?: string;
  employeeCount?: number;
  employeeRange?: string;   // "11-50", an open-ended "10001+", or a raw band like "10,000+"
  website?: string;         // the company's real site — a far better favicon domain than a guess
}

export interface JobPosting {
  jobId: string;
  title: string;
  company: string;
  location: string;
  workMode: string;
  url: string;
  applyUrl: string | null;
  postedDate: string | null;
  postedDateConfidence: 'HIGH' | 'LOW';
  description: string;
  provider: string;
  jobSource: JobSource;
  logoUrl?: string;
  companyData?: ProviderCompanyData;
  // Display text only — each provider ships a different shape (valig a raw string, harvestapi and
  // indeed structured amounts), so it is normalized to one loosely-formatted line at the mapper.
  // Absent for every source that returns no compensation data.
  salary?: string;
}

export interface SearchFilters {
  keywords: string[];
  locations: string[];
  workModes: string[];
  jobType: string[];
}

// Canonical job-type tokens stored in search_groups.job_type as a JSON array.
export const JOB_TYPES = ['fulltime', 'parttime', 'fixedterm'] as const;

// Parse the stored search_groups.job_type into canonical tokens. Handles the
// current JSON-array form and the legacy single-string values ('fullTime' etc.).
export function parseJobTypes(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) {
      return arr.map((x) => String(x).toLowerCase()).filter((x) => (JOB_TYPES as readonly string[]).includes(x));
    }
  } catch { /* fall through to legacy single-string handling */ }
  const legacy: Record<string, string> = { fulltime: 'fulltime', parttime: 'parttime', contract: 'fixedterm' };
  const key = String(raw).toLowerCase();
  return legacy[key] ? [legacy[key]] : [];
}

export type DateRange = '24h' | '7d' | 'month';

export interface FetchResult {
  jobs: JobPosting[];
  apifyCostUsd: number | null;
}

export interface FetchOptions {
  /**
   * **valig only.** LinkedIn ids this profile already fetched. Omit to keep the pre-wave
   * behaviour: one parallel batch of every keyword × location, no `skipJobId` sent.
   */
  skipJobIds?: string[];
  /**
   * **valig and harvestapi.** The role's Desired Titles, one entry per `title_filter` line. The actor
   * keeps a job when every word of any one entry is present in the title — whole words, any order,
   * case-insensitive, leading/trailing punctuation trimmed — which is the same rule
   * `matchesTitleFilter` applies afterwards. valig takes the entries as-is; harvestapi takes regexes,
   * so it converts each entry (`toTitleRegexes`). Filtered jobs are never billed. Omit when the role
   * has no title filter; never send an empty array.
   */
  titleInclude?: string[];
  /**
   * Throws to abort. Called as each gated call dequeues — so a call still waiting for an Apify
   * slot when the user stops is never started and never billed — and, for valig, at every wave
   * boundary as well. Any provider that queues behind the gate must call it.
   */
  checkAborted?: () => void;
  /**
   * The account's concurrent-Actor-run ceiling, from `resolveLimits`. Every Apify provider passes
   * it straight to `apifyGate`, which re-ceilings the token's budget in place. Omit and the gate
   * falls back to the most conservative plan — so any new gated provider that forgets it throttles
   * rather than over-commits.
   */
  apifyConcurrency?: number;
}

export function parsePostedDate(raw: string | number | undefined): { date: string | null; confidence: 'HIGH' | 'LOW' } {
  if (!raw) return { date: null, confidence: 'LOW' };
  const ts = typeof raw === 'number' ? raw : parseInt(String(raw), 10);
  if (!isNaN(ts) && ts > 1_000_000_000) {
    const ms = ts > 1e12 ? ts : ts * 1000;
    return { date: new Date(ms).toISOString().split('T')[0], confidence: 'HIGH' };
  }
  const d = new Date(String(raw));
  if (!isNaN(d.getTime())) {
    return { date: d.toISOString().split('T')[0], confidence: 'HIGH' };
  }
  return { date: null, confidence: 'LOW' };
}

export function filterByTimeWindow(job: JobPosting, dateRange: DateRange = '24h'): boolean {
  if (!job.postedDate) {
    console.warn(`[fetcher] Job ${job.jobId}: missing postedDate, accepting with LOW confidence`);
    return true;
  }
  const posted = new Date(job.postedDate);
  const bufferHours = dateRange === '24h' ? 48 : dateRange === '7d' ? 8 * 24 : 35 * 24;
  const cutoff = new Date();
  cutoff.setUTCHours(cutoff.getUTCHours() - bufferHours);
  return posted >= cutoff;
}
