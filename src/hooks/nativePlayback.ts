import { Channel, invoke } from "@tauri-apps/api/core";

import type { QueueEntry, RepeatMode } from "../types";

export type NativeProgram = {
  queueEntries: QueueEntry[];
  availableTrackIds: string[];
  activeQueueEntryId: string | null;
  shuffleEnabled: boolean;
  shuffled: string[] | null;
  repeat: RepeatMode;
  adaptivePrevious: boolean;
  history: string[];
  radio: string | null;
};

type Continuation = {
  sessionId: string;
  startPosition: number;
  maxProgress: number;
  durationHint: number;
  listenedMs: number;
  source: string;
};

export type Status = {
  id: string;
  activeQueueEntryId?: string | null;
  key: string;
  revision: number;
  sequence?: number;
  duration: number;
  position: number;
  volume?: number;
  playing: boolean;
  managed?: boolean;
  event: "position" | "ended" | "device" | "error" | "track" | "fallback" | "stopped" | "transport";
  change?: {
    history: string[];
    shuffled?: string[];
    shuffleEnabled?: boolean;
    continuing?: Continuation;
    refill?: { session: string; departed: string | null; skip: boolean };
  };
};

type Attachment = {
  lease: string;
  state: Status;
  queueEntries: QueueEntry[];
  shuffleEnabled: boolean;
  repeat: RepeatMode;
  adaptivePrevious: boolean;
};

export type NativeConnection = Attachment & {
  events: Channel<Status>;
  pending: Status[];
};

// The host swaps the listener and captures the clock under the same lock.
// Events may overtake the IPC response, including an end at the track boundary.
export async function reconnectNative() {
  if (!nativeMusicAvailable() || !("__ZONE_RESUME__" in window)) return null;
  const events = new Channel<Status>();
  const pending: Status[] = [];
  events.onmessage = event => {
    if (event.event === "position" && pending[pending.length - 1]?.event === "position") pending.pop();
    pending.push(event);
  };
  const result = await invoke<{ source: Attachment; scene: string } | null>("music_transport_reconnect", { events });
  if (!result) return null;
  return { scene: result.scene, source: { ...result.source, events, pending } };
}

type Callbacks = {
  loaded(duration: number): number;
  time(position: number, duration: number): void;
  ended(): void;
  track(state: Status): void;
  stopped(position: number, duration: number): void;
  failed(): void;
};

type Action = { kind: "play" | "pause" | "close" | "next" | "previous" | "restart" }
  | { kind: "configure"; value: NativeProgram }
  | { kind: "seek" | "volume"; value: number }
  | { kind: "analyze"; value: boolean };

export function nativeMusicAvailable() {
  return "__TAURI_INTERNALS__" in window && /^Win/.test(window.navigator.platform);
}

const FULL_BYTES = 4116;
const STEREO_BYTES = 2064;

export function readSpectrum(raw: ArrayBuffer, stereoOnly = false) {
  if (raw.byteLength !== (stereoOnly ? STEREO_BYTES : FULL_BYTES)) return null;
  const header = new Float32Array(raw, 0, stereoOnly ? 4 : 5);
  const left = raw.byteLength - 2048;
  return {
    rate: header[0], position: header[1], monoRms: stereoOnly ? 0 : header[2],
    leftRms: header[header.length - 2], rightRms: header[header.length - 1],
    mono: stereoOnly ? null : new Uint8Array(raw, 20, 2048),
    left: new Uint8Array(raw, left, 1024),
    right: new Uint8Array(raw, left + 1024, 1024),
  };
}

type SharedEvent = Event & { additionalData?: { zoneSpectrum?: string }; getBuffer(): ArrayBuffer };
type SpectrumHost = EventTarget & { releaseBuffer(buffer: ArrayBuffer): void };

// Two read-only slots. Copy before decoding so queued frames survive a handoff.
// A missing mapping (older WebView or another host) keeps the binary IPC path.
export function openSpectrumDisplay(stereoOnly = false) {
  const stride = 4 + (stereoOnly ? STEREO_BYTES : FULL_BYTES);
  const host = (window as Window & { chrome?: { webview?: SpectrumHost } }).chrome?.webview;
  if (!host?.releaseBuffer) return null;
  const token = window.crypto.randomUUID();
  let buffer: ArrayBuffer | undefined;
  const receive = (event: Event) => {
    const shared = event as SharedEvent;
    if (shared.additionalData?.zoneSpectrum !== token) return;
    const incoming = shared.getBuffer();
    if (buffer || incoming.byteLength !== 4 + 2 * stride) host.releaseBuffer(incoming);
    else buffer = incoming;
  };
  host.addEventListener("sharedbufferreceived", receive);
  return {
    token,
    read(revision: number) {
      if (!buffer) return undefined;
      const words = new Uint32Array(buffer);
      for (let i = 0; i < 2; i++) {
        const sequence = words[0];
        const offset = 4 + (sequence & 1) * stride;
        if (!sequence || words[offset / 4] !== (revision >>> 0)) return null;
        const copy = buffer.slice(offset + 4, offset + stride);
        if (words[0] === sequence) return readSpectrum(copy, stereoOnly);
      }
      return null;
    },
    close() {
      host.removeEventListener("sharedbufferreceived", receive);
      if (buffer) host.releaseBuffer(buffer);
      buffer = undefined;
    },
  };
}

// Cleanup and the next source's effect run in the same commit. Only an
// immediate native successor may carry the old key into its load command.
export type NativeRelease = { done: Promise<void>; successor?: NativePlayback };

// One view lease may span many songs. Only an explicit transition from
// the controller can change the active source key within that lease.
// All transport commands are ordered. Spectrum reads can never hold up a pause.
export class NativePlayback {
  readonly lease: string = window.crypto.randomUUID();
  key: string = this.lease;
  managed = false;
  readonly expectsManaged: boolean;
  fallback = false;
  duration = 0;
  paused = true;
  private position = 0;
  private received = 0;
  private revision = -1;
  private sequence = 0;
  private seeking = 0;
  private closed = false;
  private failed = false;
  private loaded = false;
  private previousKey?: string;
  private previousLease?: string;
  private stereoOnly = false;
  private display: ReturnType<typeof openSpectrumDisplay> = null;
  private tail: Promise<void>;

  constructor(
    public id: string,
    public entryId: string | null,
    private volume: number,
    previous: NativeRelease | null,
    private callbacks: Callbacks,
    program?: NativeProgram,
    connection?: NativeConnection,
    beforeLoad?: () => Promise<void>,
  ) {
    this.expectsManaged = Boolean(program || connection);
    if (connection) {
      const { state, pending, events } = connection;
      this.entryId = state.activeQueueEntryId ?? null;
      this.lease = connection.lease;
      this.key = state.key;
      this.sequence = state.sequence ?? 0;
      this.loaded = this.managed = true;
      this.paused = !state.playing;
      this.apply(state);
      this.tail = Promise.resolve().then(() => {
        if (this.closed) return;
        events.onmessage = event => this.receive(event);
        if (state.event === "fallback") this.receive({ ...state, sequence: undefined });
        for (const event of pending.splice(0)) this.receive(event);
      });
      return;
    }
    if (previous) previous.successor = this;
    this.tail = (previous?.done ?? Promise.resolve()).then(async () => {
      if (this.closed) return;
      // A dispatched compatibility save must finish before native takes the
      // occurrence cursor. Managed writes themselves are controller-owned.
      if (beforeLoad) await beforeLoad();
      if (this.closed) return;
      const events = new Channel<Status>();
      const pending: Status[] = [];
      events.onmessage = event => pending.push(event);
      const state = await invoke<Status>("music_transport_load", {
        key: this.key, previousKey: this.previousKey, previousLease: this.previousLease,
        trackId: id, volume, events, program,
      });
      this.managed = Boolean(state.managed);
      if (state.activeQueueEntryId !== undefined) this.entryId = state.activeQueueEntryId;
      this.loaded = true;
      if (this.closed) return;
      this.apply(state);
      const start = callbacks.loaded(state.duration);
      if (start && !this.seeking) await this.command({ kind: "seek", value: start });
      events.onmessage = event => this.receive(event);
      for (const event of pending) this.receive(event);
    }).catch(() => this.fail());
  }

  rebind(callbacks: Callbacks) {
    this.callbacks = callbacks;
  }

  configure(program: NativeProgram) {
    void this.enqueue({ kind: "configure", value: program }, () => !this.managed).catch(() => {});
  }

  advance(kind: "previous" | "next" | "restart") {
    void this.enqueue({ kind }).catch(() => {});
  }

  private fail() {
    if (this.closed || this.failed) return;
    this.failed = true;
    this.callbacks.failed();
  }

  private apply(status: Status) {
    if (this.closed || status.key !== this.key || status.id !== this.id || status.revision < this.revision) return false;
    this.revision = status.revision;
    this.duration = status.duration;
    if (!this.seeking) {
      this.position = status.position;
      this.received = performance.now();
    }
    return true;
  }

  private receive(event: Status) {
    if (this.closed || this.failed) return;
    if (event.sequence) {
      if (event.sequence <= this.sequence) return;
      this.sequence = event.sequence;
    }
    if (this.managed && event.event === "transport") {
      if (event.key !== this.key || event.id !== this.id || event.revision < this.revision) return;
      this.seeking = 0;
      if (event.activeQueueEntryId !== undefined) this.entryId = event.activeQueueEntryId;
      this.paused = !event.playing;
      this.apply(event);
      this.callbacks.track(event);
      return;
    }
    if (this.managed && (event.event === "track" || event.event === "fallback")) {
      if (event.key === this.key && event.revision < this.revision) return;
      const same = event.id === this.id && (event.activeQueueEntryId ?? null) === this.entryId;
      this.key = event.key;
      this.id = event.id;
      this.entryId = event.activeQueueEntryId ?? null;
      this.seeking = 0;
      this.revision = -1;
      this.paused = !event.playing;
      this.fallback = event.event === "fallback";
      this.apply(event);
      this.callbacks.track(event);
      if (same && this.fallback) this.fail();
      return;
    }
    if (event.key !== this.key || event.id !== this.id) return;
    if (event.revision < this.revision) return;
    if (event.event === "error") { this.fail(); return; }
    if (this.managed && (event.event === "stopped" || event.event === "ended")) {
      this.paused = true;
      this.seeking = 0;
      this.apply(event);
      if (event.change?.refill) this.callbacks.track(event);
      this.callbacks.stopped(event.position, event.duration);
      if (event.event === "ended") this.callbacks.ended();
      return;
    }
    if (this.paused || this.seeking || !this.apply(event)) return;
    this.callbacks.time(event.position, event.duration);
    if (event.event === "ended") {
      this.paused = true;
      this.callbacks.ended();
    }
  }

  private async command(action: Action) {
    const display = action.kind === "analyze" && action.value ? this.display?.token : undefined;
    const stereoOnly = action.kind === "analyze" && action.value ? this.stereoOnly : undefined;
    const state = await invoke<Status | null>("music_transport", { key: this.key, lease: this.lease, action, display, stereoOnly });
    if (state) this.apply(state);
    return state;
  }

  private enqueue(action: Action, skip?: () => boolean) {
    const key = this.key;
    const next = this.tail.then(async () => {
      if (this.closed || this.failed || skip?.()) return;
      if (this.key !== key && (action.kind === "seek" || action.kind === "configure")) return;
      return this.command(action);
    });
    this.tail = next.then(() => {}, () => {
      if (this.key === key && action.kind !== "analyze" && action.kind !== "configure") this.fail();
    });
    return next;
  }

  async play() {
    this.paused = false;
    const state = await this.enqueue({ kind: "play" }, () => this.paused);
    if (!state?.playing || this.closed || this.paused) throw new Error("Playback superseded");
    this.callbacks.time(state.position, state.duration);
  }

  pause() {
    this.paused = true;
    void this.enqueue({ kind: "pause" }).then(state => {
      if (state && this.paused && !this.closed && !this.seeking) this.callbacks.time(state.position, state.duration);
    }, () => {});
  }

  // A relocation may keep an already checked source object, not a pending or failed load.
  get hasBoundSource() { return this.loaded && !this.closed && !this.failed && !this.fallback; }
  get currentTime() { return this.position; }
  async releaseView(scene: string) {
    await this.tail;
    if (this.closed || this.failed || !this.managed || this.paused || this.seeking || this.fallback) return false;
    return invoke<boolean>("music_transport_detach", {
      key: this.key, lease: this.lease, revision: this.revision, scene,
    });
  }
  set currentTime(value: number) {
    this.position = value;
    const seek = ++this.seeking;
    void this.enqueue({ kind: "seek", value }, () => seek !== this.seeking).then(state => {
      if (!state || this.closed || seek !== this.seeking) return;
      this.seeking = 0;
      this.apply(state);
      this.callbacks.time(state.position, state.duration);
      if (!this.managed && !this.paused && !state.playing && state.position >= state.duration) {
        this.paused = true;
        this.callbacks.ended();
      }
    }, () => {});
  }

  // Only the lyric cursor needs sub-tick interpolation. Never advance past
  // one native report interval when the device clock stalls.
  lyricTime() {
    const dt = this.paused || this.seeking || !this.received ? 0 : Math.min(0.24, (performance.now() - this.received) / 1000);
    return Math.min(this.duration, this.position + dt);
  }

  setVolume(value: number) {
    if (this.volume === value) return;
    this.volume = value;
    void this.enqueue({ kind: "volume", value }, () => value !== this.volume);
  }

  analyze(value: boolean, stereoOnly = false) {
    if (this.closed) return;
    this.display?.close();
    this.stereoOnly = value && stereoOnly;
    this.display = value ? openSpectrumDisplay(this.stereoOnly) : null;
    void this.enqueue({ kind: "analyze", value });
  }

  async spectrum() {
    if (this.closed || this.failed || this.paused || this.seeking) return null;
    const frame = this.display?.read(this.revision);
    if (frame !== undefined) return frame;
    const stereoOnly = this.stereoOnly;
    const raw = await invoke<ArrayBuffer>("music_transport_spectrum", { key: this.key, stereoOnly });
    return this.closed || this.seeking || stereoOnly !== this.stereoOnly ? null : readSpectrum(raw, stereoOnly);
  }

  close(): NativeRelease {
    this.closed = true;
    this.display?.close();
    this.display = null;
    this.paused = true;
    const release: NativeRelease = {
      done: this.tail.then(async () => {
        if (this.loaded) {
          const next = release.successor;
          if (next && !next.closed) {
            next.previousKey = this.key;
            next.previousLease = this.lease;
          }
          else await this.command({ kind: "close" });
        } else if (this.previousKey) {
          // Cancellation or a failed IPC may have interrupted the transfer.
          // Check actual ownership before allowing the element to play.
          const state = await invoke<Status | null>("music_transport_status");
          if (!state) return;
          if (state.key !== this.previousKey && state.key !== this.key) throw new Error("Stale release");
          await invoke("music_transport", {
            key: state.key, lease: state.key === this.key ? this.lease : this.previousLease, action: { kind: "close" },
          });
        }
      }),
    };
    return release;
  }
}
