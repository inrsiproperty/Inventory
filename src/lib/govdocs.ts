// Official tenancy documents (GOV.UK, gov.scot), kept up to date by a daily GitHub Action
// (scripts/fetch-gov-docs.mjs) and published with the app under gov-docs/. Browsers can't fetch
// those sites directly, so the app reads the copies that sit next to it.
//
// New tenancies get the latest versions automatically (Settings → Official documents),
// issued to everyone on the tenancy, and each copy records the version it was.

import { addDocument } from './documents';
import { db, getSettings } from './db';
import { rulesFor } from './documents';
import type { DocType, Property, PropertyDocument, Tenancy } from './types';

export interface GovDoc {
  key: string;
  type: DocType;
  rules: 'england' | 'scotland';
  title: string;
  note: string;
  forNewTenancy: boolean | 'model' | 'own';
  file: string;
  size: number;
  sha256: string;
  version: string;
  updatedAt?: string;
  firstSeenAt?: string;
  sourceUrl: string;
  sourcePage: string;
  licence: string;
}

export interface GovManifest {
  generatedAt: string;
  licence: string;
  problems: string[];
  docs: GovDoc[];
}

const base = () => (import.meta.env.BASE_URL || '/') + 'gov-docs/';

let cached: { at: number; m: GovManifest } | null = null;

/** The list of official documents, or null when offline / not available. */
export async function govManifest(): Promise<GovManifest | null> {
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.m;
  try {
    const r = await fetch(base() + 'manifest.json', { cache: 'no-cache' });
    if (!r.ok) return null;
    cached = { at: Date.now(), m: (await r.json()) as GovManifest };
    return cached.m;
  } catch {
    return null;
  }
}

/** When the official version dates from (the publisher's date, else when it was first fetched). */
export const versionDate = (g: Pick<GovDoc, 'updatedAt' | 'firstSeenAt'>) => (g.updatedAt || g.firstSeenAt || '').slice(0, 10);

/** Which official documents a new tenancy at this property should get. */
export async function govDocsForNewTenancy(p: Pick<Property, 'postcode' | 'docRules'>, m: GovManifest): Promise<GovDoc[]> {
  const rules = rulesFor(p);
  const s = await getSettings();
  const scot = s.scotAgreement || 'model';
  return m.docs.filter((g) => g.rules === rules && (g.forNewTenancy === true || g.forNewTenancy === scot));
}

/** Official documents that apply to this property at all (including ones only for older tenancies). */
export function govDocsFor(p: Pick<Property, 'postcode' | 'docRules'>, m: GovManifest) {
  const rules = rulesFor(p);
  return m.docs.filter((g) => g.rules === rules);
}

/** Adds the current official copy to a tenancy, issued to everyone on it. Needs a connection the first time. */
export async function addGovDoc(tenancy: Tenancy, g: GovDoc): Promise<string> {
  const r = await fetch(base() + g.file, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`Couldn't get ${g.title} (${r.status}). Try again when you're online.`);
  const blob = await r.blob();
  const typed = blob.type === 'application/pdf' ? blob : new Blob([blob], { type: 'application/pdf' });
  const date = versionDate(g);
  const id = await addDocument(tenancy.propertyId, typed, `${g.title}${date ? ` (${date})` : ''}.pdf`, {
    type: g.type,
    title: g.title,
    issuedOn: date || undefined,
    notes: `Official copy from ${g.sourcePage}${date ? `, version of ${date}` : ''}. ${g.licence}`,
    issue: [{ tenancyId: tenancy.id }],
    tenancyId: tenancy.id,
  });
  await db.documents.update(id, { govKey: g.key, govVersion: g.version });
  // Tenants see only the latest; older versions stay in your library as a record of what was given.
  for (const d of await db.documents.where('propertyId').equals(tenancy.propertyId).toArray())
    if (d.id !== id && d.govKey === g.key && d.tenancyId === tenancy.id && !d.deleted && d.issue?.length)
      await db.documents.update(d.id, { issue: [], title: `${d.title} (older version)`, dirty: 1, sync: undefined });
  return id;
}

/** Landlord's phone, during sync: give new tenancies the latest official documents. */
export async function addPendingGovDocs() {
  const pending = (await db.tenancies.toArray()).filter((t) => t.govDocs === 'pending');
  if (!pending.length) return;
  const m = await govManifest();
  if (!m) return; // offline: next time
  for (const t of pending) {
    const p = await db.properties.get(t.propertyId);
    if (!p || (p.role || 'landlord') !== 'landlord') continue;
    if (t.status === 'ended') {
      await db.tenancies.update(t.id, { govDocs: 'done', dirty: 1 }); // nothing to give a finished tenancy
      continue;
    }
    const have = (await db.documents.where('propertyId').equals(p.id).toArray()).filter((d) => d.tenancyId === t.id && !d.deleted);
    try {
      for (const g of await govDocsForNewTenancy(p, m)) if (!have.some((d) => d.govKey === g.key)) await addGovDoc(t, g);
      await db.tenancies.update(t.id, { govDocs: 'done', dirty: 1 });
    } catch (e) {
      console.warn('Official documents not added yet', e); // try again next sync
    }
  }
}

/** For the Documents page: each official document and how each running tenancy stands with it. */
export function govStatus(g: GovDoc, tenancies: Tenancy[], docs: PropertyDocument[]) {
  return tenancies
    .filter((t) => t.status !== 'ended')
    .map((t) => {
      const mine = docs.filter((d) => d.tenancyId === t.id && d.govKey === g.key && !d.deleted).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const latest = mine[0];
      return { tenancy: t, doc: latest, state: !latest ? ('missing' as const) : latest.govVersion === g.version ? ('current' as const) : ('older' as const) };
    });
}
