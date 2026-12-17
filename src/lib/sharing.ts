// Who can see what in the landlord's OneDrive.
//
// The property folder itself is never shared. Instead:
//   tenancies/{tenancyId}/                 shared (edit) with that tenancy's tenants only: its inventories,
//                                          their entries/photos/signatures, receipts, and a copy of property.json
//   issued/{tenancyId}/{person}/           shared (read-only) with ONE tenant: copies of the documents issued to them
//   documents/                             the landlord's document library: never shared
//
// So a tenant can't see other tenancies (past or future), can't see documents issued to someone else,
// and can't change any document they were given.

import { db, forRemote, getKV, setKV } from './db';
import { docBlob } from './documents';
import * as G from './graph';
import { tenancyDir } from './paths';
import type { IssueRule, Property, PropertyDocument, Tenancy } from './types';
import { nowIso, slugify } from './util';

export const lower = (e: string) => e.trim().toLowerCase();
export const personKey = (email: string) => slugify(lower(email).replace('@', '-at-'), 60) || 'tenant';
export const issuedDir = (tenancyId: string, email: string) => `issued/${tenancyId}/${personKey(email)}`;
export const issueFileName = (docId: string) => `issue_${docId}.json`;
export const ISSUE_META_RE = /^issue_([0-9a-f-]{36})\.json$/i;

export function propTarget(p: Property): G.DriveTarget {
  if (!p.driveId || !p.folderId) throw new Error('This property has not reached OneDrive yet.');
  return { kind: 'folder', driveId: p.driveId, folderId: p.folderId };
}

/** Is this document issued to this tenant of this tenancy? */
export function issuedTo(d: Pick<PropertyDocument, 'issue'>, tenancyId: string, email: string) {
  const e = lower(email);
  return !!d.issue?.some((r) => r.tenancyId === tenancyId && (!r.email || lower(r.email) === e));
}

/** The people a document goes to right now (tenants not removed). */
export function recipients(d: Pick<PropertyDocument, 'issue'>, tenancies: Tenancy[]) {
  const out: { tenancyId: string; name: string; email: string }[] = [];
  for (const t of tenancies)
    for (const ref of t.tenants)
      if (ref.email.trim() && !ref.removedAt && issuedTo(d, t.id, ref.email)) out.push({ tenancyId: t.id, name: ref.name || ref.email, email: lower(ref.email) });
  return out;
}

export function describeIssue(rules: IssueRule[] | undefined, tenancies: Tenancy[]): string {
  if (!rules?.length) return 'Not issued';
  const parts: string[] = [];
  for (const t of tenancies) {
    const mine = rules.filter((r) => r.tenancyId === t.id);
    if (!mine.length) continue;
    if (mine.some((r) => !r.email)) parts.push(t.tenants.filter((x) => !x.removedAt).map((x) => x.name.split(' ')[0] || x.email).join(', ') || 'tenancy');
    else parts.push(mine.map((r) => t.tenants.find((x) => lower(x.email) === r.email)?.name.split(' ')[0] || r.email).join(', '));
  }
  return parts.length ? `Issued to ${parts.join('; ')}` : 'Not issued';
}

// ---------- tenancy folders ----------

export async function tenancyFolderId(p: Property, t: Tenancy): Promise<string | null> {
  if (t.folderId) return t.folderId;
  const it = await G.getItem(propTarget(p), tenancyDir(t));
  if (!it) return null;
  await db.tenancies.update(t.id, { folderId: it.id });
  return it.id;
}

/** Tenants can't read property.json in the (unshared) property folder, so each shared tenancy folder gets a copy. */
export async function writePropertyCopy(p: Property, folderId: string) {
  await G.upload({ kind: 'folder', driveId: p.driveId!, folderId }, 'property.json', JSON.stringify(forRemote(p), null, 2));
}

export const sharedTenancies = (ts: Tenancy[]) => ts.filter((t) => t.tenants.some((x) => x.invitedAt && !x.removedAt));

/** Removes every permission for this email on one item. Returns how many were removed. */
export async function revokeOn(driveId: string, itemId: string, email: string): Promise<number> {
  let perms: G.Permission[];
  try {
    perms = await G.listPermissions(driveId, itemId);
  } catch (e) {
    if (e instanceof G.GraphError && e.status === 404) return 0;
    throw e;
  }
  const e = lower(email);
  let n = 0;
  for (const pm of perms)
    if (!pm.inheritedFrom && G.permissionEmails(pm).includes(e)) {
      await G.deletePermission(driveId, itemId, pm.id);
      n++;
    }
  return n;
}

async function hasPermission(driveId: string, itemId: string, email: string) {
  const perms = await G.listPermissions(driveId, itemId);
  return perms.find((pm) => G.permissionEmails(pm).includes(lower(email)));
}

interface IssueState {
  folderId?: string;
  permId?: string;
  /** docId → fingerprint of what was last written */
  docs: Record<string, string>;
  files: Record<string, string>;
  at: Record<string, string>;
}
const stateKey = (tenancyId: string, email: string) => `issued:${tenancyId}:${lower(email)}`;
export async function issueState(tenancyId: string, email: string): Promise<IssueState> {
  return (await getKV<IssueState>(stateKey(tenancyId, email))) || { docs: {}, files: {}, at: {} };
}

/** Takes one person's access away everywhere in this property. Optionally deletes the documents issued to them. */
export async function revokePerson(p: Property, t: Tenancy | undefined, email: string, opts: { deleteIssued?: boolean } = {}) {
  if (!p.driveId || !p.folderId) return;
  await revokeOn(p.driveId, p.folderId, email); // old-style whole-property share
  if (t) {
    const fid = await tenancyFolderId(p, t);
    if (fid) await revokeOn(p.driveId, fid, email);
    const st = await issueState(t.id, email);
    const docsFolder = st.folderId || (await G.getItem(propTarget(p), issuedDir(t.id, email)))?.id;
    if (docsFolder) {
      await revokeOn(p.driveId, docsFolder, email);
      if (opts.deleteIssued) await G.deleteItem(p.driveId, docsFolder);
    }
    await setKV(stateKey(t.id, email), opts.deleteIssued ? undefined : { ...st, folderId: docsFolder, permId: undefined });
  }
}

// ---------- moving old properties to per-tenancy sharing ----------

/**
 * Before January the whole property folder was shared with tenants, so a new tenant could see earlier
 * tenancies. Move each tenant's access to their own tenancy folder and remove the property-wide share.
 */
export async function migrateSharing(p: Property) {
  if (p.sharingV2 || !p.driveId || !p.folderId || (p.role || 'landlord') !== 'landlord') return;
  const perms = await G.listPermissions(p.driveId, p.folderId);
  const granted = perms.filter((pm) => !pm.roles?.includes('owner') && !pm.inheritedFrom);
  const tenancies = await db.tenancies.where('propertyId').equals(p.id).toArray();
  for (const pm of granted) {
    const emails = G.permissionEmails(pm);
    for (const t of tenancies) {
      const refs = t.tenants.filter((x) => x.invitedAt && !x.removedAt && emails.includes(lower(x.email)));
      if (!refs.length) continue;
      const fid = await tenancyFolderId(p, t);
      if (!fid) return; // tenancy not in OneDrive yet: try again next sync
      await writePropertyCopy(p, fid);
      for (const ref of refs)
        if (!(await hasPermission(p.driveId, fid, ref.email)))
          await G.invite(
            p.driveId,
            fid,
            [ref.email.trim()],
            `${p.landlordName || 'Your landlord'} has updated how ${p.address} is shared in Inventory App. Nothing for you to do: the app picks it up next time you open it.`,
          );
    }
    await G.deletePermission(p.driveId, p.folderId, pm.id);
  }
  // Documents that were "shared with tenants" go to everyone on the tenancies that are still running.
  const live = tenancies.filter((t) => t.status !== 'ended');
  for (const d of await db.documents.where('propertyId').equals(p.id).toArray())
    if (d.shared && !d.issue?.length && live.length) await db.documents.update(d.id, { issue: live.map((t) => ({ tenancyId: t.id })), dirty: 1, sync: undefined });
  await db.properties.update(p.id, { sharingV2: true });
}

// ---------- issuing documents to tenants ----------

function issueMeta(d: PropertyDocument) {
  return {
    id: d.id,
    type: d.type,
    title: d.title,
    fileName: d.fileName,
    storedName: d.storedName,
    contentType: d.contentType,
    size: d.size,
    issuedOn: d.issuedOn,
    expiresOn: d.expiresOn,
    notes: d.notes,
    sha256: d.sha256,
    tenancyId: d.tenancyId,
    createdAt: d.createdAt,
    createdBy: d.createdBy,
    updatedAt: d.updatedAt,
  };
}

/**
 * Puts a copy of each issued document in each tenant's own read-only folder, removes ones no longer issued,
 * and makes sure only that tenant can open the folder. Landlord's phone, during sync.
 */
export async function pushIssued(p: Property, isFatal: (e: unknown) => boolean) {
  if (!p.driveId || !p.folderId || (p.role || 'landlord') !== 'landlord') return;
  const tenancies = await db.tenancies.where('propertyId').equals(p.id).toArray();
  const docs = (await db.documents.where('propertyId').equals(p.id).toArray()).filter((d) => !d.deleted && (d.location === 'library' || d.location === 'shared'));
  const message = `${p.landlordName || 'Your landlord'} has issued documents for ${p.address} to you. They're read-only, and only you can see this folder. Open them in Inventory App, under the property's Documents.`;
  for (const t of tenancies) {
    let tenantsChanged = false;
    const tenants = [...t.tenants];
    for (let i = 0; i < tenants.length; i++) {
      const ref = tenants[i];
      const email = lower(ref.email);
      if (!email) continue;
      try {
        const st = await issueState(t.id, email);
        const dir = issuedDir(t.id, email);
        if (ref.removedAt) {
          if (st.permId && st.folderId) {
            await revokeOn(p.driveId, st.folderId, email);
            await setKV(stateKey(t.id, email), { ...st, permId: undefined });
          }
          continue;
        }
        const want = docs.filter((d) => issuedTo(d, t.id, email));
        for (const d of want) {
          const meta = issueMeta(d);
          const fp = JSON.stringify(meta);
          if (st.docs[d.id] === fp) continue;
          if (st.files[d.id] !== d.storedName) {
            const blob = await docBlob(p, d);
            if (!blob) continue; // not in OneDrive yet
            const item = await G.upload(propTarget(p), `${dir}/${d.storedName}`, blob, { contentType: d.contentType });
            st.folderId = item.parentReference?.id || st.folderId;
            st.files[d.id] = d.storedName;
          }
          st.at[d.id] = st.at[d.id] || nowIso();
          const item = await G.upload(propTarget(p), `${dir}/${issueFileName(d.id)}`, JSON.stringify({ ...meta, issuedAt: st.at[d.id] }, null, 2));
          st.folderId = item.parentReference?.id || st.folderId;
          st.docs[d.id] = fp;
          await setKV(stateKey(t.id, email), st);
        }
        const wanted = new Set(want.map((d) => d.id));
        for (const id of Object.keys(st.docs))
          if (!wanted.has(id)) {
            for (const name of [issueFileName(id), st.files[id]].filter(Boolean)) {
              const it = await G.getItem(propTarget(p), `${dir}/${name}`);
              if (it) await G.deleteItem(p.driveId, it.id);
            }
            delete st.docs[id];
            delete st.files[id];
            delete st.at[id];
            await setKV(stateKey(t.id, email), st);
          }
        if (st.folderId && ref.invitedAt && !st.permId) {
          const existing = await hasPermission(p.driveId, st.folderId, email);
          st.permId = existing?.id || (await G.invite(p.driveId, st.folderId, [ref.email.trim()], message, 'read')).find((pm) => G.permissionEmails(pm).includes(email))?.id || 'granted';
          await setKV(stateKey(t.id, email), st);
        }
        if (st.folderId && ref.docsFolderId !== st.folderId) {
          tenants[i] = { ...ref, docsFolderId: st.folderId };
          tenantsChanged = true;
        }
      } catch (e) {
        if (isFatal(e)) throw e;
        console.warn('Could not issue documents to', email, e);
      }
    }
    if (tenantsChanged) await db.tenancies.update(t.id, { tenants, dirty: 1 });
  }
}

/** Tenant's phone: read the documents issued to me from my own folder. */
export async function pullMyDocs(p: Property, myEmail: string, isFatal: (e: unknown) => boolean) {
  if (p.role !== 'tenant' || !p.shareTenancyId || !p.driveId || p.accessRevoked) return;
  const t = await db.tenancies.get(p.shareTenancyId);
  const ref = t?.tenants.find((x) => lower(x.email) === lower(myEmail));
  if (!ref?.docsFolderId) return;
  let items: G.DriveItem[];
  try {
    items = await G.listChildrenById(p.driveId, ref.docsFolderId);
  } catch (e) {
    if (isFatal(e)) throw e;
    if (e instanceof G.GraphError && (e.status === 403 || e.status === 404)) items = [];
    else throw e;
  }
  const present = new Set<string>();
  for (const f of items) {
    const m = ISSUE_META_RE.exec(f.name);
    if (!m || !f.file) continue;
    present.add(m[1]);
    const cur = await db.documents.get(m[1]);
    const known = await db.remoteFiles.get(f.id);
    if (cur && known && known.eTag === f.eTag) continue;
    const meta = JSON.parse(await (await G.downloadById(p.driveId, f.id, f['@microsoft.graph.downloadUrl'])).text()) as PropertyDocument;
    const file = items.find((x) => x.name === meta.storedName);
    const same = cur && cur.storedName === meta.storedName && cur.size === meta.size;
    if (!same) await db.blobs.delete(`${meta.id}:doc`);
    await db.documents.put({
      ...meta,
      propertyId: p.id,
      location: 'issued',
      fileItemId: file?.id,
      fileDriveId: p.driveId,
      hasBlob: same ? cur!.hasBlob : 0,
      dirty: 0,
    });
    await db.remoteFiles.put({ id: f.id, eTag: f.eTag || '', name: f.name, propertyId: p.id });
  }
  // No longer issued to me.
  for (const d of await db.documents.where('propertyId').equals(p.id).toArray())
    if (!present.has(d.id)) {
      await db.blobs.delete(`${d.id}:doc`);
      await db.documents.delete(d.id);
    }
}

// ---------- access check ----------

export interface AccessRow {
  where: string;
  driveId: string;
  itemId: string;
  permissionId?: string;
  who: string;
  role: string;
  ok: boolean;
  note: string;
}

const permWho = (pm: G.Permission) => [...new Set(G.permissionEmails(pm))].join(', ') || (pm.link ? `anyone with a link (${pm.link.scope || 'link'})` : 'someone');

/** Lists every sharing permission under this property and says whether it should be there. Landlord, online. */
export async function accessReport(p: Property, rootFolder?: { driveId: string; itemId: string }): Promise<AccessRow[]> {
  if (!p.driveId || !p.folderId) return [];
  const rows: AccessRow[] = [];
  const add = (where: string, itemId: string, perms: G.Permission[], expected: string[], note: (ok: boolean) => string) => {
    for (const pm of perms) {
      if (pm.roles?.includes('owner') || pm.inheritedFrom) continue;
      const emails = G.permissionEmails(pm);
      const ok = !pm.link && emails.length > 0 && emails.every((e) => expected.includes(e));
      rows.push({ where, driveId: p.driveId!, itemId, permissionId: pm.id, who: permWho(pm), role: (pm.roles || []).join(', ') || '?', ok, note: note(ok) });
    }
  };
  if (rootFolder) add('Property Inventories folder', rootFolder.itemId, await G.listPermissions(rootFolder.driveId, rootFolder.itemId), [], () => 'Nobody should have access to the whole folder');
  add('Whole property folder', p.folderId, await G.listPermissions(p.driveId, p.folderId), [], () => 'Should not be shared: it would show every tenancy');
  const lib = await G.getItem(propTarget(p), 'documents');
  if (lib) {
    add('Document library', lib.id, await G.listPermissions(p.driveId, lib.id), [], () => 'Your library should not be shared; documents are issued as copies');
    for (const f of await G.listChildrenById(p.driveId, lib.id))
      if (f.shared) add(`Document library: ${f.name}`, f.id, await G.listPermissions(p.driveId, f.id), [], () => 'Shared outside the app');
  }
  for (const t of await db.tenancies.where('propertyId').equals(p.id).toArray()) {
    const label = t.tenants.map((x) => x.name || x.email).join(', ') || 'tenancy';
    const fid = await tenancyFolderId(p, t);
    const expected = t.tenants.filter((x) => !x.removedAt).map((x) => lower(x.email));
    if (fid) add(`Tenancy folder (${label})`, fid, await G.listPermissions(p.driveId, fid), expected, (ok) => (ok ? 'Tenant on this tenancy' : 'Not a current tenant of this tenancy'));
    for (const ref of t.tenants) {
      const st = await issueState(t.id, ref.email);
      const fid2 = st.folderId || ref.docsFolderId;
      if (!fid2) continue;
      const exp = ref.removedAt ? [] : [lower(ref.email)];
      add(`Documents for ${ref.name || ref.email}`, fid2, await G.listPermissions(p.driveId, fid2).catch(() => []), exp, (ok) => (ok ? 'Only this tenant' : 'Should only be this tenant'));
    }
  }
  return rows;
}

// ---------- tamper log (landlord) ----------

export interface TamperNote {
  id: string;
  name: string;
  kind: 'changed' | 'deleted' | 'unexpected';
  by?: string;
  at: string;
}

export async function noteTamper(propertyId: string, n: Omit<TamperNote, 'at'>) {
  const key = `tamper:${propertyId}`;
  const list = (await getKV<TamperNote[]>(key)) || [];
  if (list.some((x) => x.id === n.id && x.kind === n.kind)) return;
  await setKV(key, [{ ...n, at: nowIso() }, ...list].slice(0, 50));
}

export async function tamperNotes(propertyId: string) {
  return (await getKV<TamperNote[]>(`tamper:${propertyId}`)) || [];
}
