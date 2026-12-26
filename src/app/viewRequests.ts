import { invoke as send } from "@tauri-apps/api/core";

// A cancelled UI consumer does not cancel the underlying host reply. Count
// the original promises, including those dropped by an AbortSignal race.
let inFlight = 0;
let suspended: Promise<void> | null = null;

function settled() {
  inFlight--;
}

export function invoke<T>(...args: Parameters<typeof send>): Promise<T> {
  if (suspended) return suspended.then(() => invoke<T>(...args));
  const reply = send<T>(...args);
  inFlight++;
  void reply.then(settled, settled);
  return reply;
}

export function hasViewRequests() {
  return inFlight !== 0;
}

// Seal the gap between the final eligibility check and native destruction.
// Transport and lifecycle commands use their own ordered connection.
export function suspendViewRequests() {
  if (suspended || hasViewRequests()) return null;
  let resume!: () => void;
  const wait = new Promise<void>(resolve => { resume = resolve; });
  suspended = wait;
  return () => {
    if (suspended !== wait) return;
    suspended = null;
    resume();
  };
}
