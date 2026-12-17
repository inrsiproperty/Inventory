import { getMailToken } from './auth';
import { db } from './db';
import { docTypeInfo, getDocumentBlob } from './documents';
import * as G from './graph';
import { pdfForEmail } from './pdf';
import { loadInventoryData } from './state';
import type { EmailRecord, SignaturePayload } from './types';
import { formatDateTime, inventoryTypeLabel } from './util';

// Emails the PDF to the tenants from the landlord's own mailbox (Microsoft Graph sendMail).
// Graph caps a message at about 4 MB, and base64 adds a third, so attachments stay under ~2.8 MB.

const MAX_ATTACHMENT = 2.8 * 1024 * 1024;

function maxAttachment() {
  // Diagnostic override, used by the tests to exercise the "too big to attach" path.
  try {
    const v = Number(localStorage.getItem('inventory.maxEmailAttachmentBytes'));
    if (v > 0) return v;
  } catch {
    /* ignore */
  }
  return MAX_ATTACHMENT;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

async function body(rec: EmailRecord, reduced: boolean, attached: boolean): Promise<string> {
  const d = await loadInventoryData(rec.inventoryId!);
  if (!d) return '';
  const inv = d.inventory;
  const names = rec.to.map((t) => esc(t.name.split(' ')[0] || t.name)).join(' and ');
  const signed = d.signers
    .filter((s) => s.valid)
    .map((s) => `${esc(s.name)} (${s.role}), ${esc(formatDateTime((s.signature!.payload as SignaturePayload).signedAt))}`)
    .join('<br>');
  const locked = inv.status === 'locked';
  return `<p>Hello ${names},</p>
<p>${attached ? 'Attached is' : 'Here is'} the ${locked ? 'final signed' : 'current'} copy of the ${esc(inventoryTypeLabel(inv.type).toLowerCase())} inventory for
<strong>${esc(d.property.address)}, ${esc(d.property.postcode)}</strong>.</p>
${
  locked
    ? `<p>${inv.lockReason === 'issued-not-signed-by-tenant' ? 'It was locked after the 7-day review window ended (issued, not signed by tenant).' : 'It has been signed by everyone and locked'} on ${esc(formatDateTime(inv.lockedAt))}, version ${inv.version}.<br>
Content fingerprint (SHA-256): <code>${esc(inv.contentHash || d.hash)}</code></p>`
    : ''
}
${signed ? `<p>Signed by:<br>${signed}</p>` : ''}
<p>Please keep this copy. It is the record of the property's condition at the start of your tenancy and will be compared with the check-out inventory when your deposit is returned.</p>
${reduced ? '<p>To keep this email small, the photos in this copy are reduced. The full-quality PDF is in the shared OneDrive folder.</p>' : ''}
${!attached ? '<p>The PDF was too large to attach. It is in the shared OneDrive folder, under exports.</p>' : ''}
<p>Sent from Inventory App on behalf of ${esc(d.property.landlordName || 'your landlord')}.</p>`;
}

/** Called by the sync engine. Throws only errors that should stop the whole sync. */
export async function pushEmails(isFatal: (e: unknown) => boolean) {
  const list = (await db.emails.where('status').equals('pending').toArray()).filter((e) => !e.sync?.nextTryAt || e.sync.nextTryAt <= Date.now());
  if (!list.length) return;
  const token = await getMailToken();
  if (!token) return; // can't get a token right now (e.g. offline); try next time
  if (token === 'consent') {
    // The landlord hasn't allowed the app to send email yet: ask in the app, never by surprise.
    for (const e of list) await db.emails.update(e.id, { status: 'needs-consent' });
    return;
  }
  for (const rec of list) {
    try {
      if (rec.docIds?.length) {
        await sendDocuments(token, rec);
        continue;
      }
      const exp = await db.exports.get(rec.exportId!);
      const pdf = await pdfForEmail(rec.inventoryId!, rec.exportId!, maxAttachment());
      const name = (exp?.fileName || 'inventory.pdf').split('/').pop()!;
      await G.sendMail(token, {
        subject: rec.subject,
        html: await body(rec, !!pdf?.reduced, !!pdf),
        to: rec.to,
        cc: rec.cc,
        attachment: pdf ? { name, contentType: 'application/pdf', blob: pdf.blob } : undefined,
      });
      await db.emails.update(rec.id, {
        status: 'sent',
        sentAt: new Date().toISOString(),
        note: !pdf ? 'PDF too large to attach; link to OneDrive folder' : pdf.reduced ? 'photos reduced to fit the email' : undefined,
        sync: undefined,
      });
    } catch (e) {
      if (isFatal(e)) throw e;
      const attempts = (rec.sync?.attempts || 0) + 1;
      const msg = e instanceof Error ? e.message : String(e);
      const permanent = e instanceof G.GraphError && (e.status === 400 || e.status === 403);
      await db.emails.update(rec.id, {
        status: permanent && attempts >= 3 ? 'failed' : 'pending',
        sync: { attempts, nextTryAt: Date.now() + Math.min(2000 * 2 ** attempts, 300_000), lastError: msg },
      });
    }
  }
}

/** Documents from the repository, attached while they fit; the rest are listed as "in the shared folder". */
async function sendDocuments(token: string, rec: EmailRecord) {
  const p = await db.properties.get(rec.propertyId);
  const docs = (await db.documents.bulkGet(rec.docIds!)).filter((d) => !!d && !d.deleted);
  const limit = maxAttachment();
  let used = 0;
  const attachments: { name: string; contentType: string; blob: Blob }[] = [];
  const tooBig: string[] = [];
  for (const d of docs) {
    const blob = await getDocumentBlob(d!.id);
    if (used + blob.size > limit) {
      tooBig.push(d!.title);
      continue;
    }
    used += blob.size;
    attachments.push({ name: d!.fileName, contentType: d!.contentType, blob });
  }
  const names = rec.to.map((t) => esc(t.name.split(' ')[0] || t.name)).join(' and ');
  const list = docs
    .map((d) => {
      const extra = [d!.issuedOn ? `issued ${esc(d!.issuedOn)}` : '', d!.expiresOn ? `valid until ${esc(d!.expiresOn)}` : ''].filter(Boolean).join(', ');
      return `<li><strong>${esc(d!.title)}</strong>${d!.title !== docTypeInfo(d!.type).label ? ` (${esc(docTypeInfo(d!.type).label)})` : ''}${extra ? ` – ${extra}` : ''}</li>`;
    })
    .join('');
  const html = `<p>Hello ${names},</p>
<p>${docs.length === 1 ? 'Here is a document' : 'Here are documents'} for <strong>${esc(p?.address || '')}${p?.postcode ? ', ' + esc(p.postcode) : ''}</strong>:</p>
<ul>${list}</ul>
${tooBig.length ? `<p>${tooBig.map(esc).join(', ')} ${tooBig.length === 1 ? 'was' : 'were'} too large to attach. ${tooBig.length === 1 ? 'It is' : 'They are'} in the Documents section of Inventory App and in the shared OneDrive folder.</p>` : ''}
<p>Please keep these for your records. You can also see them any time in Inventory App, under Documents.</p>
<p>Sent from Inventory App on behalf of ${esc(p?.landlordName || 'your landlord')}.</p>`;
  await G.sendMail(token, { subject: rec.subject, html, to: rec.to, cc: rec.cc, attachments });
  await db.emails.update(rec.id, {
    status: 'sent',
    sentAt: new Date().toISOString(),
    note: tooBig.length ? `not attached (too large): ${tooBig.join(', ')}` : undefined,
    sync: undefined,
  });
}

/** After the landlord allows email, try again. */
export async function retryEmailsNeedingConsent() {
  for (const e of await db.emails.where('status').equals('needs-consent').toArray()) await db.emails.update(e.id, { status: 'pending', sync: undefined });
}
