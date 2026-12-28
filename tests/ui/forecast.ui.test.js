// The Forecast page in a headless browser: the menu link, the cards that filter, a row's figures, and the days
// changed in Settings. Own database and port: billing_autotest_forecast_ui on 3826.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { history } from '../lib/stockHistory.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

let srv;
let browser;
let page;
before(async () => {
  srv = await startServer({ name: 'billing_autotest_forecast_ui', port: 3826 });
  const api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  const main = (await api.get('/locations/options')).data.find((l) => l.isDefault);
  const cat = await fx.category(api, 'Vapes');
  const wraps = await fx.category(api, 'Wraps');
  for (const [name, moves] of [
    ['Mint Pods 5pk', [[40, 'opening', 60], [20, 'invoice', -45]]],
    ['Grape Wraps 25ct', [[3, 'receiving', 20], [1, 'invoice', -8]]],
    ['Blue Razz Disposable', [[40, 'opening', 45], [10, 'invoice', -30]]],
    ['Menthol Cartons', [[40, 'opening', 200], [10, 'invoice', -60]]],
    ['Glass Tips', [[40, 'opening', 30]]],
  ]) {
    const p = await fx.product(api, { name, quantity: 0, categoryId: name.includes('Wraps') ? wraps.id : cat.id });
    await history(srv.db, p.id, main.id, moves);
  }
  browser = await launch();
  page = await newPage(browser, { viewport: { width: 1440, height: 900 } });
  page.context().setDefaultTimeout(8000);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});
const row = (name) => page.getByTestId('forecast-row').filter({ hasText: name });
const card = (k) => page.getByTestId(`forecast-card-${k}`);

test('the page: counts, the most urgent first, the figures of a row', async () => {
  await page.getByRole('link', { name: 'Forecast' }).click();
  await page.getByTestId('forecast-category').first().waitFor(); // it opens by category
  assert.equal(await page.getByRole('button', { name: 'By category' }).getAttribute('aria-pressed'), 'true');
  await page.getByRole('button', { name: 'By product' }).click();
  await row('Mint Pods').waitFor();
  assert.deepEqual(await Promise.all(['now', 'soon', 'ok', 'none'].map(async (k) => (await card(k).innerText()).split('\n')[0])), ['2', '1', '1', '1']);
  assert.match(await page.getByTestId('forecast-row').first().innerText(), /Grape Wraps[\s\S]*Order now[\s\S]*only 4 day\(s\) of data[\s\S]*6 day\(s\)[\s\S]*Now[\s\S]*68/);
  assert.match(await row('Mint Pods').innerText(), /1\.5[\s\S]*45 in 30 days[\s\S]*15[\s\S]*10 day\(s\)[\s\S]*Now[\s\S]*45/);
  await shot(page, 'forecast');
});

test('a card filters, and again shows all', async () => {
  await card('soon').click();
  await row('Mint Pods').waitFor({ state: 'detached' });
  assert.equal(await page.getByTestId('forecast-row').count(), 1);
  assert.match(await card('now').innerText(), /^2/);
  await card('soon').click();
  await row('Mint Pods').waitFor();
});

test('by category: a line each, and a count opens those products', async () => {
  const line = (name) => page.getByTestId('forecast-category').filter({ hasText: name });
  await page.getByRole('button', { name: 'By category' }).click();
  await line('Vapes').waitFor();
  assert.deepEqual((await line('Vapes').innerText()).split(/\s+/), ['Vapes', '4', '1', '1', '1', '1', '4.5', '200', '–', '45']);
  assert.deepEqual((await line('Wraps').innerText()).split(/\s+/), ['Wraps', '1', '1', '–', '–', '–', '2', '12', '–', '68']);
  await shot(page, 'forecast-category');
  await page.getByRole('button', { name: 'Vapes: Order now 1' }).click();
  await row('Mint Pods').waitFor();
  assert.equal(await page.getByTestId('forecast-row').count(), 1);
  await page.getByRole('button', { name: 'By category' }).click();
  await page.getByRole('button', { name: 'Vapes', exact: true }).click();
  await row('Glass Tips').waitFor();
  assert.equal(await page.getByTestId('forecast-row').count(), 4);
  await page.getByLabel('All categories').selectOption('');
  await row('Grape Wraps').waitFor();
});

test('the days are changed in Settings and the page follows', async () => {
  await page.getByRole('link', { name: 'Change', exact: true }).click();
  const box = page.getByTestId('forecast-settings');
  await box.getByLabel(/Delivery takes/).fill('20');
  await page.waitForTimeout(700);
  await shot(page, 'forecast-settings');
  await box.getByRole('button').click();
  await toast(page, /Forecast settings saved/);
  await page.getByRole('link', { name: 'Forecast', exact: true }).click();
  await page.getByRole('button', { name: 'By product' }).click();
  await row('Mint Pods').waitFor();
  assert.match(await page.getByTestId('forecast-basis').innerText(), /Delivery 20 days/);
  assert.match(await card('now').innerText(), /^3/);
});

test('it fits a phone, in French too', async () => {
  await page.evaluate(() => localStorage.setItem('billing_lang', 'fr'));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole('heading', { name: 'Prévisions' }).waitFor();
  await row('Mint Pods').waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'only the table scrolls sideways');
  await shot(page, 'forecast-phone');
  assert.deepEqual(page.problems, []);
});
