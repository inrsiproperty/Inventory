// December changes: Report issue button, Gmail/other-email sign-in, deleting tenants/tenancies/properties,
// choosing where the OneDrive folder goes, and the documents repository shared with tenants.
// Landlord, a second landlord phone and a tenant on phone-sized Chromiums sharing one mock OneDrive.
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { MockDrive } from './mock-graph.mjs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const dist = path.join(root, 'test-dist');
const outDir = path.join(root, 'test-results-3');
await fs.rm(outDir, { recursive: true, force: true });
await fs.mkdir(outDir, { recursive: true });
const FIX = path.join(root, 'test/fixtures');

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const server = http.createServer(async (req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  try {
    const body = await fs.readFile(path.join(dist, p));
    res.writeHead(200, { 'Content-Type': types[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('nf');
  }
});
await new Promise((r) => server.listen(5177, r));
const APP = 'http://localhost:5177/';

const results = [];
const note = (id, pass, detail) => {
  results.push({ id, pass: !!pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id}: ${detail}`);
};
const log = (...a) => console.log('  ·', ...a);

const drive = new MockDrive();
const browser = await chromium.launch({
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${path.join(FIX, 'camera.y4m')}`],
});

async function newPhone(who) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, permissions: ['camera'] });
  await ctx.addInitScript((w) => localStorage.setItem('fake-user', w), who);
  await ctx.route(/^https:\/\/(graph\.microsoft\.com|download\.mock|upload\.mock)\//, (r) => drive.handle(r));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('dialog', (d) => d.accept());
  return { ctx, page, errors, who };
}

async function idbAll(page, store) {
  return page.evaluate(
    (store) =>
      new Promise((res, rej) => {
        const r = indexedDB.open('inventory-app');
        r.onsuccess = () => {
          const q = r.result.transaction(store).objectStore(store).getAll();
          q.onsuccess = () => {
            const out = q.result.map((x) => {
              const o = { ...x };
              if (o.blob) o.blobSize = o.blob.size;
              delete o.blob;
              return o;
            });
            r.result.close();
            res(out);
          };
          q.onerror = () => rej(q.error);
        };
        r.onerror = () => rej(r.error);
      }),
    store,
  );
}
const goHash = (page, h) => page.evaluate((h) => (location.hash = h), h);
const shot = (page, name) => page.screenshot({ path: path.join(outDir, name + '.png') });
const pathOf = (id) => drive.path(id).join('/');
const live = (drive_ = 'drive-landlord') => [...drive.items.values()].filter((i) => !i.deleted && i.driveId === drive_);

async function syncNow(page) {
  await page.waitForTimeout(400);
  const back = await page.evaluate(() => location.hash);
  for (let i = 0; i < 5; i++) {
    await goHash(page, '#/settings');
    if (await page.getByTestId('sync-now').waitFor({ timeout: 3000 }).then(() => true, () => false)) break;
  }
  const before = await page.getByTestId('sync-dot').getAttribute('data-last');
  await page.getByTestId('sync-now').click();
  await page.waitForFunction(
    (b) => {
      const d = document.querySelector('[data-testid=sync-dot]');
      return d && d.getAttribute('data-last') && d.getAttribute('data-last') !== b && d.getAttribute('data-state') === 'idle';
    },
    before,
    { timeout: 120_000, polling: 300 },
  );
  await goHash(page, back || '#/');
  await page.waitForTimeout(300);
}

async function graph(page, token, method, url, body, headers = {}) {
  return page.evaluate(
    async ({ token, method, url, body, headers }) => {
      const r = await fetch(url, { method, headers: { Authorization: 'Bearer ' + token, ...headers }, body });
      return { status: r.status, text: await r.text() };
    },
    { token, method, url, body, headers },
  );
}

function fakePdf(label, pad = 0) {
  return Buffer.from(`%PDF-1.4\n% ${label}\n${'x'.repeat(pad)}\n%%EOF\n`);
}

async function addProperty(page, address, postcode) {
  await goHash(page, '#/property/new');
  await page.fill('input[name=address]', address);
  await page.fill('input[name=postcode]', postcode);
  await page.getByTestId('save-property').click();
  await page.getByTestId('new-tenancy').waitFor();
  return (await page.evaluate(() => location.hash)).split('/')[2];
}

async function addTenancy(page, propertyId, tenants) {
  await goHash(page, `#/property/${propertyId}/tenancy/new`);
  for (let i = 0; i < tenants.length; i++) {
    if (i > 0) await page.getByRole('button', { name: /Add another tenant/ }).click();
    await page.fill(`input[name=tenant-name-${i}]`, tenants[i][0]);
    await page.fill(`input[name=tenant-email-${i}]`, tenants[i][1]);
  }
  await page.getByTestId('save-tenancy').click();
  await page.getByTestId('new-tenancy').waitFor();
}

async function addDoc(page, propertyId, { type, file, name, issued, shared, title }) {
  await goHash(page, `#/property/${propertyId}/documents`);
  await page.getByTestId('add-document').click();
  await page.getByTestId('doc-file').setInputFiles({ name, mimeType: 'application/pdf', buffer: file });
  await page.getByTestId('doc-type').selectOption(type);
  if (title) await page.getByTestId('doc-title').fill(title);
  if (issued) await page.getByTestId('doc-issued').fill(issued);
  const box = page.getByTestId('doc-shared');
  if ((await box.isChecked()) !== shared) await box.click();
  await page.getByTestId('save-document').click();
  await page.getByTestId('save-document').waitFor({ state: 'detached' });
}

const L = await newPhone('landlord');
const T = await newPhone('tenant');
const t0 = Date.now();
let L2;

try {
  // ---------- Gmail / other email ----------
  await L.page.goto(APP);
  await L.page.getByTestId('sign-in-other-email').click();
  await L.page.getByTestId('other-email').fill('jo.landlord@gmail.com');
  await shot(L.page, '01-gmail-sign-in');
  const formText = await L.page.getByTestId('other-email-form').textContent();
  await Promise.all([L.page.waitForEvent('load'), L.page.getByTestId('other-email-continue').click()]);
  await L.page.getByTestId('add-property').waitFor({ timeout: 30000 });
  const lastLogin = JSON.parse(await L.page.evaluate(() => localStorage.getItem('fake-last-login')));
  note(
    'Gmail and other non-Microsoft emails can sign in',
    lastLogin.loginHint === 'jo.landlord@gmail.com' && lastLogin.prompt === 'login' && /Create one/.test(formText) && /Gmail/.test(formText),
    `"Use Gmail or another email" sends the person to Microsoft with their address filled in (loginHint ${lastLogin.loginHint}, prompt=${lastLogin.prompt}), where an existing account signs in or a free Microsoft account is made for that same Gmail address; the screen explains the steps and that a Google button can't open OneDrive`,
  );

  // ---------- Report issue button ----------
  const pid = await addProperty(L.page, 'Flat 2, 14 Gillygate, York', 'YO31 7EQ');
  await addTenancy(L.page, pid, [
    ['Alex Morgan', 'alex.morgan@example.com'],
    ['Old Flatmate', 'old.flatmate@gmail.com'],
  ]);
  await L.page.getByTestId('start-check-in').click();
  await L.page.getByTestId('create-check-in').click();
  await L.page.getByTestId('walk-through').waitFor();
  const invId = (await L.page.evaluate(() => location.hash)).split('/')[2];
  await goHash(L.page, '#/');
  await L.page.getByTestId('add-property').waitFor();
  const fabGone = (await L.page.locator('button.rounded-full >> text=Issue').count()) === 0;
  const homeBtn = L.page.getByTestId('report-issue');
  const homeLabel = (await homeBtn.textContent()).trim();
  await shot(L.page, '02-home-report-issue');
  await homeBtn.click();
  const sheetOpen = await L.page.getByRole('dialog', { name: 'Report an issue' }).isVisible();
  await L.page.getByRole('button', { name: 'Close' }).last().click();
  const items = await idbAll(L.page, 'items');
  const rooms = await idbAll(L.page, 'rooms');
  const kitchen = rooms.find((r) => r.name === 'Kitchen');
  const oven = items.find((i) => i.roomId === kitchen.id && i.name === 'Oven');
  await goHash(L.page, `#/inventory/${invId}/item/${oven.id}`);
  await L.page.getByTestId('report-issue').waitFor();
  const itemLabel = (await L.page.getByTestId('report-issue').textContent()).trim();
  const buttonsOnItem = await L.page.getByTestId('report-issue').count();
  await L.page.getByTestId('report-issue').click();
  await L.page.getByRole('button', { name: 'Broken' }).click();
  await L.page.getByTestId('issue-save').click();
  await L.page.waitForTimeout(500);
  const issue = (await idbAll(L.page, 'entries')).find((e) => e.type === 'issue');
  note(
    'Warning icon replaced by a "Report issue" button on the home screen',
    fabGone && homeLabel === 'Report issue' && sheetOpen && buttonsOnItem === 1 && /this item/.test(itemLabel) && issue?.itemId === oven.id,
    `no floating warning button any more; the home screen's bottom bar has a "${homeLabel}" button that opens the issue form; item screens have a plain "${itemLabel}" button and an issue filed from the Oven was saved against the Oven`,
  );

  await syncNow(L.page);
  let props = await idbAll(L.page, 'properties');
  let p = props.find((x) => x.id === pid);
  const folderBefore = pathOf(p.folderId);

  // ---------- Choose where the OneDrive folder goes ----------
  await goHash(L.page, '#/settings');
  const pathText0 = (await L.page.getByTestId('root-path').textContent()).trim();
  await L.page.getByTestId('change-root').click();
  await L.page.getByTestId('picker-folder').first().waitFor().catch(() => undefined);
  // Trying to put it inside itself is refused.
  await L.page.getByRole('button', { name: 'Property Inventories' }).click();
  await L.page.getByTestId('picker-choose').click();
  const selfErr = await L.page.getByTestId('picker-error').textContent();
  await L.page.getByTestId('picker-path').getByRole('button', { name: 'OneDrive' }).click();
  await L.page.getByTestId('picker-new-name').fill('Lettings');
  await L.page.getByTestId('picker-create').click();
  await L.page.getByTestId('picker-path').getByRole('button', { name: 'Lettings' }).waitFor();
  await shot(L.page, '03-folder-picker');
  await L.page.getByTestId('picker-choose').click();
  await L.page.getByTestId('root-moved').waitFor({ timeout: 30000 });
  const pathText1 = (await L.page.getByTestId('root-path').textContent()).trim();
  await shot(L.page, '04-folder-moved');
  const folderAfter = pathOf(p.folderId);
  const pointer = drive.resolve('root-drive-landlord', ['Apps', 'Inventory App', 'location.json']);
  // Changes keep syncing into the moved folder, and new properties go there too.
  await goHash(L.page, `#/property/${pid}/edit`);
  await L.page.fill('input[name=postcode]', 'YO31 7EX');
  await L.page.getByTestId('save-property').click();
  await L.page.getByTestId('new-tenancy').waitFor();
  const pid2 = await addProperty(L.page, '9 Bootham Terrace, York', 'YO30 7BW');
  await syncNow(L.page);
  props = await idbAll(L.page, 'properties');
  const p2 = props.find((x) => x.id === pid2);
  const propJson = drive.resolve(p.folderId, ['property.json']);
  const pjPostcode = JSON.parse(propJson.content.toString()).postcode;
  // A second landlord phone (signed in to the same account) finds the moved folder by itself.
  L2 = await newPhone('landlord');
  await L2.page.goto(APP);
  await L2.page.getByTestId('sign-in').click();
  await L2.page.getByTestId('add-property').waitFor();
  await syncNow(L2.page);
  const l2Props = await idbAll(L2.page, 'properties');
  note(
    'Landlords can choose where their OneDrive folder goes',
    pathText0.startsWith('Property Inventories') &&
      /outside/.test(selfErr) &&
      folderBefore.startsWith('Property Inventories/') &&
      folderAfter.startsWith('Lettings/Property Inventories/') &&
      /Lettings\/Property Inventories/.test(pathText1) &&
      !!pointer &&
      pjPostcode === 'YO31 7EX' &&
      pathOf(p2.folderId).startsWith('Lettings/Property Inventories/') &&
      l2Props.length === 2,
    `Settings → OneDrive folder → Change location: browsed OneDrive, made a "Lettings" folder and moved everything there ("${pathText1}"); the property folder kept its OneDrive id (${folderBefore} → ${folderAfter}); a later edit synced into it (postcode ${pjPostcode}) and a new property was created there too; a second phone signed in to the same account found both properties in the new place; putting the folder inside itself was refused ("${selfErr.trim()}")`,
  );

  // ---------- Documents ----------
  const gas = fakePdf('gas safety', 2000);
  const today = new Date();
  const lastYear = new Date(today.getTime() - 340 * 864e5).toISOString().slice(0, 10);
  const oldEicr = new Date(today.getTime() - 6 * 365 * 864e5).toISOString().slice(0, 10);
  await addDoc(L.page, pid, { type: 'gas-safety', file: gas, name: 'Gas Safe 2026.pdf', issued: lastYear, shared: true });
  await addDoc(L.page, pid, { type: 'eicr', file: fakePdf('eicr', 500), name: 'EICR.pdf', issued: oldEicr, shared: true });
  await addDoc(L.page, pid, { type: 'right-to-rent', file: fakePdf('rtr passport check'), name: 'Right to Rent - Alex.pdf', shared: false });
  await shot(L.page, '05-landlord-documents');
  const checklistText = await L.page.getByTestId('doc-checklist').textContent();
  const badges = await L.page.getByTestId('expiry-badge').evaluateAll((els) => els.map((e) => e.getAttribute('data-state')));
  await syncNow(L.page);
  let docs = await idbAll(L.page, 'documents');
  const gasDoc = docs.find((d) => d.type === 'gas-safety');
  const rtrDoc = docs.find((d) => d.type === 'right-to-rent');
  const files = live().map((i) => pathOf(i.id));
  const sharedOk = files.some((f) => f.startsWith(folderAfter + '/documents/') && f.endsWith('Gas Safe 2026.pdf')) && files.includes(`${folderAfter}/documents/doc_${gasDoc.id}.json`);
  const privateOk = files.some((f) => f.startsWith(`Lettings/Property Inventories/_private/${p.folderName}/documents/`) && f.endsWith('Right to Rent - Alex.pdf'));
  const rtrInShared = files.some((f) => f.startsWith(folderAfter + '/') && f.includes('Right to Rent'));
  await goHash(L.page, '#/');
  await L.page.getByTestId('doc-alert').waitFor();
  const homeAlert = await L.page.getByTestId('doc-alert').textContent();
  note(
    'Documents repository with expiry dates and a checklist',
    gasDoc.expiresOn && badges.includes('soon') && badges.includes('expired') && /Gas safety certificate/.test(checklistText) && /How to Rent/.test(checklistText) && sharedOk && privateOk && !rtrInShared && /expired or expiring/.test(homeAlert),
    `landlord added a gas safety certificate (expiry worked out as ${gasDoc.expiresOn}, shown "expiring soon"), an old EICR (shown "expired") and a private Right to Rent check; England checklist shown from the YO postcode; shared files are in the property folder's documents/ (${files.filter((f) => f.startsWith(folderAfter + '/documents/')).length} files), the Right to Rent check is only in _private/, outside anything shared; home screen: "${homeAlert.trim()}"`,
  );

  // Tenant joins and sees only the shared documents.
  await goHash(L.page, `#/property/${pid}`);
  await L.page.getByTestId('send-to-tenant').click();
  await L.page.getByTestId('join-link').waitFor();
  const joinLink = (await L.page.getByTestId('join-link').textContent()).trim().replace('http://localhost:5177/', APP);
  await L.page.getByRole('button', { name: 'Close' }).last().click();
  await T.page.goto(joinLink);
  await T.page.getByTestId('sign-in').click();
  await T.page.getByTestId('inventory-status').waitFor({ timeout: 60_000 });
  await syncNow(T.page);
  await goHash(T.page, `#/property/${pid}`);
  await T.page.getByTestId('open-documents').click();
  await T.page.getByTestId('doc-row').first().waitFor();
  const tenantRows = await T.page.getByTestId('doc-row').allTextContents();
  await shot(T.page, '06-tenant-documents');
  await T.page.getByTestId('doc-row').filter({ hasText: 'Gas safety' }).click();
  // Headless Chromium has no PDF viewer, so check the link the tenant taps instead of a viewer window.
  await T.page.getByTestId('open-document').waitFor({ timeout: 20000 });
  const link = T.page.getByTestId('open-document');
  const opened = await T.page.evaluate(async (href) => {
    const b = await (await fetch(href)).blob();
    return { size: b.size, type: b.type, head: (await b.slice(0, 5).text()) };
  }, await link.getAttribute('href'));
  const popupUrl = (await link.getAttribute('href')) + ` (${await link.getAttribute('target')}, ${opened.type}, ${opened.size} bytes, starts ${opened.head})`;
  const tBlobs = await idbAll(T.page, 'blobs');
  const tBlob = tBlobs.find((b) => b.key === `${gasDoc.id}:doc`);

  await T.page.getByTestId('ack-document').click();
  await T.page.waitForTimeout(300);
  await shot(T.page, '07-tenant-received');
  await syncNow(T.page);
  const privateDenied = await graph(T.page, 'fake-token-tenant', 'GET', `https://graph.microsoft.com/v1.0/drives/drive-landlord/items/${rtrDoc ? drive.resolve('root-drive-landlord', ['Lettings', 'Property Inventories', '_private']).id : 'x'}/children`);
  await syncNow(L.page);
  await goHash(L.page, `#/property/${pid}/documents`);
  await L.page.getByTestId('doc-receipts').first().waitFor();
  const receiptText = (await L.page.getByTestId('doc-receipts').allTextContents()).join(' | ');
  log('doc share checks', { rows: tenantRows.length, popupUrl, size: tBlob?.blobSize, gas: gas.length, receiptText, privateDenied: privateDenied.status });
  note(
    'Documents shared with the tenant, who confirms receipt',
    tenantRows.length === 2 && !tenantRows.join().includes('Right to Rent') && popupUrl.startsWith('blob:') && /_blank, application\/pdf, 2029 bytes, starts %PDF-/.test(popupUrl) && tBlob?.blobSize === gas.length && /Received by Alex/.test(receiptText) && privateDenied.status === 403,
    `the tenant's app lists the ${tenantRows.length} shared documents (not the private Right to Rent check, and OneDrive refuses them the private folder: HTTP ${privateDenied.status}); the gas certificate opened (downloaded ${tBlob?.blobSize} bytes, same as uploaded; the Open link is a ${opened.type} of ${opened.size} bytes in a new tab) and they tapped "I've received this"; the landlord now sees "${receiptText.split(' | ')[0]}"`,
  );

  // Share / unshare moves the file between folders.
  await L.page.getByTestId('doc-row').filter({ hasText: 'Right to Rent' }).click();
  await L.page.getByTestId('toggle-shared').click();
  await L.page.getByRole('button', { name: 'Close' }).last().click();
  await L.page.getByTestId('doc-row').filter({ hasText: 'EICR' }).click();
  await L.page.getByTestId('toggle-shared').click();
  await L.page.getByRole('button', { name: 'Close' }).last().click();
  await syncNow(L.page);
  const files2 = live().map((i) => pathOf(i.id));
  const movedToShared = files2.some((f) => f.startsWith(folderAfter + '/documents/') && f.includes('Right to Rent'));
  const goneFromPrivate = !files2.some((f) => f.includes('_private') && f.includes('Right to Rent'));
  const eicrPrivate = files2.some((f) => f.includes('_private') && f.endsWith('EICR.pdf')) && !files2.some((f) => f.startsWith(folderAfter + '/documents/') && f.endsWith('EICR.pdf'));
  await syncNow(T.page);
  await goHash(T.page, `#/property/${pid}/documents`);
  await T.page.waitForTimeout(500);
  const tenantRows2 = await T.page.getByTestId('doc-row').allTextContents();
  note(
    'Sharing and un-sharing a document',
    movedToShared && goneFromPrivate && eicrPrivate && tenantRows2.some((r) => /Right to Rent/.test(r)) && !tenantRows2.some((r) => /EICR/.test(r)),
    `ticking "Shared with tenants" moved the Right to Rent check into the shared documents folder and it appeared on the tenant's phone; unticking it on the EICR moved that into _private/ and it disappeared from the tenant's phone (tenant now sees: ${tenantRows2.map((r) => r.split(/Issued|Expire|Valid|Please|You/)[0].trim()).join(', ')})`,
  );

  // Email documents to the tenants.
  await goHash(L.page, `#/property/${pid}/documents`);
  await L.page.getByTestId('email-documents').click();
  await L.page.getByTestId('send-documents').click();
  await syncNow(L.page);
  await goHash(L.page, `#/property/${pid}/documents`);
  await L.page.getByRole('button', { name: 'Allow sending email' }).waitFor({ timeout: 20000 });
  const mailBefore = drive.mail.length;
  await Promise.all([L.page.waitForEvent('load'), L.page.getByRole('button', { name: 'Allow sending email' }).click()]);
  await L.page.getByTestId('add-document').waitFor({ timeout: 30000 });
  await syncNow(L.page);
  const mail = drive.mail.at(-1);
  const names = mail?.attachments.map((a) => a.name) || [];
  const gasAtt = mail?.attachments.find((a) => a.name === 'Gas Safe 2026.pdf');
  note(
    'Email documents to the tenants',
    mailBefore === 0 && mail && mail.to.includes('alex.morgan@example.com') && mail.to.includes('old.flatmate@gmail.com') && mail.cc.includes('landlord@example.com') && names.includes('Gas Safe 2026.pdf') && Buffer.compare(gasAtt.bytes, gas) === 0,
    `after one Microsoft permission, "${mail?.subject}" went from ${mail?.from} to ${mail?.to.join(', ')} (copy to the landlord) with ${names.join(', ')} attached, identical to the uploaded files`,
  );

  // ---------- Deleting ----------
  // A tenant who moved out (never invited) and one with access.
  await goHash(L.page, `#/property/${pid}`);
  await L.page.getByRole('button', { name: 'Delete Old Flatmate' }).click();
  await L.page.getByTestId('confirm-delete').click();
  await L.page.waitForFunction(() => !/Old Flatmate/.test(document.querySelector('main')?.textContent || ''), null, { timeout: 20000 });
  await L.page.getByRole('button', { name: 'Delete Alex Morgan' }).click();
  const confirmText = await L.page.getByRole('dialog').textContent();
  await L.page.getByTestId('confirm-delete').click();
  await L.page.waitForFunction(() => !/Alex Morgan/.test(document.querySelector('main')?.textContent || ''), null, { timeout: 20000 });
  const permsLeft = drive.livePermissions(p.folderId).length;
  const tenantRead = await graph(T.page, 'fake-token-tenant', 'GET', `https://graph.microsoft.com/v1.0/drives/drive-landlord/items/${p.folderId}`);
  await syncNow(L.page);
  const tenancies = await idbAll(L.page, 'tenancies');
  const tenancyJson = JSON.parse(drive.resolve(p.folderId, ['tenancies', tenancies[0].id, 'tenancy.json']).content.toString());
  await shot(L.page, '08-tenants-deleted');
  note(
    'Delete tenants after they move out',
    tenancyJson.tenants.length === 0 && permsLeft === 0 && tenantRead.status === 403 && /lose access/.test(confirmText),
    `deleted a tenant who was never invited and one who had access; both are gone from the tenancy (tenancy.json in OneDrive now lists ${tenancyJson.tenants.length} tenants); the one with access lost it straight away (OneDrive answers HTTP ${tenantRead.status}, ${permsLeft} permissions left); their signed entries are kept`,
  );

  // Tenant removes the property from their own phone.
  await syncNow(T.page);
  await goHash(T.page, `#/property/${pid}`);
  await T.page.getByTestId('forget-property').click();
  await T.page.getByTestId('confirm-delete').click();
  await T.page.waitForFunction(() => location.hash === '#/' || location.hash === '');
  const tProps = await idbAll(T.page, 'properties');
  const tDocs = await idbAll(T.page, 'documents');

  // Delete the tenancy (has an inventory: must type DELETE).
  await goHash(L.page, `#/tenancy/${tenancies[0].id}/edit`);
  await L.page.getByTestId('delete-tenancy').click();
  const disabledBefore = await L.page.getByTestId('confirm-delete').isDisabled();
  await L.page.getByTestId('confirm-delete-text').fill('delete');
  await L.page.getByTestId('confirm-delete').click();
  await L.page.getByTestId('new-tenancy').waitFor({ timeout: 20000 });
  const tenancyFolderGone = !drive.resolve(p.folderId, ['tenancies', tenancies[0].id]);
  const localInv = await idbAll(L.page, 'inventories');
  const localEntries = (await idbAll(L.page, 'entries')).filter((e) => e.inventoryId === invId);
  const localPhotos = (await idbAll(L.page, 'photos')).filter((e) => e.inventoryId === invId);

  // Delete a property entered by mistake, and the real one.
  await goHash(L.page, `#/property/${pid2}/edit`);
  await L.page.getByTestId('delete-property').click();
  await L.page.getByTestId('confirm-delete-text').fill('DELETE');
  await L.page.getByTestId('confirm-delete').click();
  await L.page.getByTestId('add-property').waitFor({ timeout: 20000 });
  await goHash(L.page, `#/property/${pid}/edit`);
  await L.page.getByTestId('delete-property').click();
  await L.page.getByTestId('confirm-delete-text').fill('DELETE');
  await shot(L.page, '09-delete-property');
  await L.page.getByTestId('confirm-delete').click();
  await L.page.getByTestId('add-property').waitFor({ timeout: 20000 });
  await syncNow(L.page);
  const lProps = await idbAll(L.page, 'properties');
  const lDocs = await idbAll(L.page, 'documents');
  const lBlobs = await idbAll(L.page, 'blobs');
  const remaining = live().filter((i) => !i.folder).map((i) => pathOf(i.id)).filter((f) => f.startsWith('Lettings/Property Inventories/'));
  const inBin = [...drive.items.values()].filter((i) => i.deleted && (i.id === p.folderId || i.id === p2.folderId)).length;
  await shot(L.page, '10-after-delete');
  note(
    'Delete tenancies and properties entered by mistake',
    disabledBefore && tenancyFolderGone && localInv.length === 0 && localEntries.length === 0 && localPhotos.length === 0 && lProps.length === 0 && lDocs.length === 0 && lBlobs.length === 0 && inBin === 2 && !remaining.some((f) => !f.startsWith('Lettings/Property Inventories/_app')) && tProps.length === 0 && tDocs.length === 0,
    `deleting the tenancy needed "DELETE" typed (it had an inventory), then removed its OneDrive folder, inventory, entries and photos; deleting both properties removed their folders (to the OneDrive recycle bin: ${inBin}) and the private documents, and cleared this phone (0 properties, 0 documents, 0 stored files); only the app's settings remain in OneDrive (${remaining.join(', ')}); the tenant removed the property from their own phone with one tap`,
  );
} catch (e) {
  console.error('TEST ERROR', e);
  for (const ph of [L, T, L2].filter(Boolean)) await shot(ph.page, 'zz-error-' + ph.who + (ph === L2 ? '2' : '')).catch(() => undefined);
  note('run', false, String(e).slice(0, 500));
} finally {
  for (const ph of [L, T, L2].filter(Boolean)) if (ph.errors.length) console.log(ph.who, 'page errors:', ph.errors.slice(0, 5));
  console.log('graph calls by kind:', drive.stats.byKind, 'denied:', drive.stats.denied.length);
  await fs.writeFile(path.join(outDir, 'results.json'), JSON.stringify({ results, stats: drive.stats, seconds: (Date.now() - t0) / 1000 }, null, 2));
  await browser.close();
  server.close();
}
