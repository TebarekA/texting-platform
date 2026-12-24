import { useEffect, useRef, useSyncExternalStore } from "react";
import { api } from "./api";

// One small question to the server every few seconds, shared by every open screen: has anything changed, and is an
// import running. A screen re-reads its own lists only when the answer moved, instead of re-reading them on a timer.
type Beat = { pulse: number; importRunning: boolean };

const EVERY_MS = 5000;

let beat: Beat = { pulse: 0, importRunning: false };
const listeners = new Set<() => void>();
let timer: number | undefined;
let asking = false;

async function tick() {
  // A tab nobody is looking at asks nothing; it asks again the moment it is shown.
  if (asking || document.hidden) return;
  asking = true;
  try {
    const b = await api.pulse();
    if (b.pulse !== beat.pulse || b.importRunning !== beat.importRunning) {
      beat = b;
      listeners.forEach((l) => l());
    }
  } catch {
    // keep the last answer; the next tick asks again
  } finally {
    asking = false;
  }
}

function subscribe(l: () => void) {
  listeners.add(l);
  if (listeners.size === 1) {
    tick();
    timer = window.setInterval(tick, EVERY_MS);
    document.addEventListener("visibilitychange", tick);
  }
  return () => {
    listeners.delete(l);
    if (listeners.size === 0) {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    }
  };
}

const snapshot = () => beat;

export function usePulse(): Beat {
  return useSyncExternalStore(subscribe, snapshot);
}

// Keeps a screen's data current: `load` runs when the screen opens, whenever the server says something changed,
// when the tab is shown again, and every `slowMs` for what changes with the clock alone (a follow-up falling due,
// a delivery report, the sending hours).
export function useLive(load: () => void, slowMs = 60000) {
  const { pulse } = usePulse();
  const seen = useRef(0);

  useEffect(() => {
    load();
    const t = setInterval(() => {
      if (!document.hidden) load();
    }, slowMs);
    const shown = () => {
      if (!document.hidden) load();
    };
    document.addEventListener("visibilitychange", shown);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [load, slowMs]);

  useEffect(() => {
    // The first answer after the page opens is a starting point, not a change.
    if (seen.current !== 0 && pulse !== 0 && pulse !== seen.current) load();
    if (pulse !== 0) seen.current = pulse;
  }, [pulse]);
}
