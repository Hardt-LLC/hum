// Driven by native-platform.sh against the extracted Linux bundle. Real
// navigation matters here: curl can't tell us which Origin a form will send.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const [, , base, invitation] = process.argv;
const password = randomBytes(24).toString('hex');
const browser = await chromium.launch({channel: process.env.HUM_BROWSER});
try {
  const page = await browser.newPage({javaScriptEnabled: false, viewport: {width: 375, height: 840}});
  page.setDefaultTimeout(8000);
  const button = name => page.getByRole('button', {name, exact: true}).click();
  const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.goto(base);
  await page.getByRole('link', {name: 'Use an invitation'}).click();
  await fits();
  await page.getByLabel('Username').fill('responder');
  await page.getByLabel('Invitation code').fill((await readFile(invitation, 'utf8')).trim());
  await page.getByLabel('New password').fill(password);
  await button('Create account');
  await page.waitForURL(`${base}/_hum/edge/login`);
  await page.getByLabel('Username').fill('responder');
  await page.getByLabel('Password', {exact: true}).fill(password);
  await button('Sign in');
  await page.getByRole('heading', {name: 'Incident queue'}).waitFor();
  await page.getByLabel('Service', {exact: true}).fill('Support');
  await page.getByLabel('Incident title').fill('Inbox offline');
  await button('Open incident');
  await page.getByRole('heading', {name: 'Inbox offline', exact: true}).waitFor();
  const {timeline} = await (await page.request.get(`${base}/api${new URL(page.url()).pathname}`)).json();
  assert.deepEqual(timeline.map(event => event.actor), ['responder']);
  assert.equal((await page.request.get(`${base}/_hum/edge/metrics`)).status(), 403);
  await page.goto(`${base}/_hum/edge/account`);
  await fits();
  await button('Sign out everywhere');
  await page.waitForURL(`${base}/_hum/edge/login`);
  assert.equal((await page.request.get(`${base}/api/incidents`)).status(), 401);
  console.log('Chrome: invited operator, attributed form write, denied metrics and revoked session without JavaScript.');
} finally {
  await browser.close();
}
