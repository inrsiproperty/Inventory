import { useState } from 'react';
import { SyncBadge } from '../components/SyncBadge';
import { Button, Card, Chip, Empty, Field, Header, Icon, Screen, SectionTitle, Sheet, Thumb, inputCls } from '../components/ui';
import { ReportIssueButton, useUI } from '../components/Overlays';
import { ConfirmDeleteSheet } from '../components/ConfirmDelete';
import { expiryState } from '../lib/documents';
import { AddDocumentSheet } from './Documents';
import { tamperNotes } from '../lib/sharing';
import type { RootLocation } from '../lib/root';
import {
  createProperty,
  createTenancy,
  deleteProperty,
  deleteTenancy,
  deleteTenant,
  removeTenantAccess,
  tenancyLink,
  sendToTenant,
  startInventory,
  updateProperty,
  updateTenancy,
  type PropertyInput,
} from '../lib/actions';
import { loadInventoryData } from '../lib/state';
import { db, getKV, readSettings, useLive } from '../lib/db';
import { go } from '../lib/router';
import { defaultRoomChoices, type RoomChoice } from '../lib/templates';
import type { Furnishing, Inventory, PropertyType, TenantRef } from '../lib/types';
import { formatDate, formatDateTime, inventoryTypeLabel, plural } from '../lib/util';

export function statusLabel(inv: Inventory, locked?: boolean): string {
  if (inv.status === 'locked' || locked)
    return inv.lockReason === 'issued-not-signed-by-tenant' ? 'locked, issued (not signed by tenant)' : 'signed and locked';
  if (inv.status === 'in-review') return 'with tenant to review';
  if (inv.status === 'signed') return 'signed';
  return 'in progress';
}

// ---------- Properties list ----------

export function PropertiesScreen() {
  const data = useLive(async () => {
    const props = (await db.properties.toArray()).sort((a, b) => a.address.localeCompare(b.address));
    const tens = await db.tenancies.toArray();
    const invs = await db.inventories.toArray();
    return props.map((p) => {
      const t = tens.filter((x) => x.propertyId === p.id).sort((a, b) => b.startDate.localeCompare(a.startDate))[0];
      const inv = t ? invs.filter((i) => i.tenancyId === t.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] : undefined;
      return { p, t, inv };
    });
  }, []);
  // Disputes waiting for the landlord, per property.
  const badges = useLive(async () => {
    const out: Record<string, { open: number; locked: boolean }> = {};
    for (const inv of await db.inventories.toArray()) {
      const d = await loadInventoryData(inv.id);
      if (d) out[inv.id] = { open: d.role === 'landlord' ? d.openDisputes : 0, locked: d.locked };
    }
    return out;
  }, []);
  const docAlerts = useLive(async () => {
    const out: Record<string, number> = {};
    for (const d of await db.documents.toArray())
      if (!d.deleted && ['soon', 'expired'].includes(expiryState(d).state)) out[d.propertyId] = (out[d.propertyId] || 0) + 1;
    return out;
  }, []);
  const tenantOnly = !!data?.length && data.every((x) => x.p.role === 'tenant');
  return (
    <>
      <Header
        title="Properties"
        right={
          <button className="tap rounded-full p-2" aria-label="Settings" onClick={() => go('/settings')}>
            <Icon name="gear" />
          </button>
        }
      />
      <Screen
        bottom={
          tenantOnly ? (
            <ReportIssueButton ctx={{}} kind="primary" className="flex-1 text-lg" />
          ) : (
            <>
              <Button kind="primary" className="flex-1 text-lg" onClick={() => go('/property/new')} data-testid="add-property">
                <Icon name="plus" /> Add property
              </Button>
              <ReportIssueButton ctx={{}} className="flex-1 text-lg" />
            </>
          )
        }
      >
        <SyncBadge />
        <div className="mt-4 space-y-3">
          {data && !data.length && <Empty>No properties yet. Tap Add property to start your first check-in.</Empty>}
          {data?.map(({ p, t, inv }) => (
            <Card key={p.id} onClick={() => go(`/property/${p.id}`)} className="flex gap-3 items-center">
              {p.coverPhotoId ? (
                <Thumb photoId={p.coverPhotoId} className="h-20 w-20 rounded-xl shrink-0" alt="" />
              ) : (
                <div className="h-20 w-20 rounded-xl shrink-0 bg-blue-50 dark:bg-blue-950 text-blue-700 dark:text-blue-300 flex items-center justify-center">
                  <Icon name="home" className="w-9 h-9" />
                </div>
              )}
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-lg leading-tight">{p.address}</p>
                <p className="text-slate-600 dark:text-slate-400">{p.postcode}</p>
                <p className="text-sm mt-1">
                  {t ? `${t.tenants.map((x) => x.name).join(', ') || 'Tenancy'} · from ${formatDate(t.startDate)}` : 'No tenancy yet'}
                </p>
                {p.role === 'tenant' && (
                  <p className="text-sm text-slate-600 dark:text-slate-400">You're the tenant{p.landlordName ? ` · landlord ${p.landlordName}` : ''}</p>
                )}
                {p.accessRevoked && <p className="text-sm font-semibold text-amber-800 dark:text-amber-200">Access ended by the landlord</p>}
                {inv && (
                  <p className="text-sm font-semibold text-blue-800 dark:text-blue-300">
                    {inventoryTypeLabel(inv.type)}: {statusLabel(inv, badges?.[inv.id]?.locked)}
                  </p>
                )}
                {inv && !!badges?.[inv.id]?.open && (
                  <p className="text-sm font-semibold text-red-700 dark:text-red-300" data-testid="dispute-badge">
                    ⚠ {plural(badges[inv.id].open, 'dispute')} to answer
                  </p>
                )}
                {(p.role || 'landlord') === 'landlord' && !!docAlerts?.[p.id] && (
                  <p className="text-sm font-semibold text-amber-800 dark:text-amber-200" data-testid="doc-alert">
                    {plural(docAlerts[p.id], 'document')} expired or expiring soon
                  </p>
                )}
              </div>
            </Card>
          ))}
        </div>
        {tenantOnly && (
          <Button kind="ghost" className="mt-4" onClick={() => go('/property/new')} data-testid="add-property">
            I'm a landlord: add a property of my own
          </Button>
        )}
      </Screen>
    </>
  );
}

// ---------- Add / edit property ----------

export function PropertyFormScreen({ id }: { id?: string }) {
  const existing = useLive(() => (id ? db.properties.get(id) : undefined), [id]);
  const [f, setF] = useState<PropertyInput | null>(id ? null : { address: '', postcode: '', type: 'flat', bedrooms: 2, furnishing: 'unfurnished' });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const counts = useLive(async () => {
    if (!id) return { invs: 0, locked: 0, docs: 0 };
    const invs = await db.inventories.where('propertyId').equals(id).toArray();
    return {
      invs: invs.length,
      locked: invs.filter((i) => i.status === 'locked' || i.status === 'signed').length,
      docs: await db.documents.where('propertyId').equals(id).count(),
    };
  }, [id]);
  if (id && existing && !f) setF({ address: existing.address, postcode: existing.postcode, type: existing.type, bedrooms: existing.bedrooms, furnishing: existing.furnishing });
  if (!f) return null;
  const set = (p: Partial<PropertyInput>) => setF({ ...f, ...p });
  const save = async () => {
    if (!f.address.trim()) return;
    if (id) {
      await updateProperty(id, f);
      go(`/property/${id}`);
    } else {
      const nid = await createProperty({ ...f, address: f.address.trim(), postcode: f.postcode.trim().toUpperCase() });
      go(`/property/${nid}`, true);
    }
  };
  return (
    <>
      <Header title={id ? 'Edit property' : 'Add property'} back={id ? `/property/${id}` : '/'} />
      <Screen
        bottom={
          <Button kind="primary" className="flex-1 text-lg" onClick={save} disabled={!f.address.trim()} data-testid="save-property">
            Save property
          </Button>
        }
      >
        <Field label="Address">
          <input className={inputCls} value={f.address} onChange={(e) => set({ address: e.target.value })} placeholder="Flat 2, 14 Gillygate, York" autoComplete="street-address" name="address" />
        </Field>
        <Field label="Postcode">
          <input className={inputCls} value={f.postcode} onChange={(e) => set({ postcode: e.target.value })} placeholder="YO31 7EQ" autoComplete="postal-code" name="postcode" />
        </Field>
        <Field label="Type" group>
          <div className="grid grid-cols-2 gap-2">
            {(['flat', 'house'] as PropertyType[]).map((t) => (
              <Chip key={t} selected={f.type === t} onClick={() => set({ type: t })}>
                {t === 'flat' ? 'Flat' : 'House'}
              </Chip>
            ))}
          </div>
        </Field>
        <Field label="Bedrooms" group>
          <div className="flex items-center gap-3">
            <Button aria-label="Fewer bedrooms" onClick={() => set({ bedrooms: Math.max(0, f.bedrooms - 1) })}>
              −
            </Button>
            <span className="text-2xl font-bold w-10 text-center" data-testid="bedrooms">
              {f.bedrooms}
            </span>
            <Button aria-label="More bedrooms" onClick={() => set({ bedrooms: Math.min(12, f.bedrooms + 1) })}>
              +
            </Button>
          </div>
        </Field>
        <Field label="Furnishing" group>
          <div className="grid grid-cols-3 gap-2">
            {(
              [
                ['furnished', 'Furnished'],
                ['part', 'Part'],
                ['unfurnished', 'Unfurnished'],
              ] as [Furnishing, string][]
            ).map(([v, l]) => (
              <Chip key={v} selected={f.furnishing === v} onClick={() => set({ furnishing: v })}>
                {l}
              </Chip>
            ))}
          </div>
        </Field>
        <p className="text-sm text-slate-600 dark:text-slate-400">You can pick a cover photo later from any inventory photo.</p>
        {id && existing && (existing.role || 'landlord') === 'landlord' && (
          <Button kind="danger" className="w-full mt-8" onClick={() => setConfirmDelete(true)} data-testid="delete-property">
            <Icon name="trash" /> Delete property
          </Button>
        )}
      </Screen>
      {confirmDelete && existing && (
        <ConfirmDeleteSheet
          title="Delete this property?"
          confirmLabel="Delete property"
          typeToConfirm
          onClose={() => setConfirmDelete(false)}
          onConfirm={async () => {
            await deleteProperty(existing.id);
            go('/', true);
          }}
        >
          <p>
            <strong>{existing.address}</strong> and everything in it will be deleted: {plural(counts?.invs || 0, 'inventory', 'inventories')}, photos,{' '}
            {plural(counts?.docs || 0, 'document')} and tenancies. Any tenant loses access straight away.
          </p>
          {!!counts?.locked && (
            <p className="font-semibold text-red-800 dark:text-red-200">
              {plural(counts.locked, 'inventory is', 'inventories are')} signed. That is your evidence for the deposit: download the PDF first if you may need it.
            </p>
          )}
          <p className="text-sm">In OneDrive the folder goes to your recycle bin, where you can restore it for a while if this was a mistake.</p>
        </ConfirmDeleteSheet>
      )}
    </>
  );
}

// ---------- Property ----------

export function PropertyScreen({ id }: { id: string }) {
  const data = useLive(async () => {
    const p = await db.properties.get(id);
    const tenancies = (await db.tenancies.where('propertyId').equals(id).toArray()).sort((a, b) => b.startDate.localeCompare(a.startDate));
    const invs = await db.inventories.where('propertyId').equals(id).toArray();
    const lockedIds = new Set<string>();
    for (const inv of invs) if ((await loadInventoryData(inv.id))?.locked) lockedIds.add(inv.id);
    return { p, tenancies, invs, lockedIds };
  }, [id]);
  const { toast } = useUI();
  const rootLoc = useLive(() => getKV<RootLocation>('rootLocation'), []);
  const docInfo = useLive(async () => {
    const docs = (await db.documents.where('propertyId').equals(id).toArray()).filter((d) => !d.deleted);
    const me = await getKV<string>('currentUserId');
    const receipts = await db.receipts.where('propertyId').equals(id).toArray();
    return {
      total: docs.length,
      alerts: docs.filter((d) => ['soon', 'expired'].includes(expiryState(d).state)).length,
      unconfirmed: docs.filter((d) => d.shared && !receipts.some((r) => r.docId === d.id && r.userId === me)).length,
    };
  }, [id]);
  const contracts = useLive(async () => (await db.documents.where('propertyId').equals(id).toArray()).filter((d) => !d.deleted && d.tenancyId && d.type === 'tenancy-agreement'), [id], []);
  const tamper = useLive(() => tamperNotes(id), [id], []);
  const [addContract, setAddContract] = useState<string | null>(null);
  const [manage, setManage] = useState<{ tenancyId: string; t: TenantRef } | null>(null);
  const [forget, setForget] = useState(false);
  const [startFor, setStartFor] = useState<string | null>(null);
  const [shareLink, setShareLink] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string>();
  if (!data) return null;
  const { p, tenancies, invs, lockedIds } = data;
  if (!p) return <Header title="Property not found" back="/" />;
  const landlord = (p.role || 'landlord') === 'landlord';

  const send = async (tenancyId: string, inventoryId: string) => {
    setBusy('send:' + tenancyId);
    setErr(undefined);
    try {
      setShareLink(await sendToTenant(tenancyId, inventoryId));
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not send');
    } finally {
      setBusy(null);
    }
  };
  const remove = async (tenancyId: string, t: TenantRef) => {
    if (!window.confirm(`Remove ${t.name || t.email}'s access to this property's OneDrive folder? They keep any PDFs they already have.`)) return;
    setBusy('remove:' + t.email);
    setErr(undefined);
    try {
      await removeTenantAccess(tenancyId, t.email);
      toast(`${t.name || t.email} no longer has access`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not remove access');
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <Header
        title={p.address}
        sub={p.postcode}
        back="/"
        right={
          landlord ? (
            <button className="tap rounded-full p-2" aria-label="Edit property" onClick={() => go(`/property/${id}/edit`)}>
              <Icon name="edit" />
            </button>
          ) : undefined
        }
      />
      <Screen
        bottom={
          landlord ? (
            <Button kind="primary" className="flex-1 text-lg" onClick={() => go(`/property/${id}/tenancy/new`)} data-testid="new-tenancy">
              <Icon name="plus" /> New tenancy
            </Button>
          ) : undefined
        }
      >
        {p.accessRevoked && (
          <Card className="mb-3 !border-amber-400 bg-amber-50 dark:bg-amber-950" >
            <p className="font-semibold" data-testid="access-ended">Your access to this property has ended.</p>
            <p className="text-sm">The landlord removed you from the shared folder. What's already on this phone, including any PDFs, stays here.</p>
          </Card>
        )}
        {p.coverPhotoId && <Thumb photoId={p.coverPhotoId} className="w-full h-44 rounded-2xl mb-3" alt="Cover photo" />}
        <Card>
          <p>
            {p.type === 'flat' ? 'Flat' : 'House'} · {plural(p.bedrooms, 'bedroom')} · {p.furnishing === 'part' ? 'part furnished' : p.furnishing}
          </p>
          {landlord ? (
            <p className="text-sm text-slate-600 dark:text-slate-400 mt-1 break-words" data-testid="property-folder">
              OneDrive folder: {rootLoc?.path || 'Property Inventories'}/{p.folderName}
            </p>
          ) : (
            <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
              Shared with you by {p.landlordName || 'your landlord'}
              {p.landlordEmail ? ` (${p.landlordEmail})` : ''}
            </p>
          )}
        </Card>
        <Card className="mt-3" onClick={() => go(`/property/${id}/documents`)} data-testid="open-documents">
          <div className="flex items-center gap-3">
            <Icon name="file" />
            <div className="flex-1">
              <p className="font-semibold">Documents</p>
              <p className="text-sm text-slate-600 dark:text-slate-400">
                {docInfo?.total ? plural(docInfo.total, 'document') : landlord ? 'Certificates, agreements and guides for this property' : 'Nothing shared yet'}
              </p>
              {landlord && !!docInfo?.alerts && (
                <p className="text-sm font-semibold text-amber-800 dark:text-amber-200">{plural(docInfo.alerts, 'document')} expired or expiring soon</p>
              )}
              {!landlord && !!docInfo?.unconfirmed && (
                <p className="text-sm font-semibold text-amber-800 dark:text-amber-200">{plural(docInfo.unconfirmed, 'document')} to look at</p>
              )}
            </div>
            <Icon name="next" />
          </div>
        </Card>
        {landlord && p.folderId && (
          <Card className="mt-3" onClick={() => go(`/property/${id}/access`)} data-testid="open-access">
            <div className="flex items-center gap-3">
              <Icon name="alert" />
              <div className="flex-1">
                <p className="font-semibold">Who has access</p>
                <p className="text-sm text-slate-600 dark:text-slate-400">Check every OneDrive share for this property</p>
                {!!tamper?.length && (
                  <p className="text-sm font-semibold text-red-700 dark:text-red-300" data-testid="tamper-badge">
                    {plural(tamper.length, 'file')} changed or removed by someone else
                  </p>
                )}
              </div>
              <Icon name="next" />
            </div>
          </Card>
        )}
        {err && <p className="text-red-700 dark:text-red-300 mt-3" data-testid="property-error">{err}</p>}
        <SectionTitle>Tenancies</SectionTitle>
        {!tenancies.length && <Empty>{landlord ? 'Add a tenancy (tenant names, emails and start date) to start the check-in.' : 'Loading from OneDrive…'}</Empty>}
        <div className="space-y-3">
          {tenancies.map((t) => {
            const ti = invs.filter((i) => i.tenancyId === t.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
            const checkIn = ti.find((i) => i.type === 'check-in');
            return (
              <Card key={t.id}>
                <div className="flex justify-between gap-2">
                  <div>
                    <p className="font-semibold">{t.tenants.map((x) => x.name).join(', ') || 'Tenants not named'}</p>
                    <p className="text-sm text-slate-600 dark:text-slate-400">
                      {formatDate(t.startDate)} {t.endDate ? `to ${formatDate(t.endDate)}` : 'onwards'}
                      {t.depositRef ? ` · deposit ref ${t.depositRef}` : ''}
                    </p>
                  </div>
                  {landlord && (
                    <button className="tap rounded-full p-2 shrink-0" aria-label="Edit tenancy" onClick={() => go(`/tenancy/${t.id}/edit`)}>
                      <Icon name="edit" className="w-5 h-5" />
                    </button>
                  )}
                </div>
                {(() => {
                  const c = contracts?.find((d) => d.tenancyId === t.id);
                  if (c)
                    return (
                      <button className="tap mt-2 flex w-full items-center gap-2 text-left text-sm" onClick={() => go(`/property/${id}/documents`)} data-testid="tenancy-contract">
                        <Icon name="file" className="w-5 h-5 text-blue-700 dark:text-blue-300" />
                        <span className="flex-1">
                          Tenancy agreement: <strong>{c.title}</strong>
                        </span>
                        <Icon name="next" className="w-5 h-5" />
                      </button>
                    );
                  return landlord ? (
                    <Button kind="ghost" className="mt-1 !px-0" onClick={() => setAddContract(t.id)} data-testid="add-tenancy-contract">
                      <Icon name="plus" /> Add tenancy agreement
                    </Button>
                  ) : null;
                })()}
                <div className="mt-3 space-y-2">
                  {ti.map((inv) => (
                    <Button key={inv.id} className="w-full justify-between" onClick={() => go(`/inventory/${inv.id}`)} data-testid="open-inventory">
                      <span>{inventoryTypeLabel(inv.type)}</span>
                      <span className="text-sm font-normal">{statusLabel(inv, lockedIds.has(inv.id))} ›</span>
                    </Button>
                  ))}
                  {landlord && !checkIn && (
                    <Button kind="primary" className="w-full" onClick={() => setStartFor(t.id)} data-testid="start-check-in">
                      Start check-in
                    </Button>
                  )}
                  {landlord && checkIn && !lockedIds.has(checkIn.id) && (
                    <Button
                      kind={checkIn.status === 'draft' ? 'primary' : 'secondary'}
                      className="w-full"
                      disabled={busy === 'send:' + t.id}
                      onClick={() => send(t.id, checkIn.id)}
                      data-testid="send-to-tenant"
                    >
                      <Icon name="share" /> {busy === 'send:' + t.id ? 'Sharing…' : checkIn.status === 'draft' ? 'Send to tenant' : 'Send again'}
                    </Button>
                  )}
                </div>
                {landlord && t.tenants.length > 0 && (
                  <div className="mt-4 border-t border-slate-200 dark:border-slate-800 pt-3 space-y-2">
                    <p className="text-sm font-semibold text-slate-600 dark:text-slate-400">Tenants</p>
                    {t.tenants.map((x) => (
                      <div key={x.email} className="flex items-center gap-2 justify-between">
                        <div className="min-w-0">
                          <p className="truncate">{x.name || x.email}</p>
                          <p className="text-xs text-slate-600 dark:text-slate-400">
                            {x.removedAt ? `Access removed ${formatDateTime(x.removedAt)}` : x.invitedAt ? `Invited ${formatDateTime(x.invitedAt)}` : 'Not invited yet'}
                          </p>
                        </div>
                        <div className="flex gap-1 shrink-0">
                          {x.invitedAt && !x.removedAt && (
                            <Button kind="danger" disabled={busy === 'remove:' + x.email} onClick={() => remove(t.id, x)} data-testid="remove-tenant">
                              Remove access
                            </Button>
                          )}
                          <button
                            className="tap rounded-full p-2 text-red-700 dark:text-red-300"
                            aria-label={`Delete ${x.name || x.email}`}
                            onClick={() => setManage({ tenancyId: t.id, t: x })}
                            data-testid="delete-tenant"
                          >
                            <Icon name="trash" className="w-5 h-5" />
                          </button>
                        </div>
                      </div>
                    ))}
                    {p.driveId && t.tenants.some((x) => x.invitedAt && !x.removedAt) && (
                      <Button
                        kind="ghost"
                        onClick={async () => {
                          const l = await tenancyLink(t.id);
                          if (l) setShareLink(l);
                          else setErr('Connect to the internet to get the link.');
                        }}
                      >
                        Show the tenant's link again
                      </Button>
                    )}
                  </div>
                )}
              </Card>
            );
          })}
        </div>
        {!landlord && (
          <Button kind="ghost" className="mt-6" onClick={() => setForget(true)} data-testid="forget-property">
            Remove this property from my phone
          </Button>
        )}
      </Screen>
      {manage && (
        <ConfirmDeleteSheet
          title={`Delete ${manage.t.name || manage.t.email}?`}
          confirmLabel="Delete tenant"
          onClose={() => setManage(null)}
          onConfirm={async () => {
            await deleteTenant(manage.tenancyId, manage.t.email);
            toast(`${manage.t.name || manage.t.email} deleted`);
            setManage(null);
          }}
        >
          <p>Takes them off this tenancy, for example after they move out or if they were added by mistake.</p>
          {manage.t.invitedAt && !manage.t.removedAt && <p>They also lose access to the tenancy folder straight away.</p>}
          <p>Documents issued to them are taken back.</p>
          <p className="text-sm">Anything they already signed or wrote in an inventory stays, as part of the record.</p>
        </ConfirmDeleteSheet>
      )}
      {addContract && (
        <AddDocumentSheet
          propertyId={id}
          tenancies={tenancies}
          initialType="tenancy-agreement"
          tenancyId={addContract}
          onClose={() => setAddContract(null)}
          onAdded={() => toast('Tenancy agreement added')}
        />
      )}
      {forget && (
        <ConfirmDeleteSheet
          title="Remove from this phone?"
          confirmLabel="Remove"
          onClose={() => setForget(false)}
          onConfirm={async () => {
            await deleteProperty(p.id);
            go('/', true);
          }}
        >
          <p>This only removes {p.address} from this phone. Nothing changes in your landlord's OneDrive. Download any PDFs you want to keep first.</p>
        </ConfirmDeleteSheet>
      )}
      {startFor && <StartCheckInSheet tenancyId={startFor} bedrooms={p.bedrooms} onClose={() => setStartFor(null)} />}
      {shareLink && <ShareLinkSheet link={shareLink} address={p.address} onClose={() => setShareLink(null)} />}
    </>
  );
}

function ShareLinkSheet({ link, address, onClose }: { link: string; address: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const text = `Here's the check-in inventory for ${address}. Please open this link on your phone and sign in with the email I invited (if it's a Gmail or other address, tap "Use Gmail or another email"). Then check each item and sign: ${link}`;
  return (
    <Sheet open onClose={onClose} title="Sent to your tenant">
      <p className="mb-3">
        Microsoft has emailed them an invitation to this tenancy's folder in your OneDrive (only this tenancy, not the rest of the property). Also
        send them this link by text or email; it opens the app straight on the inventory. They have 7 days to review and sign.
      </p>
      <p className="mb-3 text-sm text-slate-600 dark:text-slate-400">
        Tenants with Gmail or other addresses can use them: the app helps them make a free Microsoft account with that same address.
      </p>
      <p className="rounded-xl bg-slate-100 dark:bg-slate-800 p-3 text-sm break-all mb-3" data-testid="join-link">
        {link}
      </p>
      <div className="flex gap-2">
        <Button
          kind="primary"
          className="flex-1"
          onClick={async () => {
            if (navigator.share) await navigator.share({ title: 'Property inventory', text, url: link }).catch(() => undefined);
            else {
              await navigator.clipboard?.writeText(text).catch(() => undefined);
              setCopied(true);
            }
          }}
        >
          <Icon name="share" /> Share link
        </Button>
        <Button
          onClick={async () => {
            await navigator.clipboard?.writeText(link).catch(() => undefined);
            setCopied(true);
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
    </Sheet>
  );
}

function StartCheckInSheet({ tenancyId, bedrooms, onClose }: { tenancyId: string; bedrooms: number; onClose: () => void }) {
  const settings = useLive(() => readSettings(), []);
  const [choices, setChoices] = useState<RoomChoice[] | null>(null);
  const [extra, setExtra] = useState('');
  const [busy, setBusy] = useState(false);
  if (settings && !choices) setChoices(defaultRoomChoices(settings.templates, bedrooms));
  if (!choices) return null;
  const start = async () => {
    setBusy(true);
    const id = await startInventory(tenancyId, choices);
    onClose();
    go(`/inventory/${id}`);
  };
  return (
    <Sheet open onClose={onClose} title="Start check-in">
      <p className="mb-3 text-slate-700 dark:text-slate-300">Untick rooms the property doesn't have. Meters, keys, safety checks and documents are always included.</p>
      <div className="space-y-2 mb-3">
        {choices.map((c, i) => (
          <label key={i} className="flex items-center gap-3 rounded-xl border border-slate-200 dark:border-slate-700 px-3 min-h-12">
            <input
              type="checkbox"
              className="h-6 w-6 accent-blue-700"
              checked={c.include}
              onChange={(e) => setChoices(choices.map((x, j) => (j === i ? { ...x, include: e.target.checked } : x)))}
            />
            <input
              className="flex-1 bg-transparent py-3 text-base outline-none"
              value={c.name}
              aria-label="Room name"
              onChange={(e) => setChoices(choices.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))}
            />
          </label>
        ))}
      </div>
      <div className="flex gap-2 mb-4">
        <input className={inputCls} value={extra} onChange={(e) => setExtra(e.target.value)} placeholder="Add a room, e.g. Bathroom 2" />
        <Button
          onClick={() => {
            if (!extra.trim()) return;
            const key = /bath|shower|wc|en.?suite/i.test(extra) ? 'bathroom' : /bed/i.test(extra) ? 'bedroom' : 'custom';
            setChoices([...choices, { key, name: extra.trim(), include: true }]);
            setExtra('');
          }}
        >
          Add
        </Button>
      </div>
      <Button kind="primary" className="w-full text-lg" onClick={start} disabled={busy} data-testid="create-check-in">
        Create check-in
      </Button>
    </Sheet>
  );
}

// ---------- Tenancy form ----------

export function TenancyFormScreen({ propertyId, id }: { propertyId?: string; id?: string }) {
  const existing = useLive(() => (id ? db.tenancies.get(id) : undefined), [id]);
  const [tenants, setTenants] = useState<TenantRef[] | null>(id ? null : [{ name: '', email: '' }]);
  const [startDate, setStart] = useState(new Date().toISOString().slice(0, 10));
  const [endDate, setEnd] = useState('');
  const [depositRef, setDep] = useState('');
  const [err, setErr] = useState<string>();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const invCount = useLive(async () => (id ? (await db.inventories.where('tenancyId').equals(id).toArray()).length : 0), [id]);
  if (id && existing && !tenants) {
    setTenants(existing.tenants.length ? existing.tenants : [{ name: '', email: '' }]);
    setStart(existing.startDate);
    setEnd(existing.endDate || '');
    setDep(existing.depositRef || '');
  }
  if (!tenants) return null;
  const pid = propertyId || existing?.propertyId;
  const save = async () => {
    const clean = tenants.map((t) => ({ ...t, name: t.name.trim(), email: t.email.trim().toLowerCase() })).filter((t) => t.name || t.email);
    const input = { tenants: clean, startDate, endDate: endDate || undefined, depositRef: depositRef.trim() || undefined };
    setErr(undefined);
    try {
      if (id) await updateTenancy(id, input);
      else await createTenancy(pid!, input);
      go(`/property/${pid}`, !id);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save');
    }
  };
  return (
    <>
      <Header title={id ? 'Edit tenancy' : 'New tenancy'} back={`/property/${pid}`} />
      <Screen
        bottom={
          <Button kind="primary" className="flex-1 text-lg" onClick={save} disabled={!startDate} data-testid="save-tenancy">
            Save tenancy
          </Button>
        }
      >
        {tenants.map((t, i) => (
          <Card key={i} className="mb-3">
            <Field label={tenants.length > 1 ? `Tenant ${i + 1} name` : 'Tenant name'}>
              <input className={inputCls} value={t.name} name={`tenant-name-${i}`} onChange={(e) => setTenants(tenants.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
            </Field>
            <Field label="Email" hint="Used in phase 2 to share the property folder with them.">
              <input
                className={inputCls}
                type="email"
                inputMode="email"
                name={`tenant-email-${i}`}
                value={t.email}
                onChange={(e) => setTenants(tenants.map((x, j) => (j === i ? { ...x, email: e.target.value } : x)))}
              />
            </Field>
            {tenants.length > 1 && (
              <Button kind="danger" onClick={() => setTenants(tenants.filter((_, j) => j !== i))} data-testid="form-delete-tenant">
                <Icon name="trash" className="w-5 h-5" /> Delete tenant
              </Button>
            )}
          </Card>
        ))}
        <Button kind="ghost" className="mb-4" onClick={() => setTenants([...tenants, { name: '', email: '' }])}>
          <Icon name="plus" /> Add another tenant (joint tenancy)
        </Button>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Start date">
            <input className={inputCls} type="date" value={startDate} onChange={(e) => setStart(e.target.value)} name="start-date" />
          </Field>
          <Field label="End date (optional)">
            <input className={inputCls} type="date" value={endDate} onChange={(e) => setEnd(e.target.value)} />
          </Field>
        </div>
        <Field label="Deposit scheme reference (optional)">
          <input className={inputCls} value={depositRef} onChange={(e) => setDep(e.target.value)} />
        </Field>
        {err && <p className="text-red-700 dark:text-red-300 mb-3">{err}</p>}
        {id && (
          <Button kind="danger" className="w-full mt-6" onClick={() => setConfirmDelete(true)} data-testid="delete-tenancy">
            <Icon name="trash" /> Delete tenancy
          </Button>
        )}
      </Screen>
      {confirmDelete && existing && (
        <ConfirmDeleteSheet
          title="Delete this tenancy?"
          confirmLabel="Delete tenancy"
          typeToConfirm={!!invCount}
          onClose={() => setConfirmDelete(false)}
          onConfirm={async () => {
            await deleteTenancy(existing.id);
            go(`/property/${existing.propertyId}`, true);
          }}
        >
          <p>
            The tenancy for <strong>{existing.tenants.map((x) => x.name || x.email).join(', ') || 'unnamed tenants'}</strong>
            {invCount ? ` and its ${plural(invCount, 'inventory', 'inventories')} (with photos and signatures)` : ''} will be deleted. Tenants on it lose access to the
            property folder.
          </p>
          {!!invCount && <p className="font-semibold text-red-800 dark:text-red-200">Signed inventories are your deposit evidence. Download the PDF first if you may need it.</p>}
          <p className="text-sm">In OneDrive the tenancy folder goes to your recycle bin.</p>
        </ConfirmDeleteSheet>
      )}
    </>
  );
}
