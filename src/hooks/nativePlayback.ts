import { Channel, invoke } from "@tauri-apps/api/core";

type Status = {
  id: string;
  key: string;
  revision: number;
  duration: number;
  position: number;
  playing: boolean;
  event: "position" | "ended" | "device" | "error";
};

type Callbacks = {
  loaded(duration: number): number;
  time(position: number, duration: number): void;
  ended(): void;
  failed(): void;
};

type Action = { kind: "play" | "pause" | "close" }
  | { kind: "seek" | "volume"; value: number }
  | { kind: "analyze"; value: boolean };

export function nativeMusicAvailable() {
  return "__TAURI_INTERNALS__" in window && /^Win/.test(window.navigator.platform);
}

export function readSpectrum(raw: ArrayBuffer) {
  if (raw.byteLength !== 4116) return null;
  const [rate, position, monoRms, leftRms, rightRms] = new Float32Array(raw, 0, 5);
  return {
    rate, position, monoRms, leftRms, rightRms,
    mono: new Uint8Array(raw, 20, 2048),
    left: new Uint8Array(raw, 2068, 1024),
    right: new Uint8Array(raw, 3092, 1024),
  };
}

type SharedEvent = Event & { additionalData?: { zoneSpectrum?: string }; getBuffer(): ArrayBuffer };
type SpectrumHost = EventTarget & { releaseBuffer(buffer: ArrayBuffer): void };

// Two read-only slots. Copy before decoding so queued frames survive a handoff.
// A missing mapping (older WebView or another host) keeps the binary IPC path.
export function openSpectrumDisplay() {
  const host = (window as Window & { chrome?: { webview?: SpectrumHost } }).chrome?.webview;
  if (!host?.releaseBuffer) return null;
  const token = window.crypto.randomUUID();
  let buffer: ArrayBuffer | undefined;
  const receive = (event: Event) => {
    const shared = event as SharedEvent;
    if (shared.additionalData?.zoneSpectrum !== token) return;
    const incoming = shared.getBuffer();
    if (buffer || incoming.byteLength !== 8244) host.releaseBuffer(incoming);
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
        const offset = 4 + (sequence & 1) * 4120;
        if (!sequence || words[offset / 4] !== (revision >>> 0)) return null;
        const copy = buffer.slice(offset + 4, offset + 4120);
        if (words[0] === sequence) return readSpectrum(copy);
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

// A binding lives for exactly one source, even if the next song has the same id.
// All transport commands are ordered. Spectrum reads can never hold up a pause.
export class NativePlayback {
  readonly key = window.crypto.randomUUID();
  duration = 0;
  paused = true;
  private position = 0;
  private received = 0;
  private revision = -1;
  private seeking = 0;
  private closed = false;
  private failed = false;
  private loaded = false;
  private previousKey?: string;
  private display: ReturnType<typeof openSpectrumDisplay> = null;
  private tail: Promise<void>;

  constructor(
    private readonly id: string,
    private volume: number,
    previous: NativeRelease | null,
    private readonly callbacks: Callbacks,
  ) {
    if (previous) previous.successor = this;
    this.tail = (previous?.done ?? Promise.resolve()).then(async () => {
      if (this.closed) return;
      const events = new Channel<Status>();
      events.onmessage = event => this.receive(event);
      const state = await invoke<Status>("music_transport_load", {
        key: this.key, previousKey: this.previousKey, trackId: id, volume, events,
      });
      this.loaded = true;
      if (this.closed) return;
      this.apply(state);
      const start = callbacks.loaded(state.duration);
      if (start && !this.seeking) await this.command({ kind: "seek", value: start });
    }).catch(() => this.fail());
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
    if (this.closed || this.failed || event.key !== this.key || event.id !== this.id) return;
    if (event.revision < this.revision) return;
    if (event.event === "error") { this.fail(); return; }
    if (this.paused || this.seeking || !this.apply(event)) return;
    this.callbacks.time(event.position, event.duration);
    if (event.event === "ended") {
      this.paused = true;
      this.callbacks.ended();
    }
  }

  private async command(action: Action) {
    const display = action.kind === "analyze" && action.value ? this.display?.token : undefined;
    const state = await invoke<Status | null>("music_transport", { key: this.key, action, display });
    if (state) this.apply(state);
    return state;
  }

  private enqueue(action: Action, skip?: () => boolean) {
    const next = this.tail.then(async () => {
      if (this.closed || this.failed || skip?.()) return;
      return this.command(action);
    });
    this.tail = next.then(() => {}, () => { if (action.kind !== "analyze") this.fail(); });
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

  get currentTime() { return this.position; }
  set currentTime(value: number) {
    this.position = value;
    const seek = ++this.seeking;
    void this.enqueue({ kind: "seek", value }, () => seek !== this.seeking).then(state => {
      if (!state || this.closed || seek !== this.seeking) return;
      this.seeking = 0;
      this.apply(state);
      this.callbacks.time(state.position, state.duration);
      if (!this.paused && !state.playing && state.position >= state.duration) {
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

  analyze(value: boolean) {
    if (this.closed) return;
    this.display?.close();
    this.display = value ? openSpectrumDisplay() : null;
    void this.enqueue({ kind: "analyze", value });
  }

  async spectrum() {
    if (this.closed || this.failed || this.paused || this.seeking) return null;
    const frame = this.display?.read(this.revision);
    if (frame !== undefined) return frame;
    const raw = await invoke<ArrayBuffer>("music_transport_spectrum", { key: this.key });
    return this.closed || this.seeking ? null : readSpectrum(raw);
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
          if (next && !next.closed) next.previousKey = this.key;
          else await this.command({ kind: "close" });
        } else if (this.previousKey) {
          // Cancellation or a failed IPC may have interrupted the transfer.
          // Check actual ownership before allowing the element to play.
          const state = await invoke<Status | null>("music_transport_status");
          if (!state) return;
          if (state.key !== this.previousKey && state.key !== this.key) throw new Error("Stale release");
          await invoke("music_transport", { key: state.key, action: { kind: "close" } });
        }
      }),
    };
    return release;
  }
}
