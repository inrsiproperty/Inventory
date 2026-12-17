// Documents repository: certificates, agreements and guides for each property.
// Shared documents live in the property folder (documents/), which tenants can already see.
// Private documents (e.g. Right to Rent checks) live in _private/ next to the property folders,
// which is never shared.

import { db, currentUser } from './db';
import { localChange } from './events';
import * as G from './graph';
import { SHARED_DOCS_DIR, privateDocsDir } from './paths';
import { rootPath, rootTarget } from './root';
import type { DocReceipt, DocRules, DocType, IssueRule, Property, PropertyDocument } from './types';
import { nowIso, safeSegment, uuid } from './util';

export interface DocTypeInfo {
  type: DocType;
  label: string;
  /** Shared with tenants by default */
  share: boolean;
  /** Typical validity in months, used to suggest an expiry date */
  months?: number;
}

export const DOC_TYPES: DocTypeInfo[] = [
  { type: 'tenancy-agreement', label: 'Tenancy agreement', share: true },
  { type: 'gas-safety', label: 'Gas safety certificate', share: true, months: 12 },
  { type: 'eicr', label: 'Electrical safety report (EICR)', share: true, months: 60 },
  { type: 'epc', label: 'Energy Performance Certificate (EPC)', share: true, months: 120 },
  { type: 'pat', label: 'PAT testing report', share: true, months: 12 },
  { type: 'tenant-guide', label: 'Government guide for tenants', share: true },
  { type: 'how-to-rent', label: 'How to Rent guide (older tenancies)', share: true },
  { type: 'rra-info-sheet', label: "Renters' Rights Act Information Sheet 2026", share: true },
  { type: 'easy-read-notes', label: 'Easy Read Notes / Supporting Notes', share: true },
  { type: 'deposit', label: 'Deposit protection certificate and information', share: true },
  { type: 'alarms', label: 'Smoke and CO alarm check', share: true, months: 12 },
  { type: 'legionella', label: 'Legionella risk assessment', share: true },
  { type: 'licence', label: 'Property licence', share: true },
  { type: 'manual', label: 'Appliance manual or guide', share: true },
  { type: 'insurance', label: 'Landlord insurance', share: false, months: 12 },
  { type: 'right-to-rent', label: 'Right to Rent check', share: false },
  { type: 'id-reference', label: 'ID or reference', share: false },
  { type: 'other', label: 'Other document', share: false },
];

export const docTypeInfo = (t: DocType) => DOC_TYPES.find((x) => x.type === t) || DOC_TYPES[DOC_TYPES.length - 1];

/** A starting checklist, not legal advice: rules change and depend on the property. */
export const CHECKLISTS: Record<DocRules, { label: string; items: { type: DocType; note?: string }[] }> = {
  england: {
    label: 'England',
    items: [
      { type: 'tenancy-agreement', note: 'or written statement of terms' },
      { type: 'gas-safety', note: 'if there is any gas appliance' },
      { type: 'eicr' },
      { type: 'epc' },
      { type: 'tenant-guide', note: 'recommended: the assured periodic tenancies guide; How to Rent is no longer used for new tenancies' },
      { type: 'deposit', note: 'certificate and prescribed information' },
      { type: 'rra-info-sheet', note: 'tenancies that started before 1 May 2026' },
      { type: 'alarms' },
      { type: 'right-to-rent', note: 'kept private' },
    ],
  },
  scotland: {
    label: 'Scotland',
    items: [
      { type: 'tenancy-agreement', note: 'private residential tenancy terms' },
      { type: 'easy-read-notes', note: 'or Supporting Notes if you use your own agreement' },
      { type: 'gas-safety', note: 'if there is any gas appliance' },
      { type: 'eicr' },
      { type: 'pat', note: 'for appliances you provide' },
      { type: 'epc' },
      { type: 'deposit', note: 'within 30 working days' },
      { type: 'alarms' },
      { type: 'legionella' },
    ],
  },
  other: { label: 'Other / none', items: [] },
};

const SCOTTISH_AREAS = new Set(['AB', 'DD', 'DG', 'EH', 'FK', 'G', 'HS', 'IV', 'KA', 'KW', 'KY', 'ML', 'PA', 'PH', 'TD', 'ZE']);
const WELSH_AREAS = new Set(['CF', 'LD', 'LL', 'NP', 'SA']);

export function rulesFor(p: Pick<Property, 'postcode' | 'docRules'>): DocRules {
  if (p.docRules) return p.docRules;
  const area = (/^\s*([A-Za-z]{1,2})\d/.exec(p.postcode || '')?.[1] || '').toUpperCase();
  if (SCOTTISH_AREAS.has(area)) return 'scotland';
  if (WELSH_AREAS.has(area) || area === 'BT') return 'other';
  return 'england';
}

export type ExpiryState = 'ok' | 'soon' | 'expired' | 'none';

export function expiryState(d: Pick<PropertyDocument, 'expiresOn'>, today = new Date()): { state: ExpiryState; days?: number } {
  if (!d.expiresOn) return { state: 'none' };
  const end = new Date(d.expiresOn + 'T23:59:59');
  const days = Math.ceil((end.getTime() - today.getTime()) / 86_400_000);
  if (days < 0) return { state: 'expired', days };
  if (days <= 30) return { state: 'soon', days };
  return { state: 'ok', days };
}

export function suggestExpiry(type: DocType, issuedOn?: string): string | undefined {
  const m = docTypeInfo(type).months;
  if (!m || !issuedOn) return undefined;
  const d = new Date(issuedOn + 'T12:00:00');
  d.setMonth(d.getMonth() + m);
  d.setDate(d.getDate() - 1);
  return d.toISOString().slice(0, 10);
}

export const MAX_DOC_BYTES = 50 * 1024 * 1024;

async function me() {
  const u = await currentUser();
  if (!u) throw new Error('Sign in first');
  return u;
}

async function landlordProperty(propertyId: string) {
  const p = await db.properties.get(propertyId);
  if (!p) throw new Error('Property not found');
  if ((p.role || 'landlord') !== 'landlord') throw new Error('Only the landlord can change documents.');
  return p;
}

export interface NewDocument {
  type: DocType;
  title?: string;
  issuedOn?: string;
  expiresOn?: string;
  notes?: string;
  /** Who to issue it to (see IssueRule). Empty: kept private. */
  issue?: IssueRule[];
  /** Belongs to one tenancy, e.g. its tenancy agreement */
  tenancyId?: string;
}

async function sha256Hex(b: Blob) {
  try {
    const h = await crypto.subtle.digest('SHA-256', await b.arrayBuffer());
    return [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, '0')).join('');
  } catch {
    return undefined;
  }
}

export async function addDocument(propertyId: string, file: File | Blob, name: string, input: NewDocument): Promise<string> {
  await landlordProperty(propertyId);
  const u = await me();
  if (file.size > MAX_DOC_BYTES) throw new Error('That file is over 50 MB. Please use a smaller copy.');
  if (!file.size) throw new Error('That file is empty.');
  const id = uuid();
  const now = nowIso();
  const doc: PropertyDocument = {
    id,
    propertyId,
    type: input.type,
    title: input.title?.trim() || docTypeInfo(input.type).label,
    fileName: name,
    storedName: `${id}_${safeSegment(name) || 'document'}`,
    contentType: file.type || 'application/octet-stream',
    size: file.size,
    issuedOn: input.issuedOn || undefined,
    expiresOn: input.expiresOn || undefined,
    notes: input.notes?.trim() || undefined,
    issue: input.issue?.length ? input.issue : undefined,
    tenancyId: input.tenancyId,
    sha256: await sha256Hex(file),
    createdAt: now,
    createdBy: u.id,
    updatedAt: now,
    hasBlob: 1,
    dirty: 1,
  };
  await db.transaction('rw', [db.documents, db.blobs], async () => {
    await db.blobs.put({ key: `${id}:doc`, blob: file });
    await db.documents.put(doc);
  });
  localChange();
  return id;
}

export async function updateDocument(id: string, patch: Partial<Pick<PropertyDocument, 'type' | 'title' | 'issuedOn' | 'expiresOn' | 'notes' | 'issue' | 'tenancyId'>>) {
  const d = await db.documents.get(id);
  if (!d) throw new Error('Document not found');
  await landlordProperty(d.propertyId);
  await db.documents.update(id, { ...patch, updatedAt: nowIso(), dirty: 1, sync: undefined });
  localChange();
}

/** Removes the document from this phone and (via sync) from OneDrive's documents folder (recycle bin). */
export async function deleteDocument(id: string) {
  const d = await db.documents.get(id);
  if (!d) return;
  await landlordProperty(d.propertyId);
  if (!d.location) {
    // Never reached OneDrive: just forget it.
    await db.blobs.delete(`${id}:doc`);
    await db.documents.delete(id);
  } else await db.documents.update(id, { deleted: 1, dirty: 1, sync: undefined });
  localChange();
}

/** Tenant: "I've received this". */
export async function acknowledgeDocument(id: string) {
  const d = await db.documents.get(id);
  if (!d) throw new Error('Document not found');
  const u = await me();
  const r: DocReceipt = {
    id: `${d.id}_${u.id}`,
    docId: d.id,
    propertyId: d.propertyId,
    userId: u.id,
    name: u.name,
    email: u.email,
    at: nowIso(),
    dirty: 1,
  };
  await db.receipts.put(r);
  localChange();
}

/**
 * Queue emails with these documents attached (sent by the sync engine). Each tenant only gets the documents
 * issued to them. `only` limits it to one tenant.
 */
export async function emailDocuments(propertyId: string, docIds: string[], only?: { tenancyId: string; email: string }): Promise<number> {
  const p = await landlordProperty(propertyId);
  const u = await me();
  const docs = (await db.documents.bulkGet(docIds)).filter((d): d is PropertyDocument => !!d && !d.deleted);
  if (!docs.length) throw new Error('Pick at least one document.');
  const tenancies = await db.tenancies.where('propertyId').equals(propertyId).toArray();
  const people = new Map<string, { name: string; email: string; docs: PropertyDocument[] }>();
  for (const d of docs)
    for (const t of tenancies)
      for (const ref of t.tenants) {
        const email = ref.email.trim().toLowerCase();
        if (!email || ref.removedAt) continue;
        if (only && (only.tenancyId !== t.id || only.email.toLowerCase() !== email)) continue;
        if (!d.issue?.some((r) => r.tenancyId === t.id && (!r.email || r.email.toLowerCase() === email))) continue;
        const cur = people.get(email) || { name: ref.name || email, email, docs: [] };
        if (!cur.docs.includes(d)) cur.docs.push(d);
        people.set(email, cur);
      }
  if (!people.size) throw new Error('These documents are not issued to anyone with an email address yet. Issue them to a tenant first.');
  for (const person of people.values())
    await db.emails.put({
      id: uuid(),
      propertyId,
      docIds: person.docs.map((d) => d.id),
      to: [{ name: person.name, email: person.email }],
      cc: u.email ? [{ name: u.name, email: u.email }] : [],
      subject: person.docs.length === 1 ? `${person.docs[0].title}: ${p.address}` : `Documents for ${p.address}`,
      status: 'pending',
      createdAt: nowIso(),
    });
  localChange();
  return people.size;
}

export const docFileName = (d: Pick<PropertyDocument, 'id'>) => `doc_${d.id}.json`;
export const receiptFileName = (r: Pick<DocReceipt, 'docId' | 'userId'>) => `receipt_${r.docId}_${r.userId}.json`;
export const DOC_META_RE = /^doc_([0-9a-f-]{36})\.json$/i;
export const RECEIPT_RE = /^receipt_([0-9a-f-]{36})_(.+)\.json$/i;

// ---------- files in OneDrive ----------

/** Where a document's files are: the landlord's library (property folder, never shared), or the old _private folder. */
export async function docPlace(p: Property, where: 'library' | 'shared' | 'private'): Promise<{ t: G.DriveTarget; dir: string }> {
  if (where === 'library' || where === 'shared') return { t: { kind: 'folder', driveId: p.driveId!, folderId: p.folderId! }, dir: SHARED_DOCS_DIR };
  const r = await rootTarget();
  return { t: r.target, dir: rootPath(r, privateDocsDir(p)) };
}

export async function docBlob(p: Property, d: PropertyDocument): Promise<Blob | null> {
  const local = await db.blobs.get(`${d.id}:doc`);
  if (local) return local.blob;
  if (!d.location) return null;
  let b: Blob | null;
  if (d.location === 'issued') {
    // Tenant: the read-only copy issued to them.
    if (!d.fileItemId || !d.fileDriveId) return null;
    b = await G.downloadById(d.fileDriveId, d.fileItemId);
  } else {
    const { t, dir } = await docPlace(p, d.location);
    b = await G.downloadByPath(t, `${dir}/${d.storedName}`);
  }
  if (b) {
    await db.blobs.put({ key: `${d.id}:doc`, blob: b });
    await db.documents.update(d.id, { hasBlob: 1 });
  }
  return b;
}

/** Open a document: from this phone, or downloaded from OneDrive. */
export async function getDocumentBlob(id: string): Promise<Blob> {
  const d = await db.documents.get(id);
  if (!d) throw new Error('Document not found');
  const p = await db.properties.get(d.propertyId);
  const local = await db.blobs.get(`${id}:doc`);
  if (local) return local.blob;
  if (!p?.folderId) throw new Error('Document not available yet');
  if (!navigator.onLine) throw new Error('Connect to the internet to open this document the first time.');
  const b = await docBlob(p, d);
  if (!b) throw new Error('This document is no longer in OneDrive.');
  return b;
}

