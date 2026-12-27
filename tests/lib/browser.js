// Headless browser for UI tests: the installed Chrome (or Edge), so nothing has to be downloaded.
// The server serves the built app (web/dist): run `npm --prefix web run build` first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

export async function launch() {
  const errors = [];
  for (const channel of ['chrome', 'msedge']) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch (e) {
      errors.push(`${channel}: ${e.message.split('\n')[0]}`);
    }
  }
  throw new Error(`No browser for UI tests. ${errors.join(' | ')}`);
}

// A page that records console errors and uncaught exceptions, so a test can assert there were none.
export async function newPage(browser, { viewport = { width: 1366, height: 900 } } = {}) {
  const context = await browser.newContext({ viewport, locale: 'en-US' });
  const page = await context.newPage();
  page.problems = [];
  page.on('pageerror', (e) => page.problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    // a failed API call the screen handled (shown as a toast) logs a resource error: not a bug in itself
    if (/Failed to load resource/.test(text)) return;
    page.problems.push(`console: ${text}`);
  });
  return page;
}

export async function loginUI(page, base, login, password) {
  await page.goto(`${base}/admin/login`);
  await page.fill('#email', login);
  await page.fill('#password', password);
  await page.click('button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.endsWith('/login'));
}

// Forgets the unfinished invoices this browser keeps, so a test that left one open does not hand it to the next.
export const clearDrafts = (page) => page.evaluate(() => {
  for (const store of [localStorage, sessionStorage]) for (const k of Object.keys(store)) if (k.startsWith('billing_draft')) store.removeItem(k);
});

const SHOTS = process.env.SHOTS_DIR || path.join(os.tmpdir(), 'billing-ui-shots');
export async function shot(page, name) {
  fs.mkdirSync(SHOTS, { recursive: true });
  const file = path.join(SHOTS, `${name}.png`);
  await page.screenshot({ path: file, fullPage: true });
  return file;
}

// Wait for a toast (react-toastify) whose text matches `re`, and return its text. Older toasts may still be
// on screen, so it never just takes the last one.
export async function toast(page, re) {
  const t = page.locator('.Toastify__toast', { hasText: re }).last();
  await t.waitFor({ state: 'visible', timeout: 8000 });
  return (await t.innerText()).trim();
}
