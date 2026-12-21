import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { testClient } from '../host/testing.mjs';

const pkg = existsSync(new URL('../host/new.mjs', import.meta.url)) ? 'examples/oncall' : 'app';
const pageScript = fileURLToPath(new URL('../web/visit.js', import.meta.url));

for (const [width,enhanced] of [[375,false], [1280,true]]) {
  test(`an operator hands off an incident at ${width}px ${enhanced ? 'with region visits' : 'without JavaScript'}`, async t => {
    const app = await testClient(t, {pkg, ...(enhanced ? {pageScript} : {})});
    const browser = await chromium.launch({channel:process.env.HUM_BROWSER});
    t.after(() => browser.close());
    const page = await browser.newPage({viewport:{width,height:840}, javaScriptEnabled:enhanced});
    page.setDefaultTimeout(6000);
    const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.goto(app.origin);
    await page.getByRole('heading', {name:'Incident queue'}).waitFor();
    await fits();
    await page.getByLabel('Service', {exact:true}).fill('Billing <API>');
    await page.getByLabel('Incident title').fill('   ');
    await page.getByRole('button', {name:'Open incident'}).click();
    const titleField = page.getByLabel('Incident title');
    await page.getByRole('alert').first().waitFor();
    assert.equal(await titleField.getAttribute('aria-invalid'), 'true');
    assert.equal(await page.getByLabel('Service', {exact:true}).inputValue(), 'Billing <API>');
    const title = 'Checkout delayed ' + 'a'.repeat(75);
    // A visit must keep the existing shell; a full page load can render identical markup.
    const origin = await page.evaluate(() => performance.timeOrigin);
    await titleField.fill(title);
    await page.getByRole('button', {name:'Open incident'}).click();
    await page.getByRole('heading', {name:title, exact:true}).waitFor();
    await fits();
    assert.match(new URL(page.url()).pathname, /^\/incidents\/1$/);
    if (enhanced) assert.equal(await page.evaluate(() => performance.timeOrigin), origin);
    const colleague = await browser.newPage({viewport:{width,height:840}, javaScriptEnabled:enhanced});
    colleague.setDefaultTimeout(6000);
    await colleague.goto(page.url());
    await page.getByRole('button', {name:'Acknowledge incident'}).click();
    await page.getByRole('button', {name:'Resolve incident'}).waitFor();
    await colleague.getByRole('button', {name:'Acknowledge incident'}).click();
    await colleague.getByRole('alert').first().waitFor();
    await colleague.getByRole('link', {name:'Review latest incident'}).click();
    await colleague.getByRole('button', {name:'Resolve incident'}).click();
    await colleague.getByRole('heading', {name:title}).waitFor();
    await colleague.getByText('Resolved', {exact:true}).first().waitFor();
    assert.equal(await colleague.getByRole('list', {name:'Incident timeline'}).getByRole('listitem').count(), 3);
    await page.getByRole('link', {name:'Back to queue'}).click();
    await page.getByRole('heading', {name:'Incident queue'}).waitFor();
    await page.getByLabel('Incident title').fill('Draft while checking for duplicates');
    await page.getByLabel('Service', {exact:true}).fill('Payments');
    await page.getByLabel('Filter by status').selectOption('open');
    await page.getByRole('button', {name:'Apply filter'}).click();
    await page.getByText('No open incidents.', {exact:true}).waitFor();
    assert.equal(await page.getByRole('link', {name:title,exact:true}).count(), 0);
    await page.getByLabel('Filter by status').selectOption('resolved');
    await page.getByRole('button', {name:'Apply filter'}).click();
    await page.getByRole('link', {name:title,exact:true}).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('status'), 'resolved');
    if (enhanced) {
      assert.equal(await page.evaluate(() => performance.timeOrigin), origin);
      assert.equal(await page.getByLabel('Incident title').inputValue(), 'Draft while checking for duplicates');
      assert.equal(await page.getByLabel('Service', {exact:true}).inputValue(), 'Payments');
    }
    await fits();
  });
}
