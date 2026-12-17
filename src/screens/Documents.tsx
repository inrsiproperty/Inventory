import { useEffect, useRef, useState } from 'react';
import { ConfirmDeleteSheet } from '../components/ConfirmDelete';
import { useUI } from '../components/Overlays';
import { Button, Card, Chip, Empty, Field, Header, Icon, Screen, SectionTitle, Sheet, inputCls } from '../components/ui';
import { requestMailConsent } from '../lib/auth';
import { currentUser, db, useLive } from '../lib/db';
import {
  CHECKLISTS,
  DOC_TYPES,
  MAX_DOC_BYTES,
  acknowledgeDocument,
  addDocument,
  deleteDocument,
  docTypeInfo,
  emailDocuments,
  expiryState,
  getDocumentBlob,
  rulesFor,
  suggestExpiry,
  updateDocument,
} from '../lib/documents';
import { retryEmailsNeedingConsent } from '../lib/email';
import { updateProperty } from '../lib/actions';
import type { DocReceipt, DocRules, DocType, PropertyDocument } from '../lib/types';
import { formatDate, formatDateTime, plural } from '../lib/util';

function sizeText(n: number) {
  return n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}

export function ExpiryBadge({ d }: { d: Pick<PropertyDocument, 'expiresOn'> }) {
  const e = expiryState(d);
  if (e.state === 'none') return null;
  const cls =
    e.state === 'expired'
      ? 'bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200'
      : e.state === 'soon'
        ? 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200'
        : 'bg-green-50 text-green-900 dark:bg-green-950 dark:text-green-200';
  const text =
    e.state === 'expired' ? `Expired ${formatDate(d.expiresOn)}` : e.state === 'soon' ? `Expires in ${plural(e.days!, 'day')}` : `Valid to ${formatDate(d.expiresOn)}`;
  return (
    <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-semibold ${cls}`} data-testid="expiry-badge" data-state={e.state}>
      {text}
    </span>
  );
}

/** Gets the document ready to open (downloading it from OneDrive the first time) and gives a link to it. */
function useDocUrl(d: PropertyDocument) {
  const [url, setUrl] = useState<string>();
  const [file, setFile] = useState<File>();
  const [err, setErr] = useState<string>();
  useEffect(() => {
    let alive = true;
    let made: string | undefined;
    setErr(undefined);
    getDocumentBlob(d.id)
      .then((b) => {
        if (!alive) return;
        const typed = new File([b], d.fileName, { type: d.contentType || b.type || 'application/octet-stream' });
        made = URL.createObjectURL(typed);
        setFile(typed);
        setUrl(made);
      })
      .catch((e) => alive && setErr(e instanceof Error ? e.message : 'Could not open'));
    return () => {
      alive = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [d.id, d.storedName]);
  return { url, file, err };
}

export function DocumentsScreen({ propertyId }: { propertyId: string }) {
  const data = useLive(async () => {
    const p = await db.properties.get(propertyId);
    const docs = (await db.documents.where('propertyId').equals(propertyId).toArray()).filter((d) => !d.deleted);
    const receipts = await db.receipts.where('propertyId').equals(propertyId).toArray();
    const emails = (await db.emails.where('propertyId').equals(propertyId).toArray()).filter((e) => e.docIds?.length);
    const me = await currentUser();
    return { p, docs, receipts, emails, me };
  }, [propertyId]);
  const [adding, setAdding] = useState<DocType | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [emailing, setEmailing] = useState(false);
  const [err, setErr] = useState<string>();
  const { toast } = useUI();
  if (!data) return null;
  const { p, docs, receipts, emails, me } = data;
  if (!p) return <Header title="Property not found" back="/" />;
  const landlord = (p.role || 'landlord') === 'landlord';
  const rules = rulesFor(p);
  const byType = (t: DocType) => docs.filter((d) => d.type === t);
  const sorted = [...docs].sort((a, b) => DOC_TYPES.findIndex((x) => x.type === a.type) - DOC_TYPES.findIndex((x) => x.type === b.type) || b.createdAt.localeCompare(a.createdAt));
  const shared = sorted.filter((d) => d.shared);
  const priv = sorted.filter((d) => !d.shared);
  const needsConsent = emails.some((e) => e.status === 'needs-consent');
  const pendingEmail = emails.some((e) => e.status === 'pending');
  const missing = CHECKLISTS[rules].items.filter((i) => !byType(i.type).length);
  const current = open ? docs.find((d) => d.id === open) : undefined;

  const row = (d: PropertyDocument) => {
    const got = receipts.filter((r) => r.docId === d.id);
    const mine = me && got.some((r) => r.userId === me.id);
    return (
      <Card key={d.id} onClick={() => setOpen(d.id)} className="flex gap-3 items-start" data-testid="doc-row">
        <div className="h-12 w-12 rounded-xl shrink-0 bg-blue-50 dark:bg-blue-950 text-blue-700 dark:text-blue-300 flex items-center justify-center">
          <Icon name="file" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="font-semibold leading-tight">{d.title}</p>
          {d.title !== docTypeInfo(d.type).label && <p className="text-sm text-slate-600 dark:text-slate-400">{docTypeInfo(d.type).label}</p>}
          <div className="flex flex-wrap gap-2 mt-1 items-center">
            <ExpiryBadge d={d} />
            {d.issuedOn && <span className="text-xs text-slate-600 dark:text-slate-400">Issued {formatDate(d.issuedOn)}</span>}
          </div>
          {landlord && d.shared && (
            <p className="text-xs mt-1 text-slate-600 dark:text-slate-400" data-testid="doc-receipts">
              {got.length ? `Received by ${got.map((r) => r.name.split(' ')[0]).join(', ')}` : 'Not yet confirmed by a tenant'}
            </p>
          )}
          {!landlord && (
            <p className={`text-xs mt-1 font-semibold ${mine ? 'text-green-800 dark:text-green-300' : 'text-amber-800 dark:text-amber-200'}`}>
              {mine ? 'You confirmed you received this' : 'Please open and confirm you received it'}
            </p>
          )}
          {landlord && d.dirty ? <p className="text-xs text-slate-500 mt-1">Waiting to save to OneDrive</p> : null}
        </div>
      </Card>
    );
  };

  return (
    <>
      <Header title="Documents" sub={p.address} back={`/property/${propertyId}`} />
      <Screen
        bottom={
          landlord ? (
            <>
              <Button kind="primary" className="flex-1 text-lg" onClick={() => setAdding('gas-safety')} data-testid="add-document">
                <Icon name="plus" /> Add document
              </Button>
              {!!shared.length && (
                <Button className="flex-1 text-lg" onClick={() => setEmailing(true)} data-testid="email-documents">
                  ✉️ Email tenants
                </Button>
              )}
            </>
          ) : undefined
        }
      >
        {err && <p className="text-red-700 dark:text-red-300 mb-3">{err}</p>}
        {landlord && needsConsent && (
          <Card className="mb-3 !border-amber-400 bg-amber-50 dark:bg-amber-950">
            <p className="font-semibold">Allow the app to send email for you</p>
            <p className="text-sm mb-2">Documents waiting to be emailed. Microsoft will ask you once.</p>
            <Button
              kind="primary"
              onClick={async () => {
                await retryEmailsNeedingConsent();
                await requestMailConsent();
              }}
            >
              Allow sending email
            </Button>
          </Card>
        )}
        {landlord && pendingEmail && <p className="text-sm text-slate-600 dark:text-slate-400 mb-3">Email waiting to send; it goes at the next sync.</p>}

        {landlord && (
          <Card className="mb-2">
            <div className="flex items-center justify-between gap-2">
              <p className="font-semibold">Checklist ({CHECKLISTS[rules].label})</p>
              <select
                className="rounded-lg border border-slate-300 dark:border-slate-600 bg-transparent px-2 py-1 text-sm"
                value={rules}
                aria-label="Which rules"
                onChange={(e) => updateProperty(p.id, { docRules: e.target.value as DocRules })}
              >
                {(Object.keys(CHECKLISTS) as DocRules[]).map((k) => (
                  <option key={k} value={k}>
                    {CHECKLISTS[k].label}
                  </option>
                ))}
              </select>
            </div>
            {CHECKLISTS[rules].items.length ? (
              <ul className="mt-2 space-y-1" data-testid="doc-checklist">
                {CHECKLISTS[rules].items.map((i) => {
                  const have = byType(i.type);
                  const bad = have.length && have.every((d) => expiryState(d).state === 'expired');
                  return (
                    <li key={i.type} className="flex items-center gap-2">
                      <span aria-hidden className={have.length && !bad ? 'text-green-700' : 'text-slate-400'}>
                        {have.length && !bad ? '✔' : '○'}
                      </span>
                      <span className="flex-1 text-sm">
                        {docTypeInfo(i.type).label}
                        {i.note && <span className="text-slate-500"> ({i.note})</span>}
                        {bad ? <span className="text-red-700 dark:text-red-300 font-semibold"> expired</span> : null}
                      </span>
                      {!have.length && (
                        <button className="tap text-sm font-semibold text-blue-700 dark:text-blue-300 px-2" onClick={() => setAdding(i.type)}>
                          Add
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">No checklist for this property. Add whatever documents you need.</p>
            )}
            <p className="text-xs text-slate-500 mt-2">
              A starting list, not legal advice. Rules change, so check GOV.UK or mygov.scot for what applies to your tenancy. {missing.length ? `${missing.length} not added yet.` : ''}
            </p>
          </Card>
        )}

        <SectionTitle>{landlord ? 'Shared with tenants' : `From ${p.landlordName || 'your landlord'}`}</SectionTitle>
        {!shared.length && <Empty>{landlord ? 'Nothing shared yet. Documents you share appear in the tenant\u2019s app and in the shared OneDrive folder.' : 'No documents yet.'}</Empty>}
        <div className="space-y-2" data-testid="shared-docs">
          {shared.map(row)}
        </div>
        {landlord && (
          <>
            <SectionTitle>Private (only you)</SectionTitle>
            {!priv.length && <Empty>Private documents, such as Right to Rent checks and insurance, stay in your OneDrive only.</Empty>}
            <div className="space-y-2" data-testid="private-docs">
              {priv.map(row)}
            </div>
          </>
        )}
      </Screen>
      {adding && <AddDocumentSheet propertyId={propertyId} initialType={adding} onClose={() => setAdding(null)} onAdded={() => toast('Document added')} />}
      {current && (
        <DocumentSheet
          d={current}
          landlord={landlord}
          receipts={receipts.filter((r) => r.docId === current.id)}
          meId={me?.id}
          onClose={() => setOpen(null)}
          onEmail={async () => {
            try {
              const n = await emailDocuments(propertyId, [current.id]);
              toast(`Emailing to ${plural(n, 'tenant')}`);
            } catch (e) {
              setErr(e instanceof Error ? e.message : 'Could not email');
            }
          }}
        />
      )}
      {emailing && (
        <EmailDocumentsSheet
          docs={shared}
          onClose={() => setEmailing(false)}
          onSend={async (ids) => {
            const n = await emailDocuments(propertyId, ids);
            setEmailing(false);
            toast(`Emailing ${plural(ids.length, 'document')} to ${plural(n, 'tenant')}`);
          }}
        />
      )}
    </>
  );
}

function AddDocumentSheet({ propertyId, initialType, onClose, onAdded }: { propertyId: string; initialType: DocType; onClose: () => void; onAdded: () => void }) {
  const [type, setType] = useState<DocType>(initialType);
  const [title, setTitle] = useState('');
  const [issuedOn, setIssued] = useState('');
  const [expiresOn, setExpires] = useState('');
  const [expiryTouched, setExpiryTouched] = useState(false);
  const [shared, setShared] = useState(docTypeInfo(initialType).share);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!expiryTouched) setExpires(suggestExpiry(type, issuedOn) || '');
  }, [type, issuedOn, expiryTouched]);
  const save = async () => {
    if (!file) return setErr('Choose a file first.');
    if (file.size > MAX_DOC_BYTES) return setErr('That file is over 50 MB.');
    setBusy(true);
    setErr(undefined);
    try {
      await addDocument(propertyId, file, file.name, { type, title, issuedOn, expiresOn, shared });
      onAdded();
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not add');
      setBusy(false);
    }
  };
  return (
    <Sheet open onClose={onClose} title="Add document">
      <input
        ref={input}
        type="file"
        className="hidden"
        accept="application/pdf,image/*,.doc,.docx,.odt,.txt,.rtf,.xls,.xlsx"
        data-testid="doc-file"
        onChange={(e) => setFile(e.target.files?.[0] || null)}
      />
      <Button className="w-full mb-4 !justify-start" onClick={() => input.current?.click()} data-testid="choose-doc-file">
        <Icon name="upload" /> {file ? `${file.name} (${sizeText(file.size)})` : 'Choose file or take a photo'}
      </Button>
      <Field label="What is it?">
        <select
          className={inputCls}
          value={type}
          data-testid="doc-type"
          onChange={(e) => {
            const t = e.target.value as DocType;
            setType(t);
            setShared(docTypeInfo(t).share);
          }}
        >
          {DOC_TYPES.map((t) => (
            <option key={t.type} value={t.type}>
              {t.label}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Title (optional)" hint={`Leave blank to use "${docTypeInfo(type).label}"`}>
        <input className={inputCls} value={title} onChange={(e) => setTitle(e.target.value)} data-testid="doc-title" />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Issued on">
          <input className={inputCls} type="date" value={issuedOn} onChange={(e) => setIssued(e.target.value)} data-testid="doc-issued" />
        </Field>
        <Field label="Expires on">
          <input
            className={inputCls}
            type="date"
            value={expiresOn}
            onChange={(e) => {
              setExpiryTouched(true);
              setExpires(e.target.value);
            }}
            data-testid="doc-expires"
          />
        </Field>
      </div>
      <label className="flex items-start gap-3 rounded-xl border border-slate-200 dark:border-slate-700 p-3 mb-4">
        <input type="checkbox" className="h-6 w-6 mt-0.5 accent-blue-700" checked={shared} onChange={(e) => setShared(e.target.checked)} data-testid="doc-shared" />
        <span>
          <span className="font-semibold block">Share with tenants</span>
          <span className="text-sm text-slate-600 dark:text-slate-400">
            {shared ? 'Tenants with access to this property can open it in the app.' : 'Only you can see it. It is kept outside the shared folder.'}
          </span>
        </span>
      </label>
      {err && <p className="text-red-700 dark:text-red-300 mb-3">{err}</p>}
      <Button kind="primary" className="w-full text-lg" onClick={save} disabled={busy || !file} data-testid="save-document">
        {busy ? 'Saving…' : 'Save document'}
      </Button>
    </Sheet>
  );
}

function DocumentSheet({
  d,
  landlord,
  receipts,
  meId,
  onClose,
  onEmail,
}: {
  d: PropertyDocument;
  landlord: boolean;
  receipts: DocReceipt[];
  meId?: string;
  onClose: () => void;
  onEmail: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [f, setF] = useState({ type: d.type, title: d.title, issuedOn: d.issuedOn || '', expiresOn: d.expiresOn || '' });
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const { toast } = useUI();
  const mine = !!meId && receipts.some((r) => r.userId === meId);
  const doc = useDocUrl(d);
  const canShare = !!doc.file && typeof navigator.canShare === 'function' && navigator.canShare({ files: [doc.file] });
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(undefined);
    try {
      await fn();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  };
  if (confirm)
    return (
      <ConfirmDeleteSheet
        title="Delete document?"
        confirmLabel="Delete document"
        onClose={() => setConfirm(false)}
        onConfirm={async () => {
          await deleteDocument(d.id);
          toast('Document deleted');
          onClose();
        }}
      >
        <p>
          <strong>{d.title}</strong> will be removed from the app{d.shared ? ' and from your tenants\u2019 view' : ''}. In OneDrive it goes to your recycle bin.
        </p>
      </ConfirmDeleteSheet>
    );
  return (
    <Sheet open onClose={onClose} title={d.title}>
      <p className="text-sm text-slate-600 dark:text-slate-400">
        {docTypeInfo(d.type).label} · {d.fileName} · {sizeText(d.size)}
      </p>
      <div className="flex flex-wrap gap-2 my-2 items-center">
        <ExpiryBadge d={d} />
        {d.issuedOn && <span className="text-sm">Issued {formatDate(d.issuedOn)}</span>}
      </div>
      {doc.url ? (
        <div className="flex gap-2 my-3">
          <a
            href={doc.url}
            target="_blank"
            rel="noopener"
            className="tap flex-1 inline-flex items-center justify-center gap-2 rounded-xl px-4 font-semibold bg-blue-700 text-white text-lg"
            data-testid="open-document"
          >
            Open document
          </a>
          {canShare ? (
            <Button onClick={() => navigator.share({ files: [doc.file!], title: d.title }).catch(() => undefined)}>Save / share</Button>
          ) : (
            <a href={doc.url} download={d.fileName} className="tap inline-flex items-center justify-center rounded-xl px-4 font-semibold bg-slate-100 dark:bg-slate-800">
              Save
            </a>
          )}
        </div>
      ) : (
        <Button kind="primary" className="w-full my-3 text-lg" disabled data-testid="open-document-wait">
          {doc.err || 'Getting the document…'}
        </Button>
      )}
      {!landlord && (
        <Button
          className="w-full mb-3"
          disabled={busy || mine}
          data-testid="ack-document"
          onClick={() =>
            run(async () => {
              await acknowledgeDocument(d.id);
              toast('Thanks, your landlord can see you have it');
            })
          }
        >
          {mine ? '✔ You confirmed you received this' : "I've received this"}
        </Button>
      )}
      {landlord && (
        <>
          {d.shared && (
            <div className="mb-3">
              <p className="font-semibold text-sm text-slate-600 dark:text-slate-400">Tenants who confirmed they have it</p>
              {receipts.length ? (
                <ul className="text-sm" data-testid="receipt-list">
                  {receipts.map((r) => (
                    <li key={r.id}>
                      {r.name} · {formatDateTime(r.at)}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm">Nobody yet.</p>
              )}
            </div>
          )}
          <label className="flex items-center gap-3 rounded-xl border border-slate-200 dark:border-slate-700 p-3 mb-3">
            <input
              type="checkbox"
              className="h-6 w-6 accent-blue-700"
              checked={d.shared}
              data-testid="toggle-shared"
              onChange={(e) => run(() => updateDocument(d.id, { shared: e.target.checked }))}
            />
            <span>
              <span className="font-semibold block">Shared with tenants</span>
              <span className="text-sm text-slate-600 dark:text-slate-400">Untick to make it private again.</span>
            </span>
          </label>
          {editing ? (
            <Card className="mb-3">
              <Field label="Type">
                <select className={inputCls} value={f.type} onChange={(e) => setF({ ...f, type: e.target.value as DocType })}>
                  {DOC_TYPES.map((t) => (
                    <option key={t.type} value={t.type}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Title">
                <input className={inputCls} value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} />
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Issued on">
                  <input className={inputCls} type="date" value={f.issuedOn} onChange={(e) => setF({ ...f, issuedOn: e.target.value })} />
                </Field>
                <Field label="Expires on">
                  <input className={inputCls} type="date" value={f.expiresOn} onChange={(e) => setF({ ...f, expiresOn: e.target.value })} data-testid="edit-doc-expires" />
                </Field>
              </div>
              <Button
                kind="primary"
                className="w-full"
                disabled={busy}
                data-testid="save-doc-details"
                onClick={() =>
                  run(async () => {
                    await updateDocument(d.id, { type: f.type, title: f.title.trim() || docTypeInfo(f.type).label, issuedOn: f.issuedOn || undefined, expiresOn: f.expiresOn || undefined });
                    setEditing(false);
                  })
                }
              >
                Save details
              </Button>
            </Card>
          ) : (
            <Button className="w-full mb-3" onClick={() => setEditing(true)} data-testid="edit-document">
              <Icon name="edit" /> Edit details
            </Button>
          )}
          {d.shared && (
            <Button className="w-full mb-3" disabled={busy} onClick={() => run(onEmail)} data-testid="email-document">
              ✉️ Email to tenants
            </Button>
          )}
          <Button kind="danger" className="w-full" onClick={() => setConfirm(true)} data-testid="delete-document">
            <Icon name="trash" /> Delete document
          </Button>
        </>
      )}
      {err && <p className="text-red-700 dark:text-red-300 mt-3">{err}</p>}
    </Sheet>
  );
}

function EmailDocumentsSheet({ docs, onClose, onSend }: { docs: PropertyDocument[]; onClose: () => void; onSend: (ids: string[]) => Promise<void> }) {
  const [pick, setPick] = useState<Set<string>>(new Set(docs.map((d) => d.id)));
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState(false);
  return (
    <Sheet open onClose={onClose} title="Email documents to tenants">
      <p className="mb-3 text-sm text-slate-600 dark:text-slate-400">Sent from your own email to the current tenants, with a copy to you. Large files are listed instead of attached.</p>
      <div className="space-y-2 mb-4">
        {docs.map((d) => (
          <Chip
            key={d.id}
            selected={pick.has(d.id)}
            onClick={() => {
              const n = new Set(pick);
              if (n.has(d.id)) n.delete(d.id);
              else n.add(d.id);
              setPick(n);
            }}
          >
            {d.title}
          </Chip>
        ))}
      </div>
      {err && <p className="text-red-700 dark:text-red-300 mb-3">{err}</p>}
      <Button
        kind="primary"
        className="w-full text-lg"
        disabled={!pick.size || busy}
        data-testid="send-documents"
        onClick={async () => {
          setBusy(true);
          try {
            await onSend([...pick]);
          } catch (e) {
            setErr(e instanceof Error ? e.message : 'Could not email');
            setBusy(false);
          }
        }}
      >
        Email {plural(pick.size, 'document')}
      </Button>
    </Sheet>
  );
}
