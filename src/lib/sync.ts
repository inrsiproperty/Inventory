import { useEffect, useState } from 'react';
import { applyStructureOp, lockIfComplete } from './actions';
import { activeAccount, authConfigured, getToken } from './auth';
import { forgetRootPointerCheck, rootPath, rootTarget } from './root';
import { DOC_META_RE, RECEIPT_RE, docBlob, docFileName, docPlace, receiptFileName } from './documents';
import { addPendingGovDocs } from './govdocs';
import { migrateSharing, noteTamper, pullMyDocs, pushIssued, sharedTenancies, writePropertyCopy } from './sharing';
import { currentUser, db, forRemote, getSettings } from './db';
import { pushEmails } from './email';
import { bus } from './events';
import * as G from './graph';
import { ENTRY_FILE_RE, SETTINGS_PATH, SHARED_DOCS_DIR, entryFileName, inventoryDir, privateDocsDir, propertyRootPath, tenancyDir } from './paths';
import { makeThumb } from './photos';
import type { AppSettings, DocReceipt, Entry, Inventory, Item, Photo, PhotoPayload, Property, PropertyDocument, Room, SignaturePayload, StructureOp, SyncMeta, Tenancy } from './types';

// Offline-first sync. Everything is already safe on the phone; this uploads it to
// OneDrive, retrying with back-off, and pulls back anything new (delta query).
// Nothing is removed from the phone until OneDrive confirms it.

export type SyncState = 'idle' | 'syncing' | 'offline' | 'needs-sign-in' | 'not-configured' | 'error';

export interface SyncStatus {
  state: SyncState;
  pendingPhotos: number;
  pendingChanges: number;
  lastSyncAt?: string;
  lastError?: string;
  detail?: string;
  counted?: boolean; // false until the queue has been counted, so we never claim "all saved" too early
}

let status: SyncStatus = { state: navigator.onLine ? 'idle' : 'offline', pendingPhotos: 0, pendingChanges: 0, counted: false };
const listeners = new Set<(s: SyncStatus) => void>();

function setStatus(p: Partial<SyncStatus>) {
  status = { ...status, ...p };
  listeners.forEach((l) => l(status));
}

export function getSyncStatus() {
  return status;
}

export function useSyncStatus(): SyncStatus {
  const [s, setS] = useState(status);
  useEffect(() => {
    listeners.add(setS);
    setS(status);
    return () => {
      listeners.delete(setS);
    };
  }, []);
  return s;
}

export async function countPending() {
  const [photos, props, tens, invs, entries, exps, settings, files, emails, docs, receipts] = await Promise.all([
    db.photos.where('uploadStatus').equals('pending').count(),
    db.properties.where('dirty').equals(1).count(),
    db.tenancies.where('dirty').equals(1).count(),
    db.inventories.where('dirty').equals(1).count(),
    db.entries.where('dirty').equals(1).count(),
    db.exports.where('uploadStatus').equals('pending').count(),
    db.settings.where('dirty').equals(1).count(),
    db.files.where('uploadStatus').equals('pending').count(),
    db.emails.where('status').equals('pending').count(),
    db.documents.where('dirty').equals(1).count(),
    db.receipts.where('dirty').equals(1).count(),
  ]);
  return { pendingPhotos: photos, pendingChanges: props + tens + invs + entries + exps + settings + files + emails + docs + receipts };
}

async function refreshCounts() {
  setStatus({ ...(await countPending()), counted: true });
}

// ---------- retry bookkeeping ----------

function due(rec: { sync?: SyncMeta }) {
  return !rec.sync || !rec.sync.nextTryAt || rec.sync.nextTryAt <= Date.now();
}

function failed(prev: SyncMeta | undefined, err: unknown): SyncMeta {
  const attempts = (prev?.attempts || 0) + 1;
  const retry = err instanceof G.GraphError && err.retryAfterMs ? err.retryAfterMs : Math.min(2000 * 2 ** attempts, 5 * 60_000);
  return { ...prev, attempts, nextTryAt: Date.now() + retry, lastError: err instanceof Error ? err.message : String(err) };
}

/** Errors that should stop the whole cycle rather than just one file. */
function isFatal(e: unknown) {
  return (
    e instanceof G.AuthNeededError ||
    e instanceof G.OfflineError ||
    (e instanceof G.GraphError && (e.status === 429 || e.status === 503 || e.status === 507))
  );
}

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  let fatal: unknown = null;
  const worker = async () => {
    while (i < items.length && !fatal) {
      const x = items[i++];
      try {
        await fn(x);
      } catch (e) {
        if (isFatal(e)) fatal = e;
        else console.warn('sync item failed', e);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  if (fatal) throw fatal;
}

function target(p: Property): G.DriveTarget {
  if (!p.driveId || !p.folderId) throw new Error('Property folder not created yet');
  return { kind: 'folder', driveId: p.driveId, folderId: p.folderId };
}

/**
 * Where a path (written relative to the property folder) is for this phone. A tenant only has their
 * tenancy folder, so "tenancies/{id}/…" becomes "…" inside it.
 */
function at(p: Property, rel: string): [G.DriveTarget, string] {
  if (p.role === 'tenant' && p.shareTenancyId) {
    const pre = `tenancies/${p.shareTenancyId}/`;
    if (rel.startsWith(pre)) rel = rel.slice(pre.length);
  }
  return [target(p), rel];
}

async function rememberRemote(item: G.DriveItem, propertyId: string) {
  if (item?.id) await db.remoteFiles.put({ id: item.id, eTag: item.eTag || '', name: item.name, propertyId });
}

// ---------- serialisers (what goes into OneDrive) ----------

const serProperty = (p: Property) => JSON.stringify(forRemote(p), null, 2);
const serTenancy = (t: Tenancy) => JSON.stringify(forRemote(t), null, 2);
const serEntry = (e: Entry) => JSON.stringify(forRemote(e), null, 2);
const serSettings = (s: AppSettings) => JSON.stringify(forRemote(s, ['key']), null, 2);

async function serInventory(inv: Inventory) {
  const rooms = await db.rooms.where('inventoryId').equals(inv.id).toArray();
  const items = await db.items.where('inventoryId').equals(inv.id).toArray();
  return JSON.stringify(
    {
      ...forRemote(inv),
      rooms: rooms.sort((a, b) => a.order - b.order),
      items: items.sort((a, b) => a.order - b.order),
    },
    null,
    2,
  );
}

// ---------- push ----------

async function pushSettings() {
  const s = await db.settings.get('app');
  if (!s || !s.dirty || !due(s)) return;
  const props = await db.properties.toArray();
  if (props.length && props.every((p) => p.role === 'tenant')) return; // don't write into a tenant's own OneDrive
  const body = serSettings(s);
  try {
    const r = await rootTarget();
    await G.upload(r.target, rootPath(r, SETTINGS_PATH), body);
    const cur = await db.settings.get('app');
    if (cur && serSettings(cur) === body) await db.settings.update('app', { dirty: 0, sync: undefined });
  } catch (e) {
    if (isFatal(e)) throw e;
    await db.settings.update('app', { sync: failed(s.sync, e) });
  }
}

async function pushProperties() {
  const list = (await db.properties.where('dirty').equals(1).toArray()).filter((p) => due(p) && p.role !== 'tenant');
  for (const p of list) {
    const body = serProperty(p);
    try {
      let item: G.DriveItem;
      if (!p.folderId) {
        // First upload creates "Property Inventories/{slug}_{id}/" in the landlord's OneDrive.
        const r = await rootTarget();
        item = await G.upload(r.target, rootPath(r, `${propertyRootPath(p)}/property.json`), body);
        const driveId = item.parentReference?.driveId;
        const folderId = item.parentReference?.id;
        if (!driveId || !folderId) throw new Error('OneDrive did not return the folder');
        await db.properties.update(p.id, { driveId, folderId, landlordDriveUserId: item.createdBy?.user?.id });
      } else {
        item = await G.upload(target(p), 'property.json', body);
        if (!p.landlordDriveUserId && item.createdBy?.user?.id) await db.properties.update(p.id, { landlordDriveUserId: item.createdBy.user.id });
      }
      await rememberRemote(item, p.id);
      // Tenants read the property from a copy in their own tenancy folder.
      for (const t of sharedTenancies(await db.tenancies.where('propertyId').equals(p.id).toArray())) if (t.folderId) await writePropertyCopy(p, t.folderId);
      const cur = await db.properties.get(p.id);
      if (cur && serProperty(cur) === body) await db.properties.update(p.id, { dirty: 0, sync: undefined });
    } catch (e) {
      if (isFatal(e)) throw e;
      await db.properties.update(p.id, { sync: failed(p.sync, e) });
    }
  }
}

async function pushTenancies() {
  const list = (await db.tenancies.where('dirty').equals(1).toArray()).filter(due);
  for (const t of list) {
    const p = await db.properties.get(t.propertyId);
    if (!p?.folderId || p.role === 'tenant') continue;
    const body = serTenancy(t);
    try {
      const item = await G.upload(target(p), `${tenancyDir(t)}/tenancy.json`, body);
      await rememberRemote(item, p.id);
      if (item.parentReference?.id && item.parentReference.id !== t.folderId) await db.tenancies.update(t.id, { folderId: item.parentReference.id });
      const cur = await db.tenancies.get(t.id);
      if (cur && serTenancy(cur) === body) await db.tenancies.update(t.id, { dirty: 0, sync: undefined });
    } catch (e) {
      if (isFatal(e)) throw e;
      await db.tenancies.update(t.id, { sync: failed(t.sync, e) });
    }
  }
}

async function pushInventories() {
  const list = (await db.inventories.where('dirty').equals(1).toArray()).filter(due);
  for (const inv of list) {
    const p = await db.properties.get(inv.propertyId);
    if (!p?.folderId || p.role === 'tenant') continue;
    const rel = `${inventoryDir(inv)}/inventory.json`;
    const write = async (eTag?: string) => {
      const body = await serInventory(inv);
      // Only the landlord writes inventory.json, using its eTag (If-Match) so a stale copy is rejected.
      const item = await G.upload(target(p), rel, body, eTag ? { ifMatch: eTag } : { conflict: 'fail' });
      return { item, body };
    };
    try {
      let res: { item: G.DriveItem; body: string };
      try {
        res = await write(inv.sync?.eTag);
      } catch (e) {
        if (!(e instanceof G.GraphError) || (e.status !== 412 && e.status !== 409)) throw e;
        // Someone else wrote it. Pull their entries first, then write on top of the latest version.
        await pullProperty(p);
        const latest = await G.getItem(target(p), rel);
        res = await write(latest?.eTag);
      }
      await rememberRemote(res.item, p.id);
      const cur = await db.inventories.get(inv.id);
      const meta: SyncMeta = { attempts: 0, nextTryAt: 0, eTag: res.item.eTag };
      const still = cur ? (await serInventory(cur)) === res.body : false;
      await db.inventories.update(inv.id, { dirty: still ? 0 : 1, sync: meta });
    } catch (e) {
      if (isFatal(e)) throw e;
      await db.inventories.update(inv.id, { sync: { ...failed(inv.sync, e), eTag: inv.sync?.eTag } });
    }
  }
}

async function pushPhotos() {
  const list = (await db.photos.where('uploadStatus').equals('pending').toArray()).filter(due);
  const total = list.length;
  let done = 0;
  await pool(list, 3, async (ph) => {
    const p = await db.properties.get(ph.propertyId);
    const inv = await db.inventories.get(ph.inventoryId);
    if (!p?.folderId || !inv || p.accessRevoked) return;
    const full = await db.blobs.get(`${ph.id}:full`);
    if (!full) {
      await db.photos.update(ph.id, { uploadStatus: 'failed', sync: failed(ph.sync, new Error('Photo file missing on this phone')) });
      return;
    }
    const rel = `${inventoryDir(inv)}/${ph.fileName}`;
    try {
      let item: G.DriveItem | null;
      try {
        item = await G.upload(...at(p, rel), full.blob, {
          contentType: 'image/jpeg',
          conflict: 'fail',
          resumeUrl: ph.sync?.uploadUrl,
          onSession: (url) => db.photos.update(ph.id, { sync: { ...(ph.sync || { attempts: 0, nextTryAt: 0 }), uploadUrl: url } }).then(() => undefined),
        });
      } catch (e) {
        // Already there from an earlier attempt that lost its reply: confirm and carry on.
        if (!(e instanceof G.GraphError && e.status === 409)) throw e;
        item = await G.getItem(...at(p, rel));
        if (!item || item.size !== full.blob.size) throw e;
      }
      await rememberRemote(item, p.id);
      // OneDrive confirmed it: now the full-size copy can leave the phone (the thumbnail stays).
      await db.transaction('rw', [db.photos, db.blobs], async () => {
        await db.photos.update(ph.id, { uploadStatus: 'uploaded', remoteCreatedAt: item!.createdDateTime, hasFull: 0, sync: undefined });
        await db.blobs.delete(`${ph.id}:full`);
      });
      done++;
      setStatus({ detail: `Uploading photos ${done}/${total}` });
      await refreshCounts();
    } catch (e) {
      if (!isFatal(e)) await db.photos.update(ph.id, { sync: failed(ph.sync, e) });
      throw e;
    }
  });
}

async function pushFiles() {
  const list = (await db.files.where('uploadStatus').equals('pending').toArray()).filter(due);
  for (const f of list) {
    const p = await db.properties.get(f.propertyId);
    const inv = await db.inventories.get(f.inventoryId);
    const blob = await db.blobs.get(`${f.id}:file`);
    if (!p?.folderId || !inv || !blob || p.accessRevoked) continue;
    const rel = `${inventoryDir(inv)}/${f.relPath}`;
    try {
      let item: G.DriveItem | null;
      try {
        item = await G.upload(...at(p, rel), blob.blob, { contentType: f.contentType, conflict: 'fail' });
      } catch (e) {
        if (!(e instanceof G.GraphError && e.status === 409)) throw e;
        item = await G.getItem(...at(p, rel));
      }
      if (item) await rememberRemote(item, p.id);
      await db.files.update(f.id, { uploadStatus: 'uploaded', sync: undefined });
    } catch (e) {
      if (isFatal(e)) throw e;
      await db.files.update(f.id, { sync: failed(f.sync, e) });
    }
  }
}

async function pushEntries() {
  const list = (await db.entries.where('dirty').equals(1).toArray()).filter(due);
  // A photo's entry goes up after the photo itself.
  const pendingPhotoEntries = new Set([
    ...(await db.photos.where('uploadStatus').equals('pending').toArray()).map((p) => p.entryId),
    ...(await db.files.where('uploadStatus').equals('pending').toArray()).map((f) => f.entryId),
  ]);
  const ready = list.filter((e) => !pendingPhotoEntries.has(e.id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  await pool(ready, 4, async (e) => {
    const p = await db.properties.get(e.propertyId);
    const inv = await db.inventories.get(e.inventoryId);
    if (!p?.folderId || !inv || p.accessRevoked) return;
    const rel = `${inventoryDir(inv)}/entries/${entryFileName(e)}`;
    try {
      let item: G.DriveItem | null;
      try {
        // Entries are write-once: never overwrite.
        item = await G.upload(...at(p, rel), serEntry(e), { conflict: 'fail' });
      } catch (err) {
        if (!(err instanceof G.GraphError && err.status === 409)) throw err;
        item = await G.getItem(...at(p, rel));
      }
      if (item) await rememberRemote(item, p.id);
      await db.entries.update(e.id, { dirty: 0, sync: undefined });
    } catch (err) {
      if (!isFatal(err)) await db.entries.update(e.id, { sync: failed(e.sync, err) });
      throw err;
    }
  });
}

async function pushExports() {
  const list = (await db.exports.where('uploadStatus').equals('pending').toArray()).filter(due);
  for (const x of list) {
    const p = await db.properties.get(x.propertyId);
    const inv = await db.inventories.get(x.inventoryId);
    const pdf = await db.blobs.get(`${x.id}:pdf`);
    if (!p?.folderId || !inv || !pdf || p.accessRevoked) continue;
    try {
      const item = await G.upload(...at(p, `${inventoryDir(inv)}/${x.fileName}`), pdf.blob, {
        contentType: 'application/pdf',
        conflict: 'replace',
        resumeUrl: x.sync?.uploadUrl,
        onSession: (url) => db.exports.update(x.id, { sync: { ...(x.sync || { attempts: 0, nextTryAt: 0 }), uploadUrl: url } }).then(() => undefined),
      });
      await rememberRemote(item, p.id);
      // Tenants can edit the tenancy folder, so the landlord also keeps a copy of each signed PDF where only they can reach it.
      if ((p.role || 'landlord') === 'landlord' && inv.status === 'locked')
        await G.upload(target(p), `records/${inv.tenancyId}/${x.fileName.split('/').pop()}`, pdf.blob, { contentType: 'application/pdf', conflict: 'replace' });
      await db.exports.update(x.id, { uploadStatus: 'uploaded', remoteUrl: item.webUrl, sync: undefined });
    } catch (e) {
      if (isFatal(e)) throw e;
      await db.exports.update(x.id, { sync: failed(x.sync, e) });
    }
  }
}

// ---------- pull ----------

// ---------- documents ----------

const serDoc = (d: PropertyDocument) => JSON.stringify(forRemote(d), null, 2);

async function removeDocFiles(p: Property, d: PropertyDocument, where: 'library' | 'shared' | 'private') {
  const { t, dir } = await docPlace(p, where);
  for (const name of [d.storedName, docFileName(d)]) {
    const it = await G.getItem(t, `${dir}/${name}`);
    if (!it) continue;
    await db.remoteFiles.delete(it.id);
    await G.deleteItem(it.parentReference?.driveId || p.driveId!, it.id);
  }
}

async function pushDocuments() {
  const list = (await db.documents.where('dirty').equals(1).toArray()).filter(due);
  for (const d of list) {
    const p = await db.properties.get(d.propertyId);
    if (!p?.folderId || p.role === 'tenant') continue;
    try {
      if (d.deleted) {
        if (d.location && d.location !== 'issued') await removeDocFiles(p, d, d.location);
        await db.blobs.delete(`${d.id}:doc`);
        await db.documents.delete(d.id);
        continue;
      }
      // Every document lives in the landlord's library (the property folder, never shared).
      // Tenants get copies through pushIssued.
      const want = 'library' as const;
      const { t, dir } = await docPlace(p, want);
      if (d.location !== 'library' && d.location !== 'shared') {
        const blob = await docBlob(p, d);
        if (!blob) throw new Error('The file is not on this phone or in OneDrive');
        const item = await G.upload(t, `${dir}/${d.storedName}`, blob, { contentType: d.contentType });
        await rememberRemote(item, p.id);
        if (d.location === 'private') await removeDocFiles(p, d, 'private');
        await db.documents.update(d.id, { location: want });
      } else if (d.location === 'shared') await db.documents.update(d.id, { location: want });
      const cur = (await db.documents.get(d.id))!;
      const body = serDoc(cur);
      const meta = await G.upload(t, `${dir}/${docFileName(cur)}`, body);
      await rememberRemote(meta, p.id);
      const after = await db.documents.get(d.id);
      if (after && serDoc(after) === body && !after.deleted) await db.documents.update(d.id, { dirty: 0, sync: undefined });
    } catch (e) {
      if (isFatal(e)) throw e;
      await db.documents.update(d.id, { sync: failed(d.sync, e) });
    }
  }
}

async function pushReceipts() {
  const list = (await db.receipts.where('dirty').equals(1).toArray()).filter(due);
  for (const r of list) {
    const p = await db.properties.get(r.propertyId);
    if (!p?.folderId || p.accessRevoked) continue;
    try {
      const rel = p.shareTenancyId ? `tenancies/${p.shareTenancyId}/receipts/${receiptFileName(r)}` : `${SHARED_DOCS_DIR}/receipts/${receiptFileName(r)}`;
      const item = await G.upload(...at(p, rel), JSON.stringify(forRemote(r), null, 2));
      await rememberRemote(item, p.id);
      await db.receipts.update(r.id, { dirty: 0, sync: undefined });
    } catch (e) {
      if (isFatal(e)) throw e;
      await db.receipts.update(r.id, { sync: failed(r.sync, e) });
    }
  }
}

/** A document's metadata arrived from OneDrive. */
async function ingestDoc(remote: PropertyDocument, p: Property, where: 'shared' | 'private') {
  const cur = await db.documents.get(remote.id);
  if (cur?.dirty) return;
  const fileChanged = cur && (cur.storedName !== remote.storedName || cur.size !== remote.size);
  if (fileChanged) await db.blobs.delete(`${remote.id}:doc`);
  await db.documents.put({
    ...remote,
    propertyId: p.id,
    location: where,
    hasBlob: cur && !fileChanged ? cur.hasBlob : 0,
    dirty: 0,
  });
}

/** Landlord on another phone: private documents are outside the property folder, so list them. */
async function pullPrivateDocs(p: Property) {
  const r = await rootTarget();
  const files = await G.listChildren(r.target, rootPath(r, privateDocsDir(p)));
  const seen = new Set<string>();
  for (const f of files) {
    const m = DOC_META_RE.exec(f.name);
    if (!m || !f.file) continue;
    seen.add(m[1]);
    const known = await db.remoteFiles.get(f.id);
    if (known && known.eTag === f.eTag && (await db.documents.get(m[1]))) continue;
    await ingestDoc(await readJson<PropertyDocument>(f.parentReference?.driveId || p.driveId!, f.id, f['@microsoft.graph.downloadUrl']), p, 'private');
    await rememberRemote(f, p.id);
  }
  // Deleted on another phone.
  for (const d of await db.documents.where('propertyId').equals(p.id).toArray())
    if (d.location === 'private' && !d.dirty && !seen.has(d.id)) {
      await db.blobs.delete(`${d.id}:doc`);
      await db.documents.delete(d.id);
    }
}

let discovered = false;

async function readJson<T>(driveId: string, itemId: string, url?: string): Promise<T> {
  const b = await G.downloadById(driveId, itemId, url);
  return JSON.parse(await b.text()) as T;
}

/** On a new phone: find property folders already in OneDrive. */
async function discoverProperties() {
  if (discovered) return;
  const root = await rootTarget();
  const s = await db.settings.get('app');
  if (!s || !s.dirty) {
    const remote = await G.downloadByPath(root.target, rootPath(root, SETTINGS_PATH)).catch((e) => {
      if (isFatal(e)) throw e;
      return null;
    });
    if (remote) {
      const r = JSON.parse(await remote.text()) as Partial<AppSettings>;
      const local = await getSettings();
      await db.settings.put({ ...local, ...r, key: 'app', dirty: 0 });
    }
  }
  const folders = root.prefix ? await G.listChildren(root.target, root.prefix) : await G.listChildrenById((root.target as { driveId: string }).driveId, (root.target as { folderId: string }).folderId).catch((e) => {
    if (e instanceof G.GraphError && e.status === 404) return [];
    throw e;
  });
  const known = await db.properties.toArray();
  const knownFolders = new Set(known.map((p) => p.folderId));
  for (const f of folders) {
    if (!f.folder || f.name.startsWith('_') || knownFolders.has(f.id)) continue;
    const driveId = f.parentReference?.driveId;
    if (!driveId) continue;
    const blob = await G.downloadByPath({ kind: 'folder', driveId, folderId: f.id }, 'property.json').catch(() => null);
    if (!blob) continue;
    const remote = JSON.parse(await blob.text()) as Property;
    if (await db.properties.get(remote.id)) continue;
    await db.properties.put({ ...remote, folderName: remote.folderName || f.name, driveId, folderId: f.id, dirty: 0 });
  }
  discovered = true;
}

const rank = (name: string) => (name === 'property.json' ? 0 : name === 'tenancy.json' ? 1 : name === 'inventory.json' ? 2 : 3);

/** True unless OneDrive says the file was made by someone other than the landlord while claiming to be the landlord. */
function claimsCheck(e: Entry, f: G.DriveItem | undefined, p: Property): boolean {
  const claimsLandlord = e.authorRole === 'landlord' || (!!p.landlordId && e.authorId === p.landlordId);
  const by = f?.createdBy?.user?.id;
  if (!claimsLandlord || !by || !p.landlordDriveUserId) return true;
  return by.toLowerCase() === p.landlordDriveUserId.toLowerCase();
}

async function ingestEntry(e: Entry, f?: G.DriveItem, p?: Property) {
  if (await db.entries.get(e.id)) return;
  const verified = p ? claimsCheck(e, f, p) : true;
  await db.entries.put({ ...e, authorVerified: verified ? undefined : false, dirty: 0, sync: undefined });
  const isLandlord = verified && (p?.landlordId ? e.authorId === p.landlordId : e.authorRole === 'landlord');
  if (e.type === 'structure-change' && isLandlord) await applyStructureOp(e.payload as StructureOp);
  if (e.type === 'signature') {
    const sp = e.payload as SignaturePayload;
    if (sp.fileId && !(await db.files.get(sp.fileId)))
      await db.files.put({
        id: sp.fileId,
        entryId: e.id,
        inventoryId: e.inventoryId,
        propertyId: e.propertyId,
        relPath: sp.imageFile,
        contentType: 'image/png',
        uploadStatus: 'uploaded',
        hasBlob: 0,
      });
  }
  if (e.type === 'photo') {
    const meta = (e.payload as PhotoPayload).photo;
    if (meta && !(await db.photos.get(meta.id))) {
      const photo: Photo = {
        ...meta,
        inventoryId: e.inventoryId,
        propertyId: e.propertyId,
        roomId: e.roomId,
        itemId: e.itemId,
        authorId: e.authorId,
        uploadStatus: 'uploaded',
        hasFull: 0,
        hasThumb: 0,
      };
      await db.photos.put(photo);
    }
  }
}

/** Walks the whole property folder (used when delta isn't available, e.g. on a shared folder). */
async function walkTree(driveId: string, folderId: string): Promise<G.DriveItem[]> {
  const out: G.DriveItem[] = [];
  const queue = [folderId];
  while (queue.length) {
    const id = queue.shift()!;
    for (const c of await G.listChildrenById(driveId, id)) {
      if (c.folder) queue.push(c.id);
      else out.push(c);
    }
  }
  return out;
}

function byLandlord(f: G.DriveItem, p: Property) {
  const by = f.lastModifiedBy?.user?.id || f.createdBy?.user?.id;
  return !by || !p.landlordDriveUserId || by.toLowerCase() === p.landlordDriveUserId.toLowerCase();
}

/** Tenant: after the landlord moves sharing to tenancy folders, find ours from a tenancy.json we saw before. */
async function findMyTenancyFolder(p: Property): Promise<boolean> {
  const known = (await db.remoteFiles.where('propertyId').equals(p.id).toArray()).filter((f) => f.name === 'tenancy.json');
  for (const k of known) {
    try {
      const it = await G.getItemById(p.driveId!, k.id);
      const folderId = it.parentReference?.id;
      if (!folderId) continue;
      const t = JSON.parse(await (await G.downloadById(p.driveId!, k.id, it['@microsoft.graph.downloadUrl'])).text()) as Tenancy;
      await db.properties.update(p.id, { folderId, shareTenancyId: t.id, deltaLink: undefined, accessRevoked: false });
      return true;
    } catch (e) {
      if (e instanceof G.GraphError && (e.status === 403 || e.status === 404)) continue;
      throw e;
    }
  }
  return false;
}

async function pullProperty(p: Property) {
  if (!p.driveId || !p.folderId) return;
  if (p.role === 'tenant') {
    // Has the landlord removed our access? OneDrive answers 403/404 straight away.
    try {
      await G.getItemById(p.driveId, p.folderId);
      if (p.accessRevoked) await db.properties.update(p.id, { accessRevoked: false });
    } catch (e) {
      if (e instanceof G.GraphError && (e.status === 403 || e.status === 404)) {
        // The landlord may have moved us from the whole property to our own tenancy folder.
        const moved = !p.shareTenancyId && (await findMyTenancyFolder(p));
        if (moved) return pullProperty((await db.properties.get(p.id))!);
        await db.properties.update(p.id, { accessRevoked: true });
        return;
      }
      throw e;
    }
  }
  let items: G.DriveItem[];
  let deltaLink: string | undefined;
  try {
    const res = await G.delta(p.driveId, p.folderId, p.deltaLink);
    items = res.items;
    deltaLink = res.deltaLink;
  } catch (e) {
    if (e instanceof G.GraphError && (e.status === 410 || e.code === 'resyncRequired')) {
      const res = await G.delta(p.driveId, p.folderId);
      items = res.items;
      deltaLink = res.deltaLink;
    } else if (e instanceof G.GraphError && [400, 403, 405, 501].includes(e.status)) {
      items = await walkTree(p.driveId, p.folderId); // delta not offered here
    } else throw e;
  }

  // Files deleted in OneDrive (e.g. by someone using the OneDrive app directly): put entries back.
  for (const d of items.filter((i) => i.deleted)) {
    const known = await db.remoteFiles.get(d.id);
    if (!known) continue;
    await db.remoteFiles.delete(d.id);
    if (ENTRY_FILE_RE.test(known.name)) {
      const e = await db.entries.get(known.name.slice(-41, -5));
      if (e) await db.entries.update(e.id, { dirty: 1, sync: undefined });
    } else if (DOC_META_RE.test(known.name)) {
      const docId = DOC_META_RE.exec(known.name)![1];
      const d = await db.documents.get(docId);
      if (!d) continue;
      if (p.role !== 'tenant' && (d.location === 'library' || d.location === 'shared') && !d.deleted) {
        // Removed in OneDrive directly: put it back.
        await db.documents.update(docId, { location: undefined, dirty: 1, sync: undefined });
      }
    } else if (known.name.endsWith('.jpg')) {
      const photoId = known.name.slice(-40, -4);
      const ph = await db.photos.get(photoId);
      if (ph && (await db.blobs.get(`${photoId}:full`))) await db.photos.update(photoId, { uploadStatus: 'pending' });
      else if (ph && p.role !== 'tenant') await noteTamper(p.id, { id: d.id, name: known.name, kind: 'deleted' });
    } else if (/\.(pdf|png)$/i.test(known.name) && p.role !== 'tenant') {
      // A signed PDF or signature image this phone uploaded has gone.
      const stillOurs = (await db.exports.toArray()).some((x) => x.propertyId === p.id && x.fileName.endsWith(known.name)) || (await db.files.toArray()).some((x) => x.propertyId === p.id && x.relPath.endsWith(known.name));
      if (stillOurs) await noteTamper(p.id, { id: d.id, name: known.name, kind: 'deleted' });
    }
  }

  // Landlord: files the landlord made that someone else has since changed, or files that don't belong.
  if (p.role !== 'tenant' && p.landlordDriveUserId) {
    const me = p.landlordDriveUserId.toLowerCase();
    for (const f of items) {
      if (!f.file || f.deleted || f.name.endsWith('.json')) continue;
      const made = f.createdBy?.user?.id?.toLowerCase();
      const changed = f.lastModifiedBy?.user?.id?.toLowerCase();
      if (made === me && changed && changed !== me) await noteTamper(p.id, { id: f.id, name: f.name, kind: 'changed', by: f.lastModifiedBy?.user?.email || f.lastModifiedBy?.user?.displayName });
      else if (made && made !== me && !/\.(jpe?g|png)$/i.test(f.name)) await noteTamper(p.id, { id: f.id, name: f.name, kind: 'unexpected', by: f.createdBy?.user?.email || f.createdBy?.user?.displayName });
    }
  }

  const files = items.filter((i) => i.file && !i.deleted && i.name.endsWith('.json')).sort((a, b) => rank(a.name) - rank(b.name));
  const todo: G.DriveItem[] = [];
  for (const f of files) {
    const known = await db.remoteFiles.get(f.id);
    if (known && known.eTag === f.eTag) continue;
    if (ENTRY_FILE_RE.test(f.name)) {
      const entryId = f.name.slice(-41, -5);
      if (await db.entries.get(entryId)) {
        await rememberRemote(f, p.id);
        continue;
      }
    }
    todo.push(f);
  }
  const driveId = p.driveId;
  const handle = async (f: G.DriveItem) => {
    const url = f['@microsoft.graph.downloadUrl'];
    // property.json, tenancy.json and inventory.json are only ever written by the landlord.
    // property.json only counts in the folder this phone syncs (the copies in tenancy folders are for tenants).
    if ((rank(f.name) < 3 && !byLandlord(f, p)) || (f.name === 'property.json' && f.parentReference?.id && f.parentReference.id !== p.folderId)) {
      await rememberRemote(f, p.id);
      return;
    }
    if (f.name === 'property.json') {
      const r = await readJson<Property>(driveId, f.id, url);
      const cur = await db.properties.get(p.id);
      if (cur && !cur.dirty)
        await db.properties.put({
          ...cur,
          ...r,
          role: cur.role,
          driveId: cur.driveId,
          folderId: cur.folderId,
          deltaLink: cur.deltaLink,
          landlordDriveUserId: cur.landlordDriveUserId,
          accessRevoked: cur.accessRevoked,
          dirty: 0,
        });
    } else if (f.name === 'tenancy.json') {
      const r = await readJson<Tenancy>(driveId, f.id, url);
      const cur = await db.tenancies.get(r.id);
      if (!cur || !cur.dirty) await db.tenancies.put({ ...r, dirty: 0 });
    } else if (f.name === 'inventory.json') {
      const r = await readJson<Inventory & { rooms: Room[]; items: Item[] }>(driveId, f.id, url);
      const { rooms, items, ...inv } = r;
      const cur = await db.inventories.get(inv.id);
      if (!cur) {
        await db.inventories.put({ ...inv, dirty: 0, sync: { attempts: 0, nextTryAt: 0, eTag: f.eTag } });
        await applyStructureOp({ op: 'create-from-template', rooms, items });
      } else if (!cur.dirty) {
        await db.inventories.put({ ...cur, ...inv, dirty: 0, sync: { attempts: 0, nextTryAt: 0, eTag: f.eTag } });
      }
    } else if (ENTRY_FILE_RE.test(f.name)) {
      await ingestEntry(await readJson<Entry>(driveId, f.id, url), f, (await db.properties.get(p.id)) || p);
    } else if (DOC_META_RE.test(f.name)) {
      // The landlord's library (other landlord phones). Tenants get documents from their own folder instead.
      if (p.role !== 'tenant' && byLandlord(f, p)) await ingestDoc(await readJson<PropertyDocument>(driveId, f.id, url), (await db.properties.get(p.id)) || p, 'shared');
    } else if (RECEIPT_RE.test(f.name)) {
      const r = await readJson<DocReceipt>(driveId, f.id, url);
      const by = f.createdBy?.user?.id;
      // A receipt must be written by the person it names (or by an older client that didn't record it).
      const mine = !by || by.toLowerCase() === (r.userId || '').toLowerCase();
      if (mine && !(await db.receipts.get(r.id))?.dirty) await db.receipts.put({ ...r, propertyId: p.id, dirty: 0 });
    }
    await rememberRemote(f, p.id);
  };
  // Parents first (property, tenancies, inventories), then entries in parallel.
  for (const f of todo.filter((x) => rank(x.name) < 3)) await handle(f);
  await pool(
    todo.filter((x) => rank(x.name) === 3),
    4,
    handle,
  );
  if (deltaLink) await db.properties.update(p.id, { deltaLink });
}

async function fetchMissingFiles() {
  const missing = (await db.files.where('uploadStatus').equals('uploaded').toArray()).filter((f) => !f.hasBlob).slice(0, 10);
  for (const f of missing) {
    const p = await db.properties.get(f.propertyId);
    const inv = await db.inventories.get(f.inventoryId);
    if (!p?.folderId || !inv || p.accessRevoked) continue;
    const blob = await G.downloadByPath(...at(p, `${inventoryDir(inv)}/${f.relPath}`)).catch((e) => {
      if (isFatal(e)) throw e;
      return null;
    });
    if (!blob) continue;
    await db.blobs.put({ key: `${f.id}:file`, blob });
    await db.files.update(f.id, { hasBlob: 1 });
  }
}

async function fetchMissingThumbs() {
  const missing = (await db.photos.where('uploadStatus').equals('uploaded').toArray()).filter((p) => !p.hasThumb).slice(0, 12);
  await pool(missing, 3, async (ph) => {
    const p = await db.properties.get(ph.propertyId);
    const inv = await db.inventories.get(ph.inventoryId);
    if (!p?.folderId || !inv || p.accessRevoked) return;
    const blob = await G.downloadByPath(...at(p, `${inventoryDir(inv)}/${ph.fileName}`));
    if (!blob) return;
    await db.blobs.put({ key: `${ph.id}:thumb`, blob: await makeThumb(blob) });
    await db.photos.update(ph.id, { hasThumb: 1 });
  });
}

async function pullAll() {
  await discoverProperties();
  const props = (await db.properties.toArray()).filter((p) => p.folderId);
  for (const p of props) await pullProperty(p);
  for (const p of props) if ((p.role || 'landlord') === 'landlord') await pullPrivateDocs(p);
  const me = await currentUser();
  for (const p of props) if (p.role === 'tenant' && me) await pullMyDocs((await db.properties.get(p.id))!, me.email, isFatal);
  await fetchMissingThumbs();
  await fetchMissingFiles();
  // Landlord's phone: lock anything every party has now signed.
  for (const inv of await db.inventories.toArray()) {
    const p = await db.properties.get(inv.propertyId);
    if (inv.status !== 'locked' && (p?.role || 'landlord') === 'landlord') await lockIfComplete(inv.id);
  }
}

// ---------- engine ----------

let running = false;
let again = false;
let timer: ReturnType<typeof setTimeout> | undefined;

export function scheduleSync(delay = 1500) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = undefined;
    void syncNow();
  }, delay);
}

export async function syncNow(): Promise<void> {
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      await cycle();
    } while (again);
  } finally {
    running = false;
  }
  // Something still waiting (e.g. backing off after an error)? Try again later.
  const pending = status.pendingPhotos + status.pendingChanges;
  if (pending > 0 && (status.state === 'idle' || status.state === 'error')) scheduleSync(15_000);
}

async function cycle() {
  await refreshCounts();
  if (!authConfigured()) return setStatus({ state: 'not-configured' });
  if (!(await currentUser())) return setStatus({ state: 'needs-sign-in' });
  if (!navigator.onLine) return setStatus({ state: 'offline' });
  if (!activeAccount() || !(await getToken())) return setStatus({ state: navigator.onLine ? 'needs-sign-in' : 'offline' });
  setStatus({ state: 'syncing', lastError: undefined, detail: undefined });
  try {
    await pushSettings();
    await pushProperties();
    await pushTenancies();
    await pushInventories();
    await pushPhotos();
    await pushFiles();
    await pushEntries();
    await pushExports();
    await addPendingGovDocs();
    await pushDocuments();
    await pushReceipts();
    for (const p of await db.properties.toArray()) await migrateSharing(p);
    await pullAll();
    // Anything created while we were pulling (including a lock and its signed PDF).
    await pushInventories();
    await pushEntries();
    await pushExports();
    await pushDocuments();
    // Copies of issued documents into each tenant's own folder.
    for (const p of await db.properties.toArray()) await pushIssued(p, isFatal);
    await pushTenancies();
    // Email the signed PDF to tenants (landlord's phone, once Microsoft has allowed it).
    await pushEmails(isFatal);
    await refreshCounts();
    setStatus({ state: 'idle', lastSyncAt: new Date().toISOString(), detail: undefined });
  } catch (e) {
    console.warn('sync stopped', e);
    await refreshCounts();
    if (e instanceof G.AuthNeededError) setStatus({ state: 'needs-sign-in', detail: undefined });
    else if (e instanceof G.OfflineError) setStatus({ state: 'offline', detail: undefined });
    else setStatus({ state: 'error', lastError: e instanceof Error ? e.message : String(e), detail: undefined });
  }
}

let started = false;
export function startSyncEngine() {
  if (started) return;
  started = true;
  bus.addEventListener('local-change', () => {
    void refreshCounts();
    scheduleSync(1500);
  });
  window.addEventListener('online', () => scheduleSync(300));
  window.addEventListener('offline', () => setStatus({ state: 'offline' }));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') scheduleSync(500);
  });
  setInterval(() => scheduleSync(0), 60_000);
  void refreshCounts().then(() => {
    if (!navigator.onLine) setStatus({ state: 'offline' });
  });
  scheduleSync(500);
}

/** Forget the delta position so the next sync re-reads every property folder. */
export async function resyncFromOneDrive() {
  discovered = false;
  forgetRootPointerCheck();
  const props = await db.properties.toArray();
  for (const p of props) await db.properties.update(p.id, { deltaLink: undefined });
  await syncNow();
}
