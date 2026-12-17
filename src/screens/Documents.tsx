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
import { describeIssue, issueState, lower, recipients } from '../lib/sharing';
import { addGovDoc, govDocsFor, govManifest, govStatus, versionDate, type GovManifest } from '../lib/govdocs';
import type { DocReceipt, DocRules, DocType, IssueRule, PropertyDocument, Tenancy } from '../lib/types';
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

const tenancyLabel = (t: Tenancy) =>
  `${t.tenants.map((x) => x.name || x.email).join(', ') || 'Tenancy'} · from ${formatDate(t.startDate)}${t.status === 'ended' ? ' (ended)' : ''}`;

/** Newest running tenancy first, ended ones last. */
function sortTenancies(ts: Tenancy[]) {
  return [...ts].sort((a, b) => (a.status === 'ended' ? 1 : 0) - (b.status === 'ended' ? 1 : 0) || b.startDate.localeCompare(a.startDate));
}

/** Choose who a document is issued to: everyone on a tenancy, or particular tenants of it. */
export function IssuePicker({ tenancies, value, onChange, lockTenancy }: { tenancies: Tenancy[]; value: IssueRule[]; onChange: (v: IssueRule[]) => void; lockTenancy?: string }) {
  const list = sortTenancies(lockTenancy ? tenancies.filter((t) => t.id === lockTenancy) : tenancies);
  if (!list.length) return <p className="text-sm text-slate-600 dark:text-slate-400 mb-4">Add a tenancy first to issue documents to tenants.</p>;
  return (
    <div className="space-y-3 mb-4" data-testid="issue-picker">
      {list.map((t) => {
        const mine = value.filter((r) => r.tenancyId === t.id);
        const all = mine.some((r) => !r.email);
        const people = t.tenants.filter((x) => x.email.trim() && !x.removedAt);
        const set = (rules: IssueRule[]) => onChange([...value.filter((r) => r.tenancyId !== t.id), ...rules]);
        return (
          <div key={t.id} className="rounded-xl border border-slate-200 dark:border-slate-700 p-3">
            <p className="text-sm font-semibold mb-2">{tenancyLabel(t)}</p>
            <label className="flex items-center gap-3 min-h-10">
              <input
                type="checkbox"
                className="h-6 w-6 accent-blue-700"
                checked={all}
                onChange={(e) => set(e.target.checked ? [{ tenancyId: t.id }] : [])}
                data-testid={`issue-all-${t.id}`}
                aria-label={`Everyone on ${tenancyLabel(t)}`}
              />
              <span>Everyone on this tenancy{people.length > 1 ? ` (${people.length} tenants)` : ''}</span>
            </label>
            {people.length > 1 &&
              people.map((x) => (
                <label key={x.email} className="flex items-center gap-3 min-h-10 pl-6">
                  <input
                    type="checkbox"
                    className="h-6 w-6 accent-blue-700"
                    checked={all || mine.some((r) => r.email === lower(x.email))}
                    disabled={all}
                    data-testid="issue-person"
                    aria-label={`Only ${x.name || x.email}`}
                    onChange={(e) => {
                      const others = mine.filter((r) => r.email && r.email !== lower(x.email));
                      set(e.target.checked ? [...others, { tenancyId: t.id, email: lower(x.email) }] : others);
                    }}
                  />
                  <span>{x.name || x.email} only</span>
                </label>
              ))}
          </div>
        );
      })}
      <p className="text-xs text-slate-500">Each tenant gets a read-only copy in a OneDrive folder only they can open. Untick to take it back.</p>
    </div>
  );
}

type PersonStatus = { tenancyId: string; name: string; email: string; delivered: boolean; invited: boolean; receivedAt?: string };

export function DocumentsScreen({ propertyId }: { propertyId: string }) {
  const data = useLive(async () => {
    const p = await db.properties.get(propertyId);
    const docs = (await db.documents.where('propertyId').equals(propertyId).toArray()).filter((d) => !d.deleted);
    const receipts = await db.receipts.where('propertyId').equals(propertyId).toArray();
    const emails = (await db.emails.where('propertyId').equals(propertyId).toArray()).filter((e) => e.docIds?.length);
    const tenancies = await db.tenancies.where('propertyId').equals(propertyId).toArray();
    const me = await currentUser();
    // What each tenant has actually been given (copies in their folder) and confirmed.
    const status: Record<string, PersonStatus[]> = {};
    for (const d of docs) {
      status[d.id] = [];
      for (const r of recipients(d, tenancies)) {
        const st = await issueState(r.tenancyId, r.email);
        const ref = tenancies.find((t) => t.id === r.tenancyId)?.tenants.find((x) => lower(x.email) === r.email);
        status[d.id].push({ ...r, delivered: !!st.docs[d.id], invited: !!ref?.invitedAt, receivedAt: receipts.find((x) => x.docId === d.id && lower(x.email) === r.email)?.at });
      }
    }
    return { p, docs, receipts, emails, tenancies, me, status };
  }, [propertyId]);
  const [adding, setAdding] = useState<{ type: DocType; tenancyId?: string } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [gov, setGov] = useState<GovManifest | null | undefined>(undefined);
  const [govBusy, setGovBusy] = useState<string | null>(null);
  useEffect(() => {
    void govManifest().then(setGov);
  }, []);
  const [emailing, setEmailing] = useState(false);
  const [err, setErr] = useState<string>();
  const { toast } = useUI();
  if (!data) return null;
  const { p, docs, receipts, emails, tenancies, me, status } = data;
  if (!p) return <Header title="Property not found" back="/" />;
  const landlord = (p.role || 'landlord') === 'landlord';
  const rules = rulesFor(p);
  const live = sortTenancies(tenancies).filter((t) => t.status !== 'ended');
  const byType = (t: DocType) => docs.filter((d) => d.type === t);
  const order = (a: PropertyDocument, b: PropertyDocument) =>
    DOC_TYPES.findIndex((x) => x.type === a.type) - DOC_TYPES.findIndex((x) => x.type === b.type) || b.createdAt.localeCompare(a.createdAt);
  const contracts = docs.filter((d) => d.tenancyId && d.type === 'tenancy-agreement').sort(order);
  const others = docs.filter((d) => !contracts.includes(d)).sort(order);
  const issued = others.filter((d) => (landlord ? !!d.issue?.length : true));
  const priv = landlord ? others.filter((d) => !d.issue?.length) : [];
  const needsConsent = emails.some((e) => e.status === 'needs-consent');
  const pendingEmail = emails.some((e) => e.status === 'pending');
  const current = open ? docs.find((d) => d.id === open) : undefined;
  const contractFor = (tid: string) => contracts.find((d) => d.tenancyId === tid);
  const missingContracts = live.filter((t) => !contractFor(t.id));
  const checklist = CHECKLISTS[rules].items;
  const missing = checklist.filter((i) => (i.type === 'tenancy-agreement' ? missingContracts.length > 0 : !byType(i.type).length));

  const row = (d: PropertyDocument) => {
    const st = status[d.id] || [];
    const mine = me && receipts.some((r) => r.docId === d.id && r.userId === me.id);
    const contractOf = d.tenancyId ? tenancies.find((t) => t.id === d.tenancyId) : undefined;
    return (
      <Card key={d.id} onClick={() => setOpen(d.id)} className="flex gap-3 items-start" data-testid="doc-row">
        <div className="h-12 w-12 rounded-xl shrink-0 bg-blue-50 dark:bg-blue-950 text-blue-700 dark:text-blue-300 flex items-center justify-center">
          <Icon name="file" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="font-semibold leading-tight">{d.title}</p>
          {d.title !== docTypeInfo(d.type).label && <p className="text-sm text-slate-600 dark:text-slate-400">{docTypeInfo(d.type).label}</p>}
          {landlord && contractOf && <p className="text-sm text-slate-600 dark:text-slate-400">For {tenancyLabel(contractOf)}</p>}
          <div className="flex flex-wrap gap-2 mt-1 items-center">
            <ExpiryBadge d={d} />
            {d.issuedOn && <span className="text-xs text-slate-600 dark:text-slate-400">Issued {formatDate(d.issuedOn)}</span>}
          </div>
          {landlord && (
            <p className="text-xs mt-1 text-slate-600 dark:text-slate-400" data-testid="doc-issued-to">
              {describeIssue(d.issue, tenancies)}
              {st.length ? ` · ${st.filter((x) => x.receivedAt).length}/${st.length} confirmed` : ''}
            </p>
          )}
          {landlord && st.some((x) => x.receivedAt) && (
            <p className="text-xs text-green-800 dark:text-green-300" data-testid="doc-receipts">
              Received by {st.filter((x) => x.receivedAt).map((x) => x.name.split(' ')[0]).join(', ')}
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
              <Button kind="primary" className="flex-1 text-lg" onClick={() => setAdding({ type: 'gas-safety' })} data-testid="add-document">
                <Icon name="plus" /> Add document
              </Button>
              {docs.some((d) => d.issue?.length) && (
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
            {checklist.length ? (
              <ul className="mt-2 space-y-1" data-testid="doc-checklist">
                {checklist.map((i) => {
                  const contract = i.type === 'tenancy-agreement';
                  const have = contract ? (live.length && !missingContracts.length ? contracts : []) : byType(i.type);
                  const bad = have.length && have.every((d) => expiryState(d).state === 'expired');
                  return (
                    <li key={i.type} className="flex items-center gap-2">
                      <span aria-hidden className={have.length && !bad ? 'text-green-700' : 'text-slate-400'}>
                        {have.length && !bad ? '✔' : '○'}
                      </span>
                      <span className="flex-1 text-sm">
                        {docTypeInfo(i.type).label}
                        {contract ? <span className="text-slate-500"> (one for each tenancy)</span> : i.note && <span className="text-slate-500"> ({i.note})</span>}
                        {bad ? <span className="text-red-700 dark:text-red-300 font-semibold"> expired</span> : null}
                      </span>
                      {!have.length && (!contract || missingContracts.length > 0) && (
                        <button className="tap text-sm font-semibold text-blue-700 dark:text-blue-300 px-2" onClick={() => setAdding({ type: i.type, tenancyId: contract ? missingContracts[0]?.id : undefined })}>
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

        {landlord && gov !== undefined && (
          <Card className="mb-2" data-testid="gov-docs">
            <p className="font-semibold">Official documents ({CHECKLISTS[rules].label})</p>
            {!gov ? (
              <p className="text-sm text-slate-600 dark:text-slate-400">Connect to the internet to see the latest official documents.</p>
            ) : !govDocsFor(p, gov).length ? (
              <p className="text-sm text-slate-600 dark:text-slate-400">None for this property's rules.</p>
            ) : (
              <ul className="mt-2 space-y-3">
                {govDocsFor(p, gov).map((g) => (
                  <li key={g.key} data-testid="gov-doc">
                    <p className="text-sm font-semibold">{g.title}</p>
                    <p className="text-xs text-slate-600 dark:text-slate-400">
                      {versionDate(g) ? `Version of ${formatDate(versionDate(g))}` : 'Latest version'} · {g.note}
                    </p>
                    {govStatus(g, tenancies, docs).map((x) => (
                      <div key={x.tenancy.id} className="flex items-center justify-between gap-2 mt-1 text-sm">
                        <span className={x.state === 'current' ? 'text-green-800 dark:text-green-300' : x.state === 'older' ? 'text-amber-800 dark:text-amber-200 font-semibold' : 'text-slate-600 dark:text-slate-400'}>
                          {x.state === 'current' ? '✔ ' : x.state === 'older' ? '⚠ ' : '○ '}
                          {x.tenancy.tenants.map((y) => y.name.split(' ')[0] || y.email).join(', ') || 'Tenancy'}
                          {x.state === 'current' ? ': has the latest' : x.state === 'older' ? ': has an older version' : ': not given'}
                        </span>
                        {x.state !== 'current' && (
                          <Button
                            kind="ghost"
                            className="!min-h-9 !px-2 text-sm"
                            disabled={govBusy === g.key + x.tenancy.id}
                            data-testid="add-gov-doc"
                            onClick={async () => {
                              setGovBusy(g.key + x.tenancy.id);
                              try {
                                await addGovDoc(x.tenancy, g);
                                toast(`${g.title} added and issued`);
                              } catch (e) {
                                setErr(e instanceof Error ? e.message : 'Could not add');
                              } finally {
                                setGovBusy(null);
                              }
                            }}
                          >
                            {x.state === 'older' ? 'Give new version' : 'Add'}
                          </Button>
                        )}
                      </div>
                    ))}
                  </li>
                ))}
              </ul>
            )}
            <p className="text-xs text-slate-500 mt-2">
              Checked daily on GOV.UK and gov.scot. New tenancies get the latest ones automatically (Settings). Crown copyright, Open Government Licence v3.0.
            </p>
          </Card>
        )}

        {(landlord || contracts.length > 0) && <SectionTitle>{landlord ? 'Tenancy agreements' : 'Your tenancy agreement'}</SectionTitle>}
        {landlord && (
          <div className="space-y-2 mb-2" data-testid="contracts">
            {sortTenancies(tenancies).map((t) => {
              const c = contractFor(t.id);
              return c ? (
                row(c)
              ) : (
                <Card key={t.id}>
                  <p className="text-sm text-slate-600 dark:text-slate-400">{tenancyLabel(t)}</p>
                  <Button kind="ghost" className="mt-1 !px-0" onClick={() => setAdding({ type: 'tenancy-agreement', tenancyId: t.id })} data-testid="add-contract">
                    <Icon name="plus" /> Add tenancy agreement
                  </Button>
                </Card>
              );
            })}
            {!tenancies.length && <Empty>Add a tenancy first, then its agreement.</Empty>}
          </div>
        )}
        {!landlord && <div className="space-y-2">{contracts.map(row)}</div>}

        <SectionTitle>{landlord ? 'Issued to tenants' : `Documents from ${p.landlordName || 'your landlord'}`}</SectionTitle>
        {!issued.length && <Empty>{landlord ? 'Nothing issued yet. Add a document and choose who gets it.' : 'No documents yet.'}</Empty>}
        <div className="space-y-2" data-testid="shared-docs">
          {issued.map(row)}
        </div>
        {landlord && (
          <>
            <SectionTitle>Not issued (only you)</SectionTitle>
            {!priv.length && <Empty>Documents you keep to yourself, such as Right to Rent checks and insurance.</Empty>}
            <div className="space-y-2" data-testid="private-docs">
              {priv.map(row)}
            </div>
          </>
        )}
      </Screen>
      {adding && (
        <AddDocumentSheet
          propertyId={propertyId}
          tenancies={tenancies}
          initialType={adding.type}
          tenancyId={adding.tenancyId}
          onClose={() => setAdding(null)}
          onAdded={() => toast('Document added')}
        />
      )}
      {current && (
        <DocumentSheet
          d={current}
          landlord={landlord}
          tenancies={tenancies}
          people={status[current.id] || []}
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
          docs={docs.filter((d) => d.issue?.length).sort(order)}
          onClose={() => setEmailing(false)}
          onSend={async (ids) => {
            const n = await emailDocuments(propertyId, ids);
            setEmailing(false);
            toast(`Emailing ${plural(n, 'tenant')} the documents issued to them`);
          }}
        />
      )}
    </>
  );
}

function defaultIssue(type: DocType, tenancies: Tenancy[], tenancyId?: string): IssueRule[] {
  if (tenancyId) return [{ tenancyId }];
  if (!docTypeInfo(type).share) return [];
  const t = sortTenancies(tenancies).find((x) => x.status !== 'ended');
  return t ? [{ tenancyId: t.id }] : [];
}

export function AddDocumentSheet({
  propertyId,
  tenancies,
  initialType,
  tenancyId,
  onClose,
  onAdded,
}: {
  propertyId: string;
  tenancies: Tenancy[];
  initialType: DocType;
  tenancyId?: string;
  onClose: () => void;
  onAdded: () => void;
}) {
  const [type, setType] = useState<DocType>(initialType);
  const [title, setTitle] = useState('');
  const [issuedOn, setIssued] = useState('');
  const [expiresOn, setExpires] = useState('');
  const [expiryTouched, setExpiryTouched] = useState(false);
  const [issue, setIssue] = useState<IssueRule[]>(defaultIssue(initialType, tenancies, tenancyId));
  const [issueTouched, setIssueTouched] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const isContract = !!tenancyId && type === 'tenancy-agreement';
  useEffect(() => {
    if (!expiryTouched) setExpires(suggestExpiry(type, issuedOn) || '');
  }, [type, issuedOn, expiryTouched]);
  const save = async () => {
    if (!file) return setErr('Choose a file first.');
    if (file.size > MAX_DOC_BYTES) return setErr('That file is over 50 MB.');
    setBusy(true);
    setErr(undefined);
    try {
      await addDocument(propertyId, file, file.name, { type, title, issuedOn, expiresOn, issue, tenancyId: isContract ? tenancyId : undefined });
      onAdded();
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not add');
      setBusy(false);
    }
  };
  const forTenancy = tenancyId ? tenancies.find((t) => t.id === tenancyId) : undefined;
  return (
    <Sheet open onClose={onClose} title={isContract ? 'Add tenancy agreement' : 'Add document'}>
      {forTenancy && isContract && <p className="text-sm text-slate-600 dark:text-slate-400 mb-3">For {tenancyLabel(forTenancy)}</p>}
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
      {!isContract && (
        <Field label="What is it?">
          <select
            className={inputCls}
            value={type}
            data-testid="doc-type"
            onChange={(e) => {
              const t = e.target.value as DocType;
              setType(t);
              if (!issueTouched) setIssue(defaultIssue(t, tenancies));
            }}
          >
            {DOC_TYPES.map((t) => (
              <option key={t.type} value={t.type}>
                {t.label}
              </option>
            ))}
          </select>
        </Field>
      )}
      <Field label="Title (optional)" hint={`Leave blank to use "${docTypeInfo(type).label}"`}>
        <input className={inputCls} value={title} onChange={(e) => setTitle(e.target.value)} data-testid="doc-title" />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label={isContract ? 'Signed on' : 'Issued on'}>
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
      <p className="font-semibold mb-2">Issue to</p>
      <IssuePicker
        tenancies={tenancies}
        value={issue}
        lockTenancy={isContract ? tenancyId : undefined}
        onChange={(v) => {
          setIssueTouched(true);
          setIssue(v);
        }}
      />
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
  tenancies,
  people,
  receipts,
  meId,
  onClose,
  onEmail,
}: {
  d: PropertyDocument;
  landlord: boolean;
  tenancies: Tenancy[];
  people: PersonStatus[];
  receipts: DocReceipt[];
  meId?: string;
  onClose: () => void;
  onEmail: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [f, setF] = useState({ type: d.type, title: d.title, issuedOn: d.issuedOn || '', expiresOn: d.expiresOn || '' });
  const [issue, setIssue] = useState<IssueRule[]>(d.issue || []);
  const key = (v: IssueRule[]) => JSON.stringify([...v].map((r) => `${r.tenancyId}:${r.email || '*'}`).sort());
  const issueChanged = key(issue) !== key(d.issue || []);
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
          <strong>{d.title}</strong> will be removed from the app{d.issue?.length ? ', and the copies issued to tenants are taken back' : ''}. In OneDrive it goes to your recycle bin.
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
        {!landlord && d.issuedAt && <span className="text-sm">Given to you {formatDate(d.issuedAt)}</span>}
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
          <p className="font-semibold mb-2">Issued to</p>
          <IssuePicker tenancies={tenancies} value={issue} lockTenancy={d.tenancyId} onChange={setIssue} />
          {issueChanged && (
            <Button
              kind="primary"
              className="w-full mb-3"
              disabled={busy}
              data-testid="save-issue"
              onClick={() =>
                run(async () => {
                  await updateDocument(d.id, { issue });
                  toast(issue.length ? 'Saved. Copies are updated at the next sync.' : 'No longer issued to anyone');
                })
              }
            >
              Save who gets it
            </Button>
          )}
          {people.length > 0 && (
            <ul className="text-sm mb-3 space-y-1" data-testid="receipt-list">
              {people.map((x) => (
                <li key={x.tenancyId + x.email}>
                  <strong>{x.name}</strong>:{' '}
                  {x.receivedAt
                    ? `confirmed ${formatDateTime(x.receivedAt)}`
                    : !x.delivered
                      ? 'waiting to sync'
                      : x.invited
                        ? 'in their folder, not confirmed yet'
                        : 'ready; they see it once you send them the inventory link'}
                </li>
              ))}
            </ul>
          )}
          {d.sha256 && <p className="text-xs text-slate-500 mb-3 break-all">File fingerprint (SHA-256): {d.sha256}</p>}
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
          {!!d.issue?.length && (
            <Button className="w-full mb-3" disabled={busy} onClick={() => run(onEmail)} data-testid="email-document">
              ✉️ Email to the tenants it's issued to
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
      <p className="mb-3 text-sm text-slate-600 dark:text-slate-400">Sent from your own email, with a copy to you. Each tenant only gets the documents issued to them. Large files are listed instead of attached.</p>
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
