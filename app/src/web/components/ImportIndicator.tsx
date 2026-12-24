import { useEffect, useState } from "react";
import { api } from "../api";
import { usePulse } from "../pulse";
import { useMe, useRun } from "../ui";
import { can } from "../../shared/permissions";
import type { ImportStatus } from "../../shared/types";

// The screen that starts an import says so, so its progress shows at once instead of at the next pulse.
const starts = new Set<() => void>();
export function importStarted() {
  starts.forEach((s) => s());
}

// How long after a start the progress is asked for even though the server does not report a running import yet.
const EAGER_MS = 10000;

// The import's progress, asked for only while an import runs. The shared pulse says when one starts or ends
// (anywhere: another tab, another admin); between imports nothing is asked.
export function useImportStatus(): ImportStatus | null {
  const { importRunning } = usePulse();
  const [status, setStatus] = useState<ImportStatus | null>(null);
  const [started, setStarted] = useState(0);

  useEffect(() => {
    const s = () => setStarted(Date.now());
    starts.add(s);
    return () => {
      starts.delete(s);
    };
  }, []);

  useEffect(() => {
    let timer: number | undefined;
    let stopped = false;
    const eager = () => Date.now() - started < EAGER_MS;
    const tick = async () => {
      let again: number | null = null;
      try {
        const s = await api.importStatus();
        if (stopped) return;
        setStatus(s);
        if (s.running || eager()) again = 1500;
      } catch {
        if (importRunning || eager()) again = 5000;
      }
      if (!stopped && again != null) timer = window.setTimeout(tick, again);
    };
    tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [importRunning, started]);
  return status;
}

export function ProgressBar({ percent }: { percent: number | null }) {
  return (
    <div className={"progress" + (percent == null ? " busy" : "")}>
      <i style={{ width: `${percent ?? 40}%` }} />
    </div>
  );
}

export function CancelImportButton({ cancelRequested }: { cancelRequested: boolean }) {
  const me = useMe();
  const run = useRun();
  if (!can(me, "import")) return null;
  if (cancelRequested) return <span className="muted">Cancelling…</span>;
  return (
    <button className="btn small" onClick={() => run(() => api.importCancel())}>
      Cancel import
    </button>
  );
}

// Top right of every screen while an import runs: what, how far, and a way to stop it.
export function ImportIndicator() {
  const status = useImportStatus();
  const job = status?.running ? status.job : null;
  if (!job) return null;
  return (
    <div className="import-indicator" role="status">
      <div className="row between">
        <strong>Import ongoing</strong>
        <span className="muted">{job.percent == null ? job.phase : `${job.percent}%`}</span>
      </div>
      <ProgressBar percent={job.percent} />
      <div className="row between">
        <span className="muted">
          {job.name} · {job.by}
        </span>
        <CancelImportButton cancelRequested={job.cancelRequested} />
      </div>
    </div>
  );
}
