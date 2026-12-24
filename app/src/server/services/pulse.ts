// A counter that moves whenever something a task list shows may have changed: an owner's text arrived, or somebody
// did something on a screen. Open screens ask for it (one small answer, no database read) and re-read their lists
// only when it moved, instead of re-reading everything every few seconds. It starts at the start time, so a restart
// moves it too. One server process holds it (the service runs as one replica).
let n = Date.now();

export function bumpPulse(): void {
  n += 1;
}

export function currentPulse(): number {
  return n;
}
