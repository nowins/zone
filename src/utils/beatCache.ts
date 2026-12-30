import type { BeatGrid } from "./beatAnalysis.js";

type Entry = { version: number[]; grid: BeatGrid | null };
export type BeatSnapshot = Entry & { trackId: string };

// Persist only a hint between views. The decoder must still confirm the file
// revision before the result (including a completed negative lookup) is used.
export class BeatGridCache {
  private readonly entries = new Map<string, Entry>();

  get(trackId: string) {
    return this.entries.get(trackId);
  }

  remember(trackId: string, value: Entry) {
    this.entries.delete(trackId);
    if (!value.version.some(Boolean)) return;
    if (this.entries.size >= 32) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(trackId, value);
  }

  snapshot(trackId: string): BeatSnapshot | undefined {
    const entry = this.get(trackId);
    if (entry) return { trackId, version: entry.version, grid: entry.grid };
  }

  restore(trackId: string, snapshot?: BeatSnapshot) {
    if (!snapshot || snapshot.trackId !== trackId) return;
    const { version, grid } = snapshot;
    if (!Array.isArray(version) || version.length !== 16 ||
        !version.every(value => Number.isInteger(value) && value >= 0 && value <= 255)) return;
    if (grid !== null && (!grid || grid.source !== "offline" || !Number.isFinite(grid.interval) || grid.interval <= 0 ||
        !Number.isFinite(grid.bpm) || grid.bpm <= 0 || !Number.isFinite(grid.firstBeatTime) ||
        !Number.isFinite(grid.confidence) || grid.confidence < 0 || grid.confidence > 1)) return;
    this.remember(trackId, { version, grid });
  }
}
