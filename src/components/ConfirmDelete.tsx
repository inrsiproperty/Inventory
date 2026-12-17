import { useState, type ReactNode } from 'react';
import { Button, Sheet, inputCls } from './ui';

/** A deliberate "are you sure" for deleting things. Optionally asks people to type DELETE. */
export function ConfirmDeleteSheet({
  title,
  children,
  confirmLabel,
  typeToConfirm,
  onConfirm,
  onClose,
}: {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  typeToConfirm?: boolean;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const ok = !typeToConfirm || typed.trim().toUpperCase() === 'DELETE';
  return (
    <Sheet open onClose={onClose} title={title}>
      <div className="space-y-2 mb-4 text-slate-800 dark:text-slate-200">{children}</div>
      {typeToConfirm && (
        <label className="block mb-4">
          <span className="block font-semibold mb-1">Type DELETE to confirm</span>
          <input className={inputCls} value={typed} onChange={(e) => setTyped(e.target.value)} autoCapitalize="characters" data-testid="confirm-delete-text" />
        </label>
      )}
      {err && (
        <p className="text-red-700 dark:text-red-300 mb-3" data-testid="delete-error">
          {err}
        </p>
      )}
      <div className="flex gap-2">
        <Button className="flex-1" onClick={onClose}>
          Cancel
        </Button>
        <Button
          kind="danger"
          className="flex-1 !bg-red-700 !text-white"
          disabled={!ok || busy}
          data-testid="confirm-delete"
          onClick={async () => {
            setBusy(true);
            setErr(undefined);
            try {
              await onConfirm();
            } catch (e) {
              setErr(e instanceof Error ? e.message : 'Could not delete');
              setBusy(false);
            }
          }}
        >
          {busy ? 'Deleting…' : confirmLabel}
        </Button>
      </div>
    </Sheet>
  );
}
