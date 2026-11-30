/**
 * E2E: the admin Agency override in the company modal (manual-agency-state.md AC2, AC4–AC7).
 *
 * Runs against the real DB. It mints its own sessions (admin profile 1, one non-admin) and deletes
 * them by exact token. The only company row it writes is its own throwaway name, deleted after.
 *
 * Prerequisite: the app running on http://localhost:3000 against data/jobs.db.
 */

import { test, expect, type Page } from '@playwright/test';
import * as crypto from 'crypto';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';

const DB_PATH = path.join(__dirname, '..', 'data', 'jobs.db');
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA busy_timeout = 5000');

const ADMIN_ID = (db.prepare('SELECT id FROM profiles WHERE is_admin = 1 ORDER BY id LIMIT 1').get() as { id: number }).id;
const USER_ID = (db.prepare('SELECT id FROM profiles WHERE is_admin = 0 ORDER BY id LIMIT 1').get() as { id: number }).id;
const COMPANY = `ZZ Agency Test ${crypto.randomBytes(4).toString('hex')}`;
const KEY = COMPANY.toLowerCase();

function mint(profileId: number) {
  const token = crypto.randomBytes(24).toString('hex');
  return { token, hash: crypto.createHash('sha256').update(token).digest('hex'), profileId };
}
const admin = mint(ADMIN_ID);
const user = mint(USER_ID);

test.beforeAll(() => {
  for (const s of [admin, user]) {
    db.prepare(`INSERT INTO sessions (token, profile_id, expires_at) VALUES (?, ?, datetime('now', '+1 day'))`)
      .run(s.hash, s.profileId);
  }
});

test.afterAll(() => {
  // Only what this run minted.
  for (const s of [admin, user]) db.prepare('DELETE FROM sessions WHERE token = ?').run(s.hash);
  db.prepare('DELETE FROM companies WHERE company = ?').run(KEY);
});

async function auth(page: Page, token: string) {
  await page.context().addCookies([{ name: 'jh_session', value: token, domain: 'localhost', path: '/' }]);
}

const agencyRow = () => db.prepare('SELECT is_agency, agency_locked FROM companies WHERE company = ?').get(KEY) as
  { is_agency: number | null; agency_locked: number } | undefined;

test('non-admin gets 403 and no control in the modal', async ({ page }) => {
  await auth(page, user.token);
  await page.goto('/');
  const status = await page.evaluate(async (company) => (await fetch('/api/company/agency', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ company, value: true }),
  })).status, COMPANY);
  expect(status).toBe(403);
  expect(agencyRow()).toBeUndefined();
  await page.evaluate((name) => (window as unknown as { JHCompanyModal: { open(n: string): void } }).JHCompanyModal.open(name), COMPANY);
  await expect(page.locator('#cm-sub')).toHaveText('Company details');
  await expect(page.locator('#cm-agency-admin')).toHaveCount(0);
});

test('admin: bad value is rejected', async ({ page }) => {
  await auth(page, admin.token);
  await page.goto('/');
  const status = await page.evaluate(async (company) => (await fetch('/api/company/agency', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ company, value: 'yes' }),
  })).status, COMPANY);
  expect(status).toBe(400);
});

test('admin sets Agency on an unknown company, then Not agency, then Unknown', async ({ page }) => {
  await auth(page, admin.token);
  await page.goto('/');
  await page.evaluate((name) => (window as unknown as { JHCompanyModal: { open(n: string): void } }).JHCompanyModal.open(name), COMPANY);
  const box = page.locator('#cm-agency-admin');
  await expect(box.getByRole('button', { name: 'Agency', exact: true })).toBeVisible();
  await expect(box).not.toContainText('Set by admin');

  await box.getByRole('button', { name: 'Agency', exact: true }).click();
  await expect(box).toContainText('Set by admin');
  expect(agencyRow()).toEqual({ is_agency: 1, agency_locked: 1 });

  await box.getByRole('button', { name: 'Not agency' }).click();
  await expect.poll(() => agencyRow()?.is_agency).toBe(0);

  await box.getByRole('button', { name: 'Unknown' }).click();
  await expect.poll(() => agencyRow()?.is_agency).toBeNull();
  expect(agencyRow()?.agency_locked).toBe(1);

  // Reopening shows the stored state, still locked.
  await page.evaluate((name) => (window as unknown as { JHCompanyModal: { open(n: string): void } }).JHCompanyModal.open(name), COMPANY);
  await expect(box).toContainText('Set by admin');
});
