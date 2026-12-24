import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { Me } from "../shared/types";
import { resolvePermissions } from "../shared/permissions";
import { statusLabel } from "../shared/statuses";

// Small shared pieces: who is logged in, toasts, and a few form controls.

export const UserContext = createContext<Me>({ id: 0, name: "", firstName: null, email: null, role: "agent", shiftStart: 9, shiftEnd: 17, permissions: resolvePermissions("agent", null) });
export const useMe = () => useContext(UserContext);

type Toast = { text: string; error?: boolean };
const ToastCtx = createContext<(t: Toast) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<Toast | null>(null);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.error ? 6000 : 2500);
    return () => clearTimeout(t);
  }, [toast]);
  return (
    <ToastCtx.Provider value={setToast}>
      {children}
      {toast && <div className={"toast" + (toast.error ? " error" : "")}>{toast.text}</div>}
    </ToastCtx.Provider>
  );
}

// Runs an action and shows its error as a toast. Returns undefined when it failed.
export function useRun() {
  const toast = useToast();
  return async <T,>(fn: () => Promise<T>, done?: string): Promise<T | undefined> => {
    try {
      const r = await fn();
      if (done) toast({ text: done });
      return r;
    } catch (e: any) {
      toast({ text: e?.message ?? "Something went wrong", error: true });
      return undefined;
    }
  };
}

export function Switch({ label, checked, onChange, disabled }: { label?: ReactNode; checked: boolean; onChange: (b: boolean) => void; disabled?: boolean }) {
  return (
    <label className="switch">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

export function Num({ label, value, onChange, step = 1, min, max }: { label: string; value: number; onChange: (n: number) => void; step?: number; min?: number; max?: number }) {
  return (
    <label className="field">
      {label}
      <input type="number" value={value} step={step} min={min} max={max} onChange={(e) => onChange(Number(e.target.value))} />
    </label>
  );
}

export function Field({ label, value, onChange, type = "text", placeholder, autoFocus }: { label: string; value: string; onChange: (s: string) => void; type?: string; placeholder?: string; autoFocus?: boolean }) {
  return (
    <label className="field">
      {label}
      <input type={type} value={value} placeholder={placeholder} autoFocus={autoFocus} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

// Two clicks: the first turns the button into the confirmation, which expires after a few seconds.
export function ConfirmButton({ onConfirm, label, confirm = "Sure?", className = "btn small" }: { onConfirm: () => Promise<unknown> | void; label: string; confirm?: string; className?: string }) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);
  return (
    <button
      className={className + (armed ? " danger" : "")}
      disabled={busy}
      onClick={async () => {
        if (!armed) return setArmed(true);
        setBusy(true);
        try {
          await onConfirm();
        } finally {
          setBusy(false);
          setArmed(false);
        }
      }}
    >
      {armed ? confirm : label}
    </button>
  );
}

export function statusClass(status: string): string {
  if (status === "lead" || status === "sent_to_crm" || status === "interested") return "";
  if (status === "no_status" || status === "followup") return "warn";
  if (status === "opted_out" || status.startsWith("excluded_") || status === "failed_text") return "danger";
  return "muted";
}

export function StatusBadge({ status }: { status: string }) {
  return <span className={"badge " + statusClass(status)}>{statusLabel(status)}</span>;
}

export function when(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : d.toLocaleDateString([], { month: "short", day: "numeric" });
}

export function waited(iso: string | null | undefined): string {
  if (!iso) return "";
  const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (mins < 60) return `${mins} min`;
  if (mins < 48 * 60) return `${Math.round(mins / 60)} h`;
  return `${Math.round(mins / 1440)} d`;
}

export const pct = (v: number | null | undefined) => (v == null ? "—" : `${Math.round(v * 100)}%`);

export function rateClass(v: number | null): string {
  if (v == null) return "muted";
  return v >= 0.9 ? "" : v >= 0.8 ? "warn" : "danger";
}

export function Tabs<T extends string>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: { id: T; label: ReactNode }[] }) {
  return (
    <div className="tabs">
      {options.map((o) => (
        <button key={o.id} className={"tab" + (value === o.id ? " active" : "")} onClick={() => onChange(o.id)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

// Previous and Next under a list that comes in pages. Nothing shows while everything fits on the first page.
export function Pager({ page, size, count, more, onPage }: { page: number; size: number; count: number; more: boolean; onPage: (p: number) => void }) {
  if (page === 1 && !more) return null;
  const first = (page - 1) * size + 1;
  return (
    <div className="row between pager">
      <button className="btn small" disabled={page === 1} title={page === 1 ? "This is the first page" : undefined} onClick={() => onPage(page - 1)}>
        Previous
      </button>
      <span className="muted small">{count ? `${first} to ${first + count - 1}` : `Page ${page}`}</span>
      <button className="btn small" disabled={!more} title={more ? undefined : "This is the last page"} onClick={() => onPage(page + 1)}>
        Next
      </button>
    </div>
  );
}
