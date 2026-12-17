// Fetches the latest official tenancy documents from GOV.UK and gov.scot and saves them in
// public/gov-docs/ with a manifest.json, so the app can add them to new tenancies.
// Runs on GitHub Actions (daily and on every deploy). Browsers can't fetch these sites directly
// (no CORS), so the app reads the copies published with the app instead.
//
// Content is Crown copyright, reused under the Open Government Licence v3.0.
// A source that fails keeps its last good copy, so a broken page never removes a document.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const outDir = path.join(root, 'public', 'gov-docs');
const UA = 'Mozilla/5.0 (compatible; InventoryApp-GovDocs/1.0; +https://github.com/inrsiproperty/Inventory)';
const OGL = 'Contains public sector information licensed under the Open Government Licence v3.0.';

/**
 * forNewTenancy: true = add to every new tenancy under these rules;
 * 'model' / 'own' = Scotland: depends on whether the Scottish Government model agreement is used.
 * false = available to add by hand (e.g. only for older tenancies).
 */
const SOURCES = [
  {
    key: 'scot-easy-read-notes',
    type: 'easy-read-notes',
    rules: 'scotland',
    title: 'Easy Read Notes for the model private residential tenancy agreement',
    note: 'Give with the Scottish Government model private residential tenancy agreement, by the day the tenancy starts. Saved from gov.scot as a PDF.',
    forNewTenancy: 'model',
    page: 'https://www.gov.scot/publications/private-residential-tenancy-model-agreement-easy-read-notes/',
    pdf: /easy[^"']*read[^"']*\.pdf/i,
    browser: true,
  },
  {
    key: 'scot-supporting-notes',
    type: 'easy-read-notes',
    rules: 'scotland',
    title: 'Private residential tenancy statutory terms: Supporting Notes',
    note: "Give with a private residential tenancy agreement that isn't the model agreement, by the day the tenancy starts. Saved from gov.scot as a PDF.",
    forNewTenancy: 'own',
    page: 'https://www.gov.scot/publications/private-residential-tenancy-statutory-terms-supporting-notes-2/',
    pdf: /(supporting|statutory)[^"']*\.pdf/i,
    browser: true,
  },
  {
    key: 'eng-apt-tenant-guide',
    type: 'tenant-guide',
    rules: 'england',
    title: 'Assured periodic tenancies: a guide for tenants',
    note: "The government's current guidance for tenants in England from 1 May 2026 (How to Rent is now only kept for older cases). Saved from GOV.UK as a PDF.",
    forNewTenancy: true,
    api: 'https://www.gov.uk/api/content/assured-periodic-tenancies-tenants',
    print: 'https://www.gov.uk/assured-periodic-tenancies-tenants/print',
    page: 'https://www.gov.uk/assured-periodic-tenancies-tenants',
  },
  {
    key: 'eng-rra-info-sheet',
    type: 'rra-info-sheet',
    rules: 'england',
    title: "The Renters' Rights Act Information Sheet 2026",
    note: 'Only for tenancies that started before 1 May 2026 with a written agreement.',
    forNewTenancy: false,
    api: 'https://www.gov.uk/api/content/government/publications/the-renters-rights-act-information-sheet-2026',
    page: 'https://www.gov.uk/government/publications/the-renters-rights-act-information-sheet-2026',
    pdf: /\.pdf/i,
  },
];

async function get(url, as = 'text') {
  const accept = as === 'json' ? 'application/json' : as === 'bytes' ? 'application/pdf,*/*;q=0.8' : 'text/html,application/xhtml+xml,*/*;q=0.8';
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: accept, 'Accept-Language': 'en-GB,en;q=0.9' }, redirect: 'follow' });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return as === 'json' ? r.json() : as === 'bytes' ? Buffer.from(await r.arrayBuffer()) : r.text();
}

const sha = (b) => createHash('sha256').update(b).digest('hex');
const abs = (href, base) => new URL(href.replace(/&amp;/g, '&'), base).toString();

/** All PDF links on a page (GOV.UK assets or gov.scot binaries). */
function pdfLinks(html, base, match) {
  const out = [];
  for (const m of html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)) {
    const href = m[1];
    if (!/\.pdf(\?|$)/i.test(href)) continue;
    if (match && !match.test(href)) continue;
    out.push(abs(href, base));
  }
  return [...new Set(out)];
}

function chrome() {
  for (const c of ['google-chrome', 'google-chrome-stable', 'chromium-browser', 'chromium']) {
    try {
      execFileSync('which', [c], { stdio: 'ignore' });
      return c;
    } catch {
      /* next */
    }
  }
  throw new Error('No Chrome to print the HTML guide to PDF');
}

/** Some sites send nothing to scripts; read the page the way a browser sees it. */
function dumpDom(url) {
  try {
    return execFileSync(chrome(), ['--headless=new', '--disable-gpu', '--no-sandbox', '--virtual-time-budget=15000', '--dump-dom', url], { timeout: 90_000, maxBuffer: 50 * 1024 * 1024 }).toString();
  } catch (e) {
    return `ERROR ${e.message}`;
  }
}

async function printToPdf(url) {
  const file = path.join(os.tmpdir(), `gov-${Date.now()}.pdf`);
  execFileSync(chrome(), ['--headless=new', '--disable-gpu', '--no-sandbox', '--no-pdf-header-footer', `--print-to-pdf=${file}`, url], { stdio: 'ignore', timeout: 120_000 });
  const b = await fs.readFile(file);
  if (b.subarray(0, 5).toString() !== '%PDF-' || b.length < 5000) throw new Error('Printed PDF looks empty');
  return b;
}

/**
 * gov.scot sends nothing to plain scripts, so use a real (headless) Chrome: read the page, then either
 * download its PDF from inside the page, or, for publications that are only web pages, print every
 * page of it and join them into one PDF.
 */
async function viaBrowser(s, previous) {
  const { default: puppeteer } = await import('puppeteer-core');
  const { PDFDocument } = await import('pdf-lib');
  const which = (c) => execFileSync('which', [c]).toString().trim();
  const browser = await puppeteer.launch({ executablePath: which(chrome()), headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.goto(s.page, { waitUntil: 'networkidle2', timeout: 90_000 });
    // The page may redirect itself once loaded; read it when it has settled.
    let links = [];
    let html = '';
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      try {
        links = await page.$$eval('a[href]', (as) => as.map((a) => ({ href: a.href, text: (a.textContent || '').trim() })));
        html = await page.content();
        break;
      } catch {
        /* navigating: try again */
      }
    }
    // "Supporting documents" opens a panel with the publication's PDF; open it and read the links again.
    try {
      const opened = await page.evaluate(() => {
        const el = [...document.querySelectorAll('a,button,summary')].find((e) => /supporting documents/i.test(e.textContent || ''));
        if (!el) return false;
        el.click();
        return true;
      });
      if (opened) {
        await new Promise((r) => setTimeout(r, 3000));
        if (!/supporting/i.test(page.url())) {
          links = links.concat(await page.$$eval('a[href]', (as) => as.map((a) => ({ href: a.href, text: (a.textContent || '').trim() }))));
          html += await page.content();
        } else {
          links = links.concat(await page.$$eval('a[href]', (as) => as.map((a) => ({ href: a.href, text: (a.textContent || '').trim() }))));
          html += await page.content();
          await page.goBack({ waitUntil: 'networkidle2' }).catch(() => undefined);
        }
      }
    } catch {
      /* fall through */
    }
    const finalUrl = page.url().replace(/supporting-documents\/?$/, '');
    const pdfs = [
      ...links.filter((l) => /\.pdf(\?|$)/i.test(l.href) && /binaries/i.test(l.href)),
      ...pdfLinks(html, finalUrl).filter((h) => /binaries/i.test(h)).map((href) => ({ href, text: '' })),
    ];
    console.log(`  ${finalUrl}: ${links.length} links, PDFs: ${pdfs.map((p) => p.href.split('/').pop()).join(', ') || 'none'}`);
    const pick = pdfs.find((l) => s.pdf.test(l.href)) || pdfs[0];
    if (pick) {
      const b64 = await page.evaluate(async (u) => {
        const r = await fetch(u, { credentials: 'include' });
        const a = new Uint8Array(await r.arrayBuffer());
        let bin = '';
        for (let i = 0; i < a.length; i += 0x8000) bin += String.fromCharCode(...a.subarray(i, i + 0x8000));
        return btoa(bin);
      }, pick.href);
      const bytes = Buffer.from(b64, 'base64');
      if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error(`Not a PDF: ${pick.href}`);
      // gov.scot shows "Last updated: 9 October 2026" on the publication page.
      const upd = /Last updated:?\s*(?:<[^>]+>\s*)*(\d{1,2} [A-Z][a-z]+ \d{4})/.exec(html)?.[1];
      const updatedAt = upd && !Number.isNaN(Date.parse(`${upd} 12:00 UTC`)) ? new Date(`${upd} 12:00 UTC`).toISOString() : undefined;
      return { bytes, sourceUrl: pick.href, updatedAt };
    }
    // A web-only publication: its sections are /pages/N/.
    const base = finalUrl.replace(/pages\/\d+\/?$/, '').replace(/\/?$/, '/');
    const pages = [...new Set(links.map((l) => l.href.split('#')[0]).filter((h) => h.startsWith(base + 'pages/')))].sort(
      (a, b) => Number(/pages\/(\d+)/.exec(a)?.[1]) - Number(/pages\/(\d+)/.exec(b)?.[1]),
    );
    console.log(`  ${finalUrl}: no PDF; ${pages.length} web pages; ${links.length} links`);
    const urls = pages.length ? pages : [finalUrl];
    const texts = [];
    for (const u of urls) {
      await page.goto(u, { waitUntil: 'networkidle2', timeout: 90_000 });
      texts.push(await page.$eval('main', (m) => m.innerText).catch(() => page.evaluate(() => document.body.innerText)));
    }
    const textHash = sha('print-v2\n' + texts.join('\n')); // bump the prefix when the print layout changes
    if (previous && previous.textHash === textHash) return { unchanged: true };
    // Join every section's content (without the site's header, menus and cookie banner) into one document.
    const parts = [];
    for (const [i, u] of urls.entries()) {
      await page.goto(u, { waitUntil: 'networkidle2', timeout: 90_000 });
      parts.push(
        await page.evaluate((first) => {
          const root = document.querySelector('.ds_layout__content') || document.querySelector('main') || document.body;
          const c = root.cloneNode(true);
          c.querySelectorAll('nav, .ds_contents-nav, .ds_sequential-nav, .ds_page-header, .ds_cookie-notification, script, style, form, button, .ds_back-to-top, .ds_feedback, aside').forEach((e) => e.remove());
          const title = first ? `<h1>${document.querySelector('h1')?.textContent || ''}</h1>` : '';
          c.querySelectorAll('a[href]').forEach((a) => a.setAttribute('href', a.href));
          return title + c.innerHTML;
        }, i === 0),
      );
    }
    const css = `body{font-family:Arial,Helvetica,sans-serif;font-size:11pt;line-height:1.45;color:#111}h1{font-size:20pt}h2{font-size:15pt;margin-top:1.4em;break-after:avoid}h3{font-size:12.5pt;break-after:avoid}a{color:#0b4f9c}table{border-collapse:collapse}td,th{border:1px solid #999;padding:4px}img{max-width:100%}`;
    await page.setContent(`<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><title>${s.title}</title><style>${css}</style></head><body>${parts.join('<hr>')}<hr><p style="font-size:9pt">Source: ${finalUrl} · ${OGL}</p></body></html>`, { waitUntil: 'load' });
    const bytes = await page.pdf({
      format: 'A4',
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: `<div style="font-size:7pt;width:100%;padding:0 12mm;color:#555">${s.title}</div>`,
      footerTemplate: '<div style="font-size:7pt;width:100%;padding:0 12mm;color:#555;text-align:right">Page <span class="pageNumber"></span> of <span class="totalPages"></span></div>',
      margin: { top: '18mm', bottom: '16mm', left: '14mm', right: '14mm' },
    });
    void PDFDocument;
    return { bytes: Buffer.from(bytes), sourceUrl: finalUrl, textHash };
  } finally {
    await browser.close();
  }
}

async function fetchSource(s, previous) {
  if (s.browser) return viaBrowser(s, previous);
  let updatedAt;
  let api;
  if (s.api) {
    api = await get(s.api, 'json');
    updatedAt = api.public_updated_at || api.updated_at;
  }
  if (s.print) {
    // An HTML guide: only re-print when GOV.UK says it changed (printing isn't byte-for-byte repeatable).
    if (previous && previous.updatedAt === updatedAt) return { unchanged: true };
    const bytes = await printToPdf(s.print);
    return { bytes, sourceUrl: s.print, updatedAt };
  }
  // A published PDF: find its link on the page (or in the Content API's attachments).
  let links = [];
  if (api) {
    const att = api.details?.attachments || [];
    links = att.filter((a) => /pdf/i.test(a.content_type || '') || /\.pdf/i.test(a.url || '')).map((a) => abs(a.url, 'https://www.gov.uk'));
    if (!links.length) for (const d of api.details?.documents || []) links.push(...pdfLinks(String(d), 'https://www.gov.uk', s.pdf));
  }
  if (!links.length) {
    // gov.scot lists a publication's files on its page and on a /documents/ page.
    for (const url of [s.page, s.page.replace(/\/?$/, '/documents/')]) {
      let html = await get(url).catch((e) => `ERROR ${e.message}`);
      if (html.length < 2000) html = dumpDom(url);
      links = pdfLinks(html, url, s.pdf);
      if (links.length) break;
      const t = /<title>([^<]*)/i.exec(html)?.[1]?.trim();
      const bin = [...html.matchAll(/binaries\/content\/documents[^"'\s>]*/gi)].slice(0, 3).map((m) => m[0]);
      console.log(`  ${url}: ${html.length} chars, title "${t}", binaries links: ${bin.join(' | ') || 'none'}`);
    }
  }
  if (!links.length) throw new Error(`No PDF link found on ${s.page}`);
  const bytes = await get(links[0], 'bytes');
  if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error(`Not a PDF: ${links[0]}`);
  return { bytes, sourceUrl: links[0], updatedAt };
}

const prevManifest = await fs
  .readFile(path.join(outDir, 'manifest.json'), 'utf8')
  .then(JSON.parse)
  .catch(() => ({ docs: [] }));
await fs.mkdir(outDir, { recursive: true });

const docs = [];
const problems = [];
for (const s of SOURCES) {
  const previous = prevManifest.docs.find((d) => d.key === s.key);
  try {
    const r = await fetchSource(s, previous);
    if (r.unchanged) {
      docs.push({ ...previous, title: s.title, note: s.note, forNewTenancy: s.forNewTenancy });
      console.log(`= ${s.key}: unchanged (${previous.updatedAt})`);
      continue;
    }
    const hash = sha(r.bytes);
    const file = `${s.key}.pdf`;
    const same = previous && previous.sha256 === hash;
    if (!same) await fs.writeFile(path.join(outDir, file), r.bytes);
    const now = new Date().toISOString();
    docs.push({
      key: s.key,
      type: s.type,
      rules: s.rules,
      title: s.title,
      note: s.note,
      forNewTenancy: s.forNewTenancy,
      file,
      size: r.bytes.length,
      sha256: hash,
      // The version is the GOV.UK update date where there is one, else the file's fingerprint.
      version: r.updatedAt || r.textHash?.slice(0, 12) || hash.slice(0, 12),
      textHash: r.textHash,
      updatedAt: r.updatedAt || (same ? previous.updatedAt : undefined),
      firstSeenAt: same ? previous.firstSeenAt : now,
      sourceUrl: r.sourceUrl,
      sourcePage: s.page,
      licence: OGL,
    });
    console.log(`${same ? '=' : '+'} ${s.key}: ${r.bytes.length} bytes from ${r.sourceUrl}`);
  } catch (e) {
    problems.push(`${s.key}: ${e.message}`);
    console.log(`! ${s.key}: ${e.message}${previous ? ' (keeping the last good copy)' : ''}`);
    if (previous) docs.push(previous);
  }
}

// Only rewrite the manifest when something changed, so a quiet day makes no commit.
if (JSON.stringify(docs) !== JSON.stringify(prevManifest.docs) || JSON.stringify(problems) !== JSON.stringify(prevManifest.problems || [])) {
  await fs.writeFile(path.join(outDir, 'manifest.json'), JSON.stringify({ generatedAt: new Date().toISOString(), licence: OGL, problems, docs }, null, 2) + '\n');
  console.log('manifest updated');
}
console.log(`${docs.length} documents in the manifest, ${problems.length} problems`);
