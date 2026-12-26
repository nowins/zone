import type { LyricsCandidate, LyricsQuery } from "../types";
import type { AmllTtmlIndexEntry } from "../utils/amllTtml.js";
import { isLyricsRemoteCacheFresh } from "../utils/lyricsCache.js";

// Only the short list from a successful index lookup crosses a view
// boundary. Never retain the full index, lyrics, scores or provider errors.
type Lookup = { query: string; entries: AmllTtmlIndexEntry[]; updatedAt: number };
let last: Lookup | undefined;

export function rememberAmllLookup(query: LyricsQuery, index: AmllTtmlIndexEntry[], matches: LyricsCandidate[]) {
  const files = new Set(matches.map(candidate => candidate.id.slice("amll-ttml-db:".length)));
  const entries = files.size ? index.filter(row => files.has(row.rawLyricFile)) : [];
  const result = { query: JSON.stringify(query), entries, updatedAt: Date.now() };
  last = entries.length <= 4 && JSON.stringify(result).length <= 8192 ? result : undefined;
}

export function snapshotAmllLookup() {
  return isLyricsRemoteCacheFresh(last) ? last : undefined;
}

export function resumeAmllLookup(value: Lookup | undefined) {
  last = value && isLyricsRemoteCacheFresh(value) && Array.isArray(value.entries)
    && value.entries.length <= 4 && value.entries.every(row =>
      typeof row?.rawLyricFile === "string" && /^[a-zA-Z0-9._-]+\.ttml$/.test(row.rawLyricFile)
      && typeof row.title === "string" && typeof row.artist === "string"
      && (row.album === undefined || typeof row.album === "string")
      && (row.neteaseId === undefined || typeof row.neteaseId === "string"))
    ? value : undefined;
}

export function resumedAmllIndex(query: LyricsQuery) {
  const lookup = snapshotAmllLookup();
  return lookup?.query === JSON.stringify(query) ? lookup.entries : undefined;
}
