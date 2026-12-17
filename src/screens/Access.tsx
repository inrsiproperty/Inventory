import { useEffect, useState } from 'react';
import { Button, Card, Empty, Header, Screen, SectionTitle } from '../components/ui';
import { db, setKV, useLive } from '../lib/db';
import * as G from '../lib/graph';
import { rootTarget } from '../lib/root';
import { accessReport, tamperNotes, type AccessRow } from '../lib/sharing';
import { formatDateTime } from '../lib/util';

/** Landlord: every OneDrive share under this property, checked against who should have access. */
export function AccessScreen({ propertyId }: { propertyId: string }) {
  const p = useLive(() => db.properties.get(propertyId), [propertyId]);
  const tamper = useLive(() => tamperNotes(propertyId), [propertyId], []);
  const [rows, setRows] = useState<AccessRow[] | null>(null);
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState<string | null>(null);
  const [n, setN] = useState(0);

  useEffect(() => {
    if (!p) return;
    setRows(null);
    setErr(undefined);
    (async () => {
      const r = await rootTarget();
      const root =
        r.target.kind === 'folder'
          ? { driveId: r.target.driveId, itemId: r.target.folderId }
          : await G.getItem(r.target, r.prefix).then((it) => (it ? { driveId: it.parentReference?.driveId || p.driveId!, itemId: it.id } : undefined));
      setRows(await accessReport(p, root));
    })().catch((e) => setErr(e instanceof G.OfflineError ? 'Connect to the internet to check who has access.' : e instanceof Error ? e.message : 'Could not check'));
  }, [p?.id, n]);

  if (!p) return null;
  const problems = rows?.filter((r) => !r.ok) || [];
  const fine = rows?.filter((r) => r.ok) || [];
  const remove = async (r: AccessRow) => {
    if (!r.permissionId) return;
    setBusy(r.permissionId);
    try {
      await G.deletePermission(r.driveId, r.itemId, r.permissionId);
      setN(n + 1);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not remove');
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      <Header title="Who has access" sub={p.address} back={`/property/${propertyId}`} />
      <Screen>
        <Card>
          <p className="text-sm">
            The property folder is never shared. Each tenancy's folder is shared only with its tenants (they can add photos, notes and signatures), and
            documents go to each tenant in a read-only folder only they can open. This page reads every share from OneDrive and flags anything else.
          </p>
        </Card>
        {err && <p className="text-red-700 dark:text-red-300 mt-3">{err}</p>}
        {!rows && !err && <p className="mt-4 text-slate-500">Checking OneDrive…</p>}
        {rows && (
          <>
            <SectionTitle>{problems.length ? 'Needs attention' : 'Nothing unexpected'}</SectionTitle>
            {!problems.length && (
              <p className="text-green-800 dark:text-green-300 font-semibold" data-testid="access-ok">
                ✔ Only the right tenants have access.
              </p>
            )}
            <div className="space-y-2" data-testid="access-problems">
              {problems.map((r) => (
                <Card key={r.itemId + r.permissionId} className="!border-red-300 bg-red-50 dark:bg-red-950">
                  <p className="font-semibold">{r.who}</p>
                  <p className="text-sm">
                    {r.where} · {r.role}
                  </p>
                  <p className="text-sm text-red-800 dark:text-red-200">{r.note}</p>
                  <Button kind="danger" className="mt-2 !bg-red-700 !text-white" disabled={busy === r.permissionId} onClick={() => remove(r)} data-testid="remove-access">
                    Remove this access
                  </Button>
                </Card>
              ))}
            </div>
            <SectionTitle>Expected</SectionTitle>
            {!fine.length && <Empty>Nobody else has access yet.</Empty>}
            <ul className="space-y-1 text-sm" data-testid="access-expected">
              {fine.map((r) => (
                <li key={r.itemId + r.permissionId}>
                  ✔ <strong>{r.who}</strong> · {r.where} ({r.role === 'read' ? 'read only' : 'can add'})
                </li>
              ))}
            </ul>
          </>
        )}
        <SectionTitle>Files changed by someone else</SectionTitle>
        {!tamper?.length ? (
          <Empty>None seen.</Empty>
        ) : (
          <>
            <ul className="space-y-1 text-sm" data-testid="tamper-list">
              {tamper.map((t) => (
                <li key={t.id + t.kind}>
                  <strong>{t.kind === 'deleted' ? 'Deleted' : t.kind === 'changed' ? 'Changed' : 'Added'}</strong>: {t.name}
                  {t.by ? ` by ${t.by}` : ''} · noticed {formatDateTime(t.at)}
                </li>
              ))}
            </ul>
            <p className="text-xs text-slate-500 mt-2">
              Deleted files can be restored from your OneDrive recycle bin. Signed content is protected by its fingerprint and the PDF emailed to everyone.
            </p>
            <Button className="mt-2" onClick={() => setKV(`tamper:${propertyId}`, [])}>
              Clear this list
            </Button>
          </>
        )}
      </Screen>
    </>
  );
}
