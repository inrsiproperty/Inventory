import { useEffect, useState } from 'react';
import * as G from '../lib/graph';
import { moveRootTo, type RootLocation } from '../lib/root';
import { syncNow } from '../lib/sync';
import { Button, Icon, Sheet, inputCls } from './ui';

/** Browse the landlord's own OneDrive and choose where the "Property Inventories" folder goes. */
export function FolderPickerSheet({ current, onClose, onMoved }: { current?: RootLocation; onClose: () => void; onMoved: (loc: RootLocation) => void }) {
  const [trail, setTrail] = useState<{ id: string; name: string }[]>([]);
  const [driveId, setDriveId] = useState<string>();
  const [folders, setFolders] = useState<G.DriveItem[] | null>(null);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const here = trail[trail.length - 1];

  useEffect(() => {
    (async () => {
      try {
        const root = await G.myDriveRoot();
        setDriveId(root.parentReference?.driveId || driveFromId(root));
        setTrail([{ id: root.id, name: 'OneDrive' }]);
      } catch (e) {
        setErr(e instanceof G.OfflineError ? 'Connect to the internet to choose a folder.' : e instanceof Error ? e.message : 'Could not open OneDrive');
      }
    })();
  }, []);
  useEffect(() => {
    if (!here || !driveId) return;
    setFolders(null);
    G.listFolders(driveId, here.id)
      .then((f) => setFolders(f.filter((x) => x.id !== current?.folderId)))
      .catch((e) => setErr(e instanceof Error ? e.message : 'Could not list folders'));
  }, [here?.id, driveId]);

  const choose = async () => {
    if (!driveId || !here) return;
    setBusy(true);
    setErr(undefined);
    try {
      const loc = await moveRootTo(driveId, here.id);
      onMoved(loc);
      void syncNow();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not move the folder');
      setBusy(false);
    }
  };
  const create = async () => {
    if (!driveId || !here || !newName.trim()) return;
    setErr(undefined);
    try {
      const f = await G.createFolder(driveId, here.id, newName.trim());
      setNewName('');
      setTrail([...trail, { id: f.id, name: f.name }]);
    } catch (e) {
      setErr(e instanceof G.GraphError && e.status === 409 ? 'There is already a folder with that name here.' : e instanceof Error ? e.message : 'Could not create the folder');
    }
  };

  return (
    <Sheet open onClose={onClose} title="Choose where to keep it">
      <p className="text-sm text-slate-600 dark:text-slate-400 mb-3">
        Open the folder you want, then tap "Put it here". The app moves its "Property Inventories" folder, with everything in it. Tenants keep their access.
      </p>
      <nav className="flex flex-wrap items-center gap-1 text-sm mb-2" aria-label="Folder path" data-testid="picker-path">
        {trail.map((t, i) => (
          <span key={t.id} className="flex items-center gap-1">
            {i > 0 && <span className="text-slate-400">/</span>}
            <button className="tap underline-offset-2 hover:underline font-semibold text-blue-700 dark:text-blue-300" onClick={() => setTrail(trail.slice(0, i + 1))}>
              {t.name}
            </button>
          </span>
        ))}
      </nav>
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 divide-y divide-slate-200 dark:divide-slate-800 mb-3 max-h-72 overflow-y-auto">
        {!folders && !err && <p className="p-3 text-slate-500">Loading…</p>}
        {folders && !folders.length && <p className="p-3 text-slate-500">No folders here.</p>}
        {folders?.map((f) => (
          <button key={f.id} className="tap w-full flex items-center gap-3 px-3 py-3 text-left" onClick={() => setTrail([...trail, { id: f.id, name: f.name }])} data-testid="picker-folder">
            <Icon name="folder" className="w-5 h-5 text-slate-500" />
            <span className="flex-1 truncate">{f.name}</span>
            <Icon name="next" className="w-5 h-5" />
          </button>
        ))}
      </div>
      <div className="flex gap-2 mb-4">
        <input className={inputCls} value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="New folder name" data-testid="picker-new-name" />
        <Button onClick={create} disabled={!newName.trim()} data-testid="picker-create">
          Create
        </Button>
      </div>
      {err && (
        <p className="text-red-700 dark:text-red-300 mb-3" data-testid="picker-error">
          {err}
        </p>
      )}
      <Button kind="primary" className="w-full text-lg" disabled={busy || !here} onClick={choose} data-testid="picker-choose">
        {busy ? 'Moving…' : `Put it in ${here?.name || '…'}`}
      </Button>
    </Sheet>
  );
}

function driveFromId(item: G.DriveItem) {
  // Personal OneDrive item ids look like "{driveId}!{n}".
  return item.id.includes('!') ? item.id.split('!')[0] : '';
}
