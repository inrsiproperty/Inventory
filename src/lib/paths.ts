// OneDrive folder structure, exactly as in the spec:
//
// OneDrive/ (or wherever the landlord has put it: Settings → OneDrive folder)
//   Property Inventories/
//     _app/settings.json
//     _private/{address-slug}_{propertyId}/documents/   (older versions only: moved into documents/)
//     {address-slug}_{propertyId}/
//       property.json                     the property folder itself is never shared
//       documents/doc_{id}.json + {id}_{file name}   the landlord's document library (never shared)
//       issued/{tenancyId}/{person}/      copies issued to ONE tenant, shared read-only with them alone
//       records/{tenancyId}/              landlord-only copy of each signed PDF
//       tenancies/{tenancyId}/            shared (edit) with this tenancy's tenants only
//         tenancy.json, property.json (copy for tenants), receipts/
//         inventories/{type}_{date}_{inventoryId}/
//           inventory.json
//           entries/{timestamp}_{authorId}_{entryId}.json
//           photos/{room}/{item}/{timestamp}_{photoId}.jpg
//           signatures/{role}_{name}_{timestamp}.png
//           exports/Inventory_{address}_{type}_{date}_v{n}.pdf
//
// Paths below are relative to the property folder unless noted.

import type { Entry, Inventory, Property, Tenancy } from './types';
import { fileStamp, isoDate, safeSegment, slugify } from './util';

export const SETTINGS_PATH = '_app/settings.json'; // relative to the app's root folder

export function propertyFolderName(address: string, id: string) {
  return `${slugify(address)}_${id}`;
}

export function propertyRootPath(p: Property) {
  return p.folderName; // relative to the app's root folder
}

/** Landlord-only documents for a property, relative to the app's root folder. */
export function privateDocsDir(p: Pick<Property, 'folderName'>) {
  return `_private/${p.folderName}/documents`;
}

export const SHARED_DOCS_DIR = 'documents'; // relative to the property folder

export function tenancyDir(t: Pick<Tenancy, 'id'>) {
  return `tenancies/${t.id}`;
}

export function inventoryFolderName(type: string, createdAt: string, id: string) {
  return `${type}_${isoDate(createdAt)}_${id}`;
}

export function inventoryDir(inv: Pick<Inventory, 'tenancyId' | 'folderName'>) {
  return `tenancies/${inv.tenancyId}/inventories/${inv.folderName}`;
}

export function entryFileName(e: Pick<Entry, 'createdAt' | 'authorId' | 'id'>) {
  return `${fileStamp(e.createdAt)}_${safeSegment(e.authorId, 40)}_${e.id}.json`;
}

/** Relative to the inventory folder. */
export function photoFileName(roomName: string | undefined, itemName: string | undefined, takenAt: string, photoId: string) {
  return `photos/${safeSegment(roomName || 'General')}/${safeSegment(itemName || 'General')}/${fileStamp(takenAt)}_${photoId}.jpg`;
}

/** Relative to the inventory folder. */
export function exportFileName(address: string, type: string, date: string, version: number) {
  return `exports/Inventory_${slugify(address, 40)}_${type}_${isoDate(date)}_v${version}.pdf`;
}

export const ENTRY_FILE_RE = /^\d{8}T\d{6,9}Z_.+_[0-9a-f-]{36}\.json$/i;

export function encodePath(path: string) {
  return path
    .split('/')
    .filter(Boolean)
    .map((s) => encodeURIComponent(s))
    .join('/');
}
