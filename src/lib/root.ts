// Where the app keeps its "Property Inventories" folder in the landlord's OneDrive.
// By default it is at the top of OneDrive. A landlord can move it anywhere in their own OneDrive
// (Settings → OneDrive folder). The choice is remembered on this phone and in the app's own
// OneDrive folder (Apps/…/location.json), so other phones signed in to the same account find it too.
// Property folders keep their OneDrive ids when moved, so sync, sharing and join links carry on working.

import { ROOT_FOLDER } from './config';
import { getKV, setKV } from './db';
import * as G from './graph';

export interface RootLocation {
  driveId: string;
  folderId: string;
  /** Shown to people, e.g. "Documents/Lettings/Property Inventories" */
  path: string;
}

export interface RootTarget {
  target: G.DriveTarget;
  /** Prefix for paths under the target ('' when the target IS the root folder) */
  prefix: string;
  location?: RootLocation;
}

const LOCATION_FILE = 'location.json';
let checkedPointer = false;

export function rootPath(r: RootTarget, rel: string) {
  return r.prefix ? `${r.prefix}/${rel}` : rel;
}

export async function getRootLocation(): Promise<RootLocation | undefined> {
  return getKV<RootLocation>('rootLocation');
}

/** Resolve the root folder. Reads the pointer file once per session in case another phone moved it. */
export async function rootTarget(): Promise<RootTarget> {
  let loc = await getRootLocation();
  if (!checkedPointer && navigator.onLine) {
    checkedPointer = true;
    try {
      const remote = await G.readAppFile<RootLocation>(LOCATION_FILE);
      if (remote?.folderId && remote.folderId !== loc?.folderId) {
        await setKV('rootLocation', remote);
        loc = remote;
      }
    } catch (e) {
      if (e instanceof G.AuthNeededError || e instanceof G.OfflineError) checkedPointer = false;
      // Otherwise: no app folder access. Keep the location this phone knows.
    }
  }
  if (loc) return { target: { kind: 'folder', driveId: loc.driveId, folderId: loc.folderId }, prefix: '', location: loc };
  return { target: { kind: 'me-root' }, prefix: ROOT_FOLDER };
}

export function forgetRootPointerCheck() {
  checkedPointer = false;
}

function displayPath(it: G.DriveItem) {
  const parent = (it.parentReference?.path || '').replace(/^\/drive\/root:?/, '').replace(/^\//, '');
  return decodeURIComponent(parent ? `${parent}/${it.name}` : it.name);
}

/** The folder the app uses now, if it exists yet. */
async function currentRootItem(): Promise<G.DriveItem | null> {
  const r = await rootTarget();
  if (r.target.kind === 'folder') {
    try {
      return await G.getItemById(r.target.driveId, r.target.folderId);
    } catch (e) {
      if (e instanceof G.GraphError && e.status === 404) return null;
      throw e;
    }
  }
  return G.getItem({ kind: 'me-root' }, ROOT_FOLDER);
}

export async function describeRoot(): Promise<string> {
  const loc = await getRootLocation();
  return loc?.path || ROOT_FOLDER;
}

/**
 * Put the app's folder inside `parentId` (a folder in the user's own OneDrive).
 * Moves the existing folder, with everything in it, if there is one.
 */
export async function moveRootTo(driveId: string, parentId: string): Promise<RootLocation> {
  if (!navigator.onLine) throw new Error('You need a connection to move the OneDrive folder.');
  // Never put everything inside a folder that is shared: everyone it's shared with would see every property.
  let check: G.DriveItem | null = await G.getItemById(driveId, parentId);
  while (check) {
    if (check.shared && check.parentReference?.id)
      throw new Error(`"${check.name}" is shared with other people, so they would see all your properties. Pick a folder that isn't shared.`);
    check = check.parentReference?.id ? await G.getItemById(driveId, check.parentReference.id) : null;
  }
  const cur = await currentRootItem();
  let item: G.DriveItem;
  if (cur) {
    if (cur.parentReference?.id === parentId) item = cur;
    else {
      const dest = await G.getItemById(driveId, parentId);
      const destPath = dest.parentReference?.path ? displayPath(dest) : '';
      const curPath = displayPath(cur);
      if (cur.id === parentId || destPath === curPath || destPath.startsWith(curPath + '/'))
        throw new Error(`Pick a folder outside the "${cur.name}" folder.`);
      const clash = (await G.listChildrenById(driveId, parentId)).find((x) => x.name.toLowerCase() === cur.name.toLowerCase());
      if (clash) throw new Error(`There is already a folder called "${cur.name}" there. Pick another folder or rename that one in OneDrive.`);
      try {
        item = await G.moveItem(cur.parentReference?.driveId || driveId, cur.id, parentId);
      } catch (e) {
        if (e instanceof G.GraphError && e.status === 400) throw new Error('OneDrive would not move the folder there (you cannot put it inside itself).');
        throw e;
      }
    }
  } else {
    const existing = (await G.listChildrenById(driveId, parentId)).find((x) => x.folder && x.name.toLowerCase() === ROOT_FOLDER.toLowerCase());
    item = existing || (await G.createFolder(driveId, parentId, ROOT_FOLDER));
  }
  if (!item.parentReference?.path) item = await G.getItemById(driveId, item.id);
  const loc: RootLocation = { driveId: item.parentReference?.driveId || driveId, folderId: item.id, path: displayPath(item) };
  await setKV('rootLocation', loc);
  try {
    await G.writeAppFile(LOCATION_FILE, loc);
  } catch (e) {
    console.warn('Could not save the folder location for other phones', e);
  }
  return loc;
}
