import type { ImportJobResult, ImportStatus } from "../../shared/types";

// The one import that may run at a time, kept in memory (one server replica). Every screen can ask how far
// it is, an admin can cancel it, and a second import started meanwhile is refused at once.
export interface ImportJob {
  id: number;
  name: string;
  by: string;
  startedAt: string;
  phase: string;
  done: number;
  total: number;
  cancelRequested: boolean;
}

export class ImportBusy extends Error {
  status = 409;
  constructor(job: ImportJob) {
    super(`Import ongoing ("${job.name}", started by ${job.by}). Please wait until it finishes.`);
  }
}

let current: ImportJob | null = null;
let last: ImportJobResult | null = null;
let seq = 0;

export function startImportJob(name: string, by: string): ImportJob {
  if (current) throw new ImportBusy(current);
  current = { id: ++seq, name, by, startedAt: new Date().toISOString(), phase: "Starting", done: 0, total: 0, cancelRequested: false };
  return current;
}

export function updateImportJob(job: ImportJob, phase: string, done: number, total: number) {
  if (current?.id !== job.id) return;
  job.phase = phase;
  job.done = done;
  job.total = total;
}

export function finishImportJob(job: ImportJob, outcome: ImportJobResult["outcome"], detail: string) {
  if (current?.id === job.id) current = null;
  last = { id: job.id, name: job.name, by: job.by, startedAt: job.startedAt, finishedAt: new Date().toISOString(), outcome, detail };
}

// Checked between statements by the running import; the transaction then rolls back and nothing is saved.
export function requestImportCancel(): boolean {
  if (!current) return false;
  current.cancelRequested = true;
  return true;
}

export function importStatus(): ImportStatus {
  return {
    running: current != null,
    job: current ? { ...current, percent: current.total > 0 ? Math.min(100, Math.round((current.done / current.total) * 100)) : null } : null,
    last,
  };
}

export function resetImportJobs() {
  current = null;
  last = null;
}
