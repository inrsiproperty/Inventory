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
const cspViolations = [];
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
  page.on('console', (m) => /Content Security Policy|Content-Security-Policy/i.test(m.text()) && cspViolations.push(`${who}: ${m.text().slice(0, 200)}`));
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

async function idbPut(page, store, obj) {
  return page.evaluate(
    ({ store, obj }) =>
      new Promise((res, rej) => {
        const r = indexedDB.open('inventory-app');
        r.onsuccess = () => {
          const tx = r.result.transaction(store, 'readwrite');
          tx.objectStore(store).put(obj);
          tx.oncomplete = () => (r.result.close(), res(true));
          tx.onerror = () => rej(tx.error);
        };
      }),
    { store, obj },
  );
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

async function addDoc(page, propertyId, { type, file, name, issued, title, none, only }) {
  await goHash(page, `#/property/${propertyId}/documents`);
  await page.getByTestId('add-document').click();
  await page.getByTestId('doc-file').setInputFiles({ name, mimeType: 'application/pdf', buffer: file });
  await page.getByTestId('doc-type').selectOption(type);
  if (title) await page.getByTestId('doc-title').fill(title);
  if (issued) await page.getByTestId('doc-issued').fill(issued);
  if (none || only) for (const box of await page.locator('[data-testid^=issue-all-]').all()) if (await box.isChecked()) await box.uncheck();
  if (only) await page.getByRole('checkbox', { name: `Only ${only}` }).check();
  await page.getByTestId('save-document').click();
  await page.getByTestId('save-document').waitFor({ state: 'detached' });
}

const L = await newPhone('landlord');
const T = await newPhone('tenant');
const S = await newPhone('stranger'); // here: Alex's joint tenant, Sam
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
    ['Sam Stranger', 'sam.stranger@example.com'],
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

  // ---------- Documents: issued to tenancies and to individual tenants ----------
  const G = 'https://graph.microsoft.com/v1.0';
  // An earlier tenancy at the same property, now ended (its tenant must never see the new tenants' things).
  await addTenancy(L.page, pid, [['Old Tenant', 'old.tenant@gmail.com']]);
  let tens = await idbAll(L.page, 'tenancies');
  const tA = tens.find((t) => t.tenants.some((x) => x.email === 'alex.morgan@example.com'));
  const tB = tens.find((t) => t.tenants.some((x) => x.email === 'old.tenant@gmail.com'));
  await idbPut(L.page, 'tenancies', { ...tB, status: 'ended', startDate: '2024-01-01', dirty: 1 });
  await goHash(L.page, '#/');
  await L.page.reload();
  await L.page.getByTestId('add-property').waitFor();

  // Tenancy agreement, added on tenancy A's card: goes to everyone on A, and only A.
  await goHash(L.page, `#/property/${pid}`);
  const contractBtn = L.page.getByTestId('add-tenancy-contract');
  await contractBtn.first().waitFor();
  // The card for tenancy A is the one listing Alex.
  await L.page.getByTestId('add-tenancy-contract').first().click(); // tenancy A is listed first (newest)
  const contract = fakePdf('AST agreement 12 months', 3000);
  await L.page.getByTestId('doc-file').setInputFiles({ name: 'Tenancy agreement - Gillygate.pdf', mimeType: 'application/pdf', buffer: contract });
  const contractPicker = await L.page.getByTestId('issue-picker').textContent();
  await L.page.getByTestId('save-document').click();
  await L.page.getByTestId('tenancy-contract').waitFor();
  const contractOnCard = await L.page.getByTestId('tenancy-contract').textContent();
  await shot(L.page, '05-tenancy-contract');

  const gas = fakePdf('gas safety', 2000);
  const today = new Date();
  const lastYear = new Date(today.getTime() - 340 * 864e5).toISOString().slice(0, 10);
  const oldEicr = new Date(today.getTime() - 6 * 365 * 864e5).toISOString().slice(0, 10);
  // Gas: defaults to everyone on the current tenancy (A).
  await addDoc(L.page, pid, { type: 'gas-safety', file: gas, name: 'Gas Safe 2026.pdf', issued: lastYear });
  // EICR: kept to the landlord.
  await addDoc(L.page, pid, { type: 'eicr', file: fakePdf('eicr', 500), name: 'EICR.pdf', issued: oldEicr, none: true });
  // Right to Rent check: Alex only.
  await addDoc(L.page, pid, { type: 'right-to-rent', file: fakePdf('rtr passport check'), name: 'Right to Rent - Alex.pdf', only: 'Alex Morgan' });
  await shot(L.page, '06-landlord-documents');
  const checklistText = await L.page.getByTestId('doc-checklist').textContent();
  const badges = await L.page.getByTestId('expiry-badge').evaluateAll((els) => els.map((e) => e.getAttribute('data-state')));
  const issuedText = (await L.page.getByTestId('doc-issued-to').allTextContents()).join(' | ');
  await syncNow(L.page);
  await syncNow(L.page);
  props = await idbAll(L.page, 'properties');
  p = props.find((x) => x.id === pid);
  let docs = await idbAll(L.page, 'documents');
  const byType = (t) => docs.find((d) => d.type === t);
  const files = () => live().filter((i) => !i.folder).map((i) => pathOf(i.id));
  const pf = pathOf(p.folderId);
  const lib = files().filter((f) => f.startsWith(pf + '/documents/'));
  const alexDir = `${pf}/issued/${tA.id}/alex-morgan-at-example-com/`;
  const samDir = `${pf}/issued/${tA.id}/sam-stranger-at-example-com/`;
  const alexFiles = files().filter((f) => f.startsWith(alexDir)).map((f) => f.slice(alexDir.length));
  const samFiles = files().filter((f) => f.startsWith(samDir)).map((f) => f.slice(samDir.length));
  const oldTenantFiles = files().filter((f) => f.includes(`/issued/${tB.id}/`));
  note(
    'Documents issued per tenancy and per tenant, with a tenancy agreement on each tenancy',
    /Tenancy agreement/.test(contractOnCard) &&
      !/Old Tenant/.test(contractPicker) &&
      byType('tenancy-agreement').tenancyId === tA.id &&
      lib.filter((f) => !f.endsWith('.json')).length === 5 &&
      alexFiles.some((f) => f.endsWith('Tenancy agreement - Gillygate.pdf')) &&
      alexFiles.some((f) => f.endsWith('Gas Safe 2026.pdf')) &&
      alexFiles.some((f) => f.endsWith('Right to Rent - Alex.pdf')) &&
      alexFiles.some((f) => /Assured periodic tenancies/.test(f)) &&
      samFiles.some((f) => f.endsWith('Gas Safe 2026.pdf')) &&
      samFiles.some((f) => f.endsWith('Tenancy agreement - Gillygate.pdf')) &&
      !samFiles.some((f) => /Right to Rent|EICR/.test(f)) &&
      !alexFiles.some((f) => /EICR/.test(f)) &&
      oldTenantFiles.length === 0 &&
      badges.includes('soon') &&
      badges.includes('expired') &&
      byType('gas-safety').sha256?.length === 64,
    `tenancy agreement added on the tenancy's own card ("${contractOnCard.trim()}") and offered only to that tenancy; gas certificate to everyone on it, Right to Rent check to Alex only, EICR kept private ("${issuedText}"). OneDrive: all 5 originals (including the official tenant guide added automatically) in the landlord's library; Alex's folder holds ${alexFiles.filter((f) => !f.endsWith('.json')).length} copies (agreement, guide, gas, his Right to Rent), Sam's holds ${samFiles.filter((f) => !f.endsWith('.json')).length} (agreement, guide, gas), the earlier tenant's holds none; every file has a SHA-256 fingerprint; expiry warnings shown`,
  );

  // ---------- Official documents fetched from GOV.UK / gov.scot ----------
  const manifest = JSON.parse(await fs.readFile(path.join(dist, 'gov-docs', 'manifest.json'), 'utf8'));
  const engGuide = manifest.docs.find((g) => g.key === 'eng-apt-tenant-guide');
  const guideDoc = docs.find((d) => d.govKey === 'eng-apt-tenant-guide' && d.tenancyId === tA.id);
  const guideBytes = drive.resolve(p.folderId, ['documents', guideDoc.storedName])?.content;
  const guideSha = guideBytes && (await import('node:crypto')).createHash('sha256').update(guideBytes).digest('hex');
  const oldTenancyGuide = docs.some((d) => d.govKey && d.tenancyId === tB.id);
  await goHash(L.page, `#/property/${pid}/documents`);
  await L.page.getByTestId('gov-docs').waitFor();
  const govCard1 = await L.page.getByTestId('gov-docs').textContent();
  await shot(L.page, '06b-official-documents');
  // GOV.UK publishes a new version: the card says so and one tap gives it to the tenancy.
  const newer = { ...manifest, docs: manifest.docs.map((g) => (g.key === 'eng-apt-tenant-guide' ? { ...g, version: '2027-01-15T09:00:00+00:00', updatedAt: '2027-01-15T09:00:00+00:00' } : g)) };
  await fs.writeFile(path.join(dist, 'gov-docs', 'manifest.json'), JSON.stringify(newer));
  await L.page.reload();
  await L.page.getByTestId('gov-docs').waitFor();
  const govCard2 = await L.page.getByTestId('gov-docs').textContent();
  await L.page.getByTestId('gov-doc').filter({ hasText: 'Assured periodic' }).getByTestId('add-gov-doc').first().click();
  await L.page.waitForFunction(() => /has the latest/.test(document.querySelector('[data-testid=gov-docs]')?.textContent || ''), null, { timeout: 20000 });
  const guides = (await idbAll(L.page, 'documents')).filter((d) => d.govKey === 'eng-apt-tenant-guide' && d.tenancyId === tA.id);
  await fs.writeFile(path.join(dist, 'gov-docs', 'manifest.json'), JSON.stringify(manifest)); // put the real one back
  // A Scottish property gets the Scottish notes instead.
  const pidScot = await addProperty(L.page, '2/1, 40 Paisley Road West, Glasgow', 'G51 1HQ');
  await addTenancy(L.page, pidScot, [['Morag Scot', 'morag@example.com']]);
  await syncNow(L.page);
  const scotDocs = (await idbAll(L.page, 'documents')).filter((d) => d.propertyId === pidScot);
  note(
    'The latest official documents are added to each new tenancy',
    guideDoc && guideDoc.govVersion === engGuide.version && guideDoc.issue?.[0]?.tenancyId === tA.id && guideSha === engGuide.sha256 &&
      !oldTenancyGuide && /has the latest/.test(govCard1) && /older version/.test(govCard2) && guides.length === 2 && guides.find((d) => d.govVersion === '2027-01-15T09:00:00+00:00')?.issue?.length === 1 && guides.find((d) => d.govVersion !== '2027-01-15T09:00:00+00:00')?.issue?.length === 0 &&
      scotDocs.length === 1 && scotDocs[0].govKey === 'scot-easy-read-notes' && !scotDocs.some((d) => d.type === 'tenant-guide'),
    `new tenancy in York got "${engGuide.title}" (GOV.UK version of ${engGuide.updatedAt?.slice(0, 10)}, identical to the copy fetched from GOV.UK, issued to everyone on it); the ended tenancy got nothing; when a newer version appeared the Documents page said "older version" and one tap gave the tenancy the new one (the old copy is kept in the library as a record and taken back from the tenants); a new Glasgow tenancy got "${scotDocs[0]?.title}" from gov.scot instead`,
  );

  // ---------- Send to the joint tenants; each joins ----------
  await goHash(L.page, `#/property/${pid}`);
  await L.page.getByTestId('send-to-tenant').first().click();
  await L.page.getByTestId('join-link').waitFor();
  const joinLink = (await L.page.getByTestId('join-link').textContent()).trim().replace('http://localhost:5177/', APP);
  await L.page.getByRole('button', { name: 'Close' }).last().click();
  await syncNow(L.page); // grants each tenant their own documents folder
  tens = await idbAll(L.page, 'tenancies');
  const tA2 = tens.find((t) => t.id === tA.id);
  const alexFolder = tA2.tenants.find((x) => x.email === 'alex.morgan@example.com').docsFolderId;
  const samFolder = tA2.tenants.find((x) => x.email === 'sam.stranger@example.com').docsFolderId;
  const libId = drive.resolve(p.folderId, ['documents']).id;
  const tBFolder = drive.resolve(p.folderId, ['tenancies', tB.id]).id;
  for (const ph of [T, S]) {
    await ph.page.goto(joinLink);
    await ph.page.getByTestId('sign-in').click();
    await ph.page.getByTestId('inventory-status').waitFor({ timeout: 60_000 });
    await syncNow(ph.page);
    await syncNow(ph.page);
  }
  const tDocs = await idbAll(T.page, 'documents');
  const sDocs = await idbAll(S.page, 'documents');
  const probe = async (ph, token, method, url, body) => (await graph(ph.page, token, method, url, body, body ? { 'Content-Type': 'application/pdf' } : {})).status;
  const checks = {
    alexPropertyFolder: await probe(T, 'fake-token-tenant', 'GET', `${G}/drives/${p.driveId}/items/${p.folderId}`),
    alexLibrary: await probe(T, 'fake-token-tenant', 'GET', `${G}/drives/${p.driveId}/items/${libId}/children`),
    alexOldTenancy: await probe(T, 'fake-token-tenant', 'GET', `${G}/drives/${p.driveId}/items/${tBFolder}/children`),
    samAlexDocs: await probe(S, 'fake-token-stranger', 'GET', `${G}/drives/${p.driveId}/items/${alexFolder}/children`),
    alexOwnDocs: await probe(T, 'fake-token-tenant', 'GET', `${G}/drives/${p.driveId}/items/${alexFolder}/children`),
    alexWriteOwnDocs: await probe(T, 'fake-token-tenant', 'PUT', `${G}/drives/${p.driveId}/items/${alexFolder}:/Gas Safe 2026.pdf:/content`, 'forged'),
    alexDeleteCopy: await probe(T, 'fake-token-tenant', 'DELETE', `${G}/drives/${p.driveId}/items/${drive.resolve(alexFolder, [alexFiles.find((f) => f.endsWith('Gas Safe 2026.pdf'))]).id}`),
  };
  note(
    'Each tenant only reaches their own tenancy and their own documents, read-only',
    tDocs.length === 4 &&
      sDocs.length === 3 &&
      !sDocs.some((d) => d.type === 'right-to-rent') &&
      checks.alexPropertyFolder === 403 &&
      checks.alexLibrary === 403 &&
      checks.alexOldTenancy === 403 &&
      checks.samAlexDocs === 403 &&
      checks.alexOwnDocs === 200 &&
      checks.alexWriteOwnDocs === 403 &&
      checks.alexDeleteCopy === 403 &&
      alexFolder !== samFolder,
    `Alex's phone has ${tDocs.length} documents (${tDocs.map((d) => d.title).join(', ')}); Sam's has ${sDocs.length} (no Right to Rent check). OneDrive answers: Alex on the whole property folder ${checks.alexPropertyFolder}, on the landlord's document library ${checks.alexLibrary}, on the earlier tenancy ${checks.alexOldTenancy}; Sam on Alex's documents ${checks.samAlexDocs}; Alex reading his own documents ${checks.alexOwnDocs}, overwriting one ${checks.alexWriteOwnDocs}, deleting one ${checks.alexDeleteCopy}`,
  );

  // Alex opens and confirms the tenancy agreement.
  await goHash(T.page, `#/property/${pid}`);
  const tenantContractRow = await T.page.getByTestId('tenancy-contract').textContent();
  await goHash(T.page, `#/property/${pid}/documents`);
  await T.page.getByTestId('doc-row').filter({ hasText: 'Tenancy agreement' }).click();
  await T.page.getByTestId('open-document').waitFor({ timeout: 20000 });
  const opened = await T.page.evaluate(async (href) => {
    const b = await (await fetch(href)).blob();
    return { size: b.size, type: b.type };
  }, await T.page.getByTestId('open-document').getAttribute('href'));
  await T.page.getByTestId('ack-document').click();
  await T.page.waitForTimeout(300);
  await shot(T.page, '07-tenant-documents');
  await syncNow(T.page);
  await syncNow(L.page);
  await goHash(L.page, `#/property/${pid}/documents`);
  await L.page.getByTestId('doc-row').filter({ hasText: 'Tenancy agreement' }).click();
  const receiptList = await L.page.getByTestId('receipt-list').textContent();
  await shot(L.page, '08-landlord-issue-status');
  note(
    'Tenants open and confirm; the landlord sees who has what',
    /Tenancy agreement/.test(tenantContractRow) && opened.size === contract.length && opened.type === 'application/pdf' && /Alex Morgan: confirmed/.test(receiptList) && /Sam Stranger: in their folder, not confirmed/.test(receiptList),
    `Alex sees the agreement on his tenancy and opened it (${opened.size} bytes, identical to the upload); landlord's view: "${receiptList.replace(/\s+/g, ' ').trim()}"`,
  );

  // Take the gas certificate back from Sam (issue to Alex only).
  await L.page.getByRole('button', { name: 'Close' }).last().click();
  await L.page.getByTestId('doc-row').filter({ hasText: 'Gas safety' }).click();
  await L.page.getByTestId(`issue-all-${tA.id}`).uncheck();
  await L.page.getByRole('checkbox', { name: 'Only Alex Morgan' }).check();
  await L.page.getByTestId('save-issue').click();
  await L.page.getByTestId('save-issue').waitFor({ state: 'detached' });
  await L.page.getByRole('button', { name: 'Close' }).last().click();
  await syncNow(L.page);
  await syncNow(S.page);
  const sDocs2 = await idbAll(S.page, 'documents');
  const samFiles2 = files().filter((f) => f.startsWith(samDir));
  note(
    'Un-issuing takes a document back from one tenant',
    sDocs2.length === 2 && sDocs2.every((d) => ['tenancy-agreement', 'tenant-guide'].includes(d.type)) && !samFiles2.some((f) => f.includes('Gas Safe')),
    `after the landlord switched the gas certificate to "Alex only", its copy left Sam's folder and Sam's phone now lists only: ${sDocs2.map((d) => d.title).join(', ')}`,
  );

  // Email: each tenant gets only what's issued to them.
  await goHash(L.page, `#/property/${pid}/documents`);
  await L.page.getByTestId('email-documents').click();
  await L.page.getByTestId('send-documents').click();
  await syncNow(L.page);
  await goHash(L.page, `#/property/${pid}/documents`);
  await L.page.getByRole('button', { name: 'Allow sending email' }).waitFor({ timeout: 20000 });
  await Promise.all([L.page.waitForEvent('load'), L.page.getByRole('button', { name: 'Allow sending email' }).click()]);
  await L.page.getByTestId('add-document').waitFor({ timeout: 30000 });
  await syncNow(L.page);
  const toAlex = drive.mail.find((m) => m.to.includes('alex.morgan@example.com'));
  const toSam = drive.mail.find((m) => m.to.includes('sam.stranger@example.com'));
  const names = (m) => (m?.attachments || []).map((a) => a.name).sort();
  note(
    'Emailing documents sends each tenant only their own',
    names(toAlex).length === 4 && names(toSam).length === 2 && names(toSam).includes('Tenancy agreement - Gillygate.pdf') && !names(toSam).some((n) => /Right to Rent|Gas/.test(n)) && !drive.mail.some((m) => m.to.length > 1) && Buffer.compare(toAlex.attachments.find((a) => a.name === 'Gas Safe 2026.pdf').bytes, gas) === 0,
    `one email per tenant: Alex got ${names(toAlex).join(', ')}; Sam got ${names(toSam).join(', ')}; nobody was sent someone else's Right to Rent check`,
  );

  // ---------- Access check and tamper notes ----------
  await goHash(L.page, `#/property/${pid}/access`);
  await L.page.locator('[data-testid=access-ok], [data-testid=access-problems] >> nth=0').first().waitFor({ timeout: 30000 });
  const okBefore = await L.page.getByTestId('access-ok').count();
  const expectedText = await L.page.getByTestId('access-expected').textContent();
  // Someone shares the landlord's library (e.g. by mistake in the OneDrive app), and a tenant drops an odd file in.
  await graph(L.page, 'fake-token', 'POST', `${G}/drives/${p.driveId}/items/${libId}/invite`, JSON.stringify({ recipients: [{ email: 'old.tenant@gmail.com' }], requireSignIn: true, sendInvitation: true, roles: ['read'] }), { 'Content-Type': 'application/json' });
  const tAFolder = tA2.folderId;
  await probe(T, 'fake-token-tenant', 'PUT', `${G}/drives/${p.driveId}/items/${tAFolder}:/receipts/notes.exe:/content`, 'MZ');
  await syncNow(L.page);
  await goHash(L.page, `#/property/${pid}`);
  await L.page.getByTestId('tamper-badge').waitFor({ timeout: 20000 });
  await goHash(L.page, `#/property/${pid}/access`);
  await L.page.getByTestId('remove-access').first().waitFor({ timeout: 30000 });
  const problemText = await L.page.getByTestId('access-problems').textContent();
  const tamperText = await L.page.getByTestId('tamper-list').textContent();
  await shot(L.page, '09-access-check');
  await L.page.getByTestId('remove-access').first().click();
  await L.page.getByTestId('access-ok').waitFor({ timeout: 30000 });
  note(
    'Access check finds and removes unexpected sharing',
    okBefore === 1 && /Alex Morgan|alex\.morgan/.test(expectedText) && /old\.tenant@gmail\.com/.test(problemText) && /Document library/.test(problemText) && /notes\.exe/.test(tamperText) && drive.livePermissions(libId).length === 0,
    `"Who has access" listed only the expected people at first (${expectedText.replace(/\s+/g, ' ').trim().slice(0, 160)}…); after the library was shared with old.tenant@gmail.com outside the app it flagged "${problemText.replace(/\s+/g, ' ').trim().slice(0, 110)}…", and one tap removed it; it also noted the file a tenant added ("${tamperText.trim().slice(0, 70)}")`,
  );

  // Moving the main folder into a shared folder is refused.
  const fam = JSON.parse((await graph(L.page, 'fake-token', 'POST', `${G}/drives/drive-landlord/items/root-drive-landlord/children`, JSON.stringify({ name: 'Family share', folder: {} }), { 'Content-Type': 'application/json' })).text);
  await graph(L.page, 'fake-token', 'POST', `${G}/drives/drive-landlord/items/${fam.id}/invite`, JSON.stringify({ recipients: [{ email: 'sam.stranger@example.com' }], requireSignIn: true, sendInvitation: true, roles: ['write'] }), { 'Content-Type': 'application/json' });
  await goHash(L.page, '#/settings');
  await L.page.getByTestId('change-root').click();
  await L.page.getByTestId('picker-folder').filter({ hasText: 'Family share' }).click();
  await L.page.getByTestId('picker-choose').click();
  const sharedErr = await L.page.getByTestId('picker-error').textContent();
  await L.page.getByRole('button', { name: 'Close' }).last().click();
  const stillThere = pathOf(p.folderId).startsWith('Lettings/');
  note(
    'The main folder can\'t be moved into a shared folder',
    /shared with other people/.test(sharedErr) && stillThere,
    `choosing a folder shared with someone else was refused: "${sharedErr.trim()}"`,
  );

  // ---------- Older properties: whole-property sharing is moved to the tenancy folder ----------
  const pid3 = await addProperty(L.page, '3 Old Share Street, York', 'YO1 7AA');
  await addTenancy(L.page, pid3, [['Alex Morgan', 'alex.morgan@example.com']]);
  await syncNow(L.page);
  let p3 = (await idbAll(L.page, 'properties')).find((x) => x.id === pid3);
  const t3 = (await idbAll(L.page, 'tenancies')).find((t) => t.propertyId === pid3);
  // Make it look like a property shared the old way.
  await idbPut(L.page, 'properties', { ...p3, sharingV2: false });
  await idbPut(L.page, 'tenancies', { ...t3, tenants: t3.tenants.map((x) => ({ ...x, invitedAt: new Date().toISOString() })), dirty: 1 });
  await graph(L.page, 'fake-token', 'POST', `${G}/drives/${p3.driveId}/items/${p3.folderId}/invite`, JSON.stringify({ recipients: [{ email: 'alex.morgan@example.com' }], requireSignIn: true, sendInvitation: true, roles: ['write'] }), { 'Content-Type': 'application/json' });
  await T.page.goto(APP + `#/join/${p3.driveId}/${p3.folderId}`);
  await T.page.waitForFunction(() => !location.hash.startsWith('#/join'), null, { timeout: 30000 });
  await syncNow(T.page);
  const before3 = (await idbAll(T.page, 'properties')).find((x) => x.id === pid3);
  await goHash(L.page, '#/');
  await L.page.reload();
  await L.page.getByTestId('add-property').waitFor();
  await syncNow(L.page);
  const t3Folder = drive.resolve(p3.folderId, ['tenancies', t3.id]).id;
  const propPerms = drive.livePermissions(p3.folderId).length;
  const tenancyPerms = drive.livePermissions(t3Folder).map((x) => x.email);
  await syncNow(T.page);
  const after3 = (await idbAll(T.page, 'properties')).find((x) => x.id === pid3);
  note(
    'Properties shared the old way are moved to per-tenancy sharing',
    !!before3 && propPerms === 0 && tenancyPerms.includes('alex.morgan@example.com') && after3.folderId === t3Folder && after3.shareTenancyId === t3.id && !after3.accessRevoked,
    `a property whose whole folder had been shared with Alex: the landlord's next sync shared just the tenancy folder with him and removed the whole-folder share (${propPerms} left); Alex's phone noticed, switched to the tenancy folder by itself and kept working (access ended: ${!!after3.accessRevoked})`,
  );

  // ---------- Deleting ----------
  // Sam moves out: delete him from the tenancy.
  await goHash(L.page, `#/property/${pid}`);
  await L.page.getByRole('button', { name: 'Delete Sam Stranger' }).click();
  const confirmText = await L.page.getByRole('dialog').textContent();
  await L.page.getByTestId('confirm-delete').click();
  await L.page.waitForFunction(() => !/Sam Stranger/.test(document.querySelector('main')?.textContent || ''), null, { timeout: 20000 });
  const samTenancy = await probe(S, 'fake-token-stranger', 'GET', `${G}/drives/${p.driveId}/items/${tAFolder}`);
  const samDocsGone = !drive.resolve(p.folderId, ['issued', tA.id, 'sam-stranger-at-example-com']);
  await syncNow(L.page);
  tens = await idbAll(L.page, 'tenancies');
  const tenancyJson = JSON.parse(drive.resolve(p.folderId, ['tenancies', tA.id, 'tenancy.json']).content.toString());
  await shot(L.page, '10-tenant-deleted');
  note(
    'Delete tenants after they move out',
    tenancyJson.tenants.length === 1 && samTenancy === 403 && samDocsGone && /lose access/.test(confirmText) && /taken back/.test(confirmText),
    `deleted Sam from the joint tenancy: tenancy.json now lists ${tenancyJson.tenants.length} tenant; OneDrive refuses Sam straight away (HTTP ${samTenancy}) and his documents folder is gone; Alex is unaffected`,
  );

  // Tenant removes the property from their own phone.
  await syncNow(T.page);
  await goHash(T.page, `#/property/${pid3}`);
  await T.page.getByTestId('forget-property').click();
  await T.page.getByTestId('confirm-delete').click();
  await T.page.waitForFunction(() => location.hash === '#/' || location.hash === '');
  const tProps = await idbAll(T.page, 'properties');

  // Delete the old tenancy, then both properties.
  await goHash(L.page, `#/tenancy/${tB.id}/edit`);
  await L.page.getByTestId('delete-tenancy').click();
  await L.page.getByTestId('confirm-delete').click();
  await L.page.getByTestId('new-tenancy').waitFor({ timeout: 20000 });
  const tenancyFolderGone = !drive.resolve(p.folderId, ['tenancies', tB.id]);
  await goHash(L.page, `#/tenancy/${tA.id}/edit`);
  await L.page.getByTestId('delete-tenancy').click();
  const disabledBefore = await L.page.getByTestId('confirm-delete').isDisabled();
  await L.page.getByTestId('confirm-delete-text').fill('delete');
  await L.page.getByTestId('confirm-delete').click();
  await L.page.getByTestId('new-tenancy').waitFor({ timeout: 20000 });
  const localInv = await idbAll(L.page, 'inventories');
  const contractGone = !(await idbAll(L.page, 'documents')).some((d) => d.type === 'tenancy-agreement' && !d.deleted);
  for (const id of [pid2, pid3, pid, pidScot]) {
    await goHash(L.page, `#/property/${id}/edit`);
    await L.page.getByTestId('delete-property').click();
    await L.page.getByTestId('confirm-delete-text').fill('DELETE');
    await L.page.getByTestId('confirm-delete').click();
    await L.page.getByTestId('add-property').waitFor({ timeout: 20000 });
  }
  await syncNow(L.page);
  const lProps = await idbAll(L.page, 'properties');
  const lDocs = await idbAll(L.page, 'documents');
  const lBlobs = await idbAll(L.page, 'blobs');
  const remaining = files().filter((f) => f.startsWith('Lettings/Property Inventories/'));
  note(
    'Delete tenancies and properties entered by mistake',
    tenancyFolderGone && disabledBefore && localInv.length === 0 && contractGone && lProps.length === 0 && lDocs.length === 0 && lBlobs.length === 0 && remaining.every((f) => f.includes('/_app/')) && !tProps.some((x) => x.id === pid3),
    `deleted the earlier tenancy, then the current one (it had an inventory, so "DELETE" had to be typed; its tenancy agreement went with it), then all three properties: their folders went to the OneDrive recycle bin and this phone holds 0 properties, 0 documents, 0 stored files; only the app's settings remain in OneDrive; the tenant removed a property from their own phone`,
  );

  // ---------- Sign out and remove everything from a phone ----------
  await goHash(S.page, '#/settings');
  await S.page.getByTestId('wipe-phone').click();
  await Promise.all([S.page.waitForEvent('load'), S.page.getByTestId('confirm-delete').click()]);
  await S.page.getByTestId('sign-in').waitFor({ timeout: 20000 });
  const wiped = { props: (await idbAll(S.page, 'properties')).length, docs: (await idbAll(S.page, 'documents')).length, blobs: (await idbAll(S.page, 'blobs')).length, entries: (await idbAll(S.page, 'entries')).length };
  note(
    'Sign out and remove everything from this phone',
    wiped.props + wiped.docs + wiped.blobs + wiped.entries === 0,
    `Sam's phone after "Sign out and remove everything": ${wiped.props} properties, ${wiped.entries} entries, ${wiped.docs} documents, ${wiped.blobs} stored files, and back at the sign-in screen`,
  );

  const csp = await L.page.evaluate(() => document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') || '');
  note(
    'Content Security Policy is on and nothing the app does is blocked by it',
    /script-src 'self'/.test(csp) && /connect-src/.test(csp) && cspViolations.length === 0,
    `the page only runs its own scripts and only talks to Microsoft sign-in, Graph and OneDrive hosts; ${cspViolations.length} blocked requests during the whole run${cspViolations.length ? ': ' + cspViolations.slice(0, 2).join(' | ') : ''}`,
  );
} catch (e) {
  console.error('TEST ERROR', e);
  for (const ph of [L, T, S, L2].filter(Boolean)) await shot(ph.page, 'zz-error-' + ph.who + (ph === L2 ? '2' : '')).catch(() => undefined);
  note('run', false, String(e).slice(0, 500));
} finally {
  for (const ph of [L, T, S, L2].filter(Boolean)) if (ph.errors.length) console.log(ph.who, 'page errors:', ph.errors.slice(0, 5));
  console.log('graph calls by kind:', drive.stats.byKind, 'denied:', drive.stats.denied.length);
  await fs.writeFile(path.join(outDir, 'results.json'), JSON.stringify({ results, stats: drive.stats, seconds: (Date.now() - t0) / 1000 }, null, 2));
  await browser.close();
  server.close();
}
