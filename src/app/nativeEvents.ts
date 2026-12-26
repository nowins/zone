import { listen as subscribe, type EventCallback, type Options, type UnlistenFn } from "@tauri-apps/api/event";

// JS listeners live in the Tauri process and are indexed by the window
// label. Destroying a document does not run React effect cleanups.
type Binding = { start: () => Promise<UnlistenFn>; active: Promise<UnlistenFn> | null };
const bindings = new Set<Binding>();
let suspended = false;

async function stop(binding: Binding) {
  const current = binding.active;
  binding.active = null;
  if (current) await (await current)();
}

export async function bindNative(start: Binding["start"]): Promise<UnlistenFn> {
  const binding: Binding = { start, active: suspended ? null : start() };
  bindings.add(binding);
  try {
    await binding.active;
  } catch (error) {
    bindings.delete(binding);
    throw error;
  }
  return () => {
    bindings.delete(binding);
    void stop(binding).catch(() => {});
  };
}

export function listen<T>(event: string, callback: EventCallback<T>, options?: Options) {
  return bindNative(() => subscribe<T>(event, callback, options));
}

export async function suspendNativeEvents() {
  if (suspended) throw new Error("Already suspending the view");
  suspended = true;
  const restart = async () => {
    suspended = false;
    const starts = [];
    for (const binding of bindings) {
      if (!binding.active) {
        binding.active = binding.start();
        starts.push(binding.active);
      }
    }
    await Promise.all(starts);
  };
  const results = await Promise.allSettled(Array.from(bindings, stop));
  if (results.some(result => result.status === "rejected")) {
    await restart();
    throw new Error("View listeners still active");
  }
  return restart;
}
