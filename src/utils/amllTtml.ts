import type { LyricsCandidateScore, LyricsQuery } from "../types";
import { createLyricsIndexScorer } from "./lyricsProviders.js";

export type AmllTtmlIndexEntry = {
  rawLyricFile: string;
  title: string;
  artist: string;
  album?: string;
  neteaseId?: string;
};

// A duplicate has exactly the same scoring inputs. Only passing rows
// need an identity or a filename comparison. Preserve the newest file.
export function matchAmllIndex(index: readonly AmllTtmlIndexEntry[], query: LyricsQuery, threshold: number) {
  const scoreRow = createLyricsIndexScorer(query, threshold);
  const matches = new Map<string, { entry: AmllTtmlIndexEntry; score: LyricsCandidateScore }>();
  for (const entry of index) {
    const score = scoreRow(entry);
    if (!score) continue;
    const identity = [entry.title, entry.artist, entry.album ?? "", entry.neteaseId ?? ""].join("\u0000");
    const current = matches.get(identity);
    if (!current || entry.rawLyricFile.localeCompare(current.entry.rawLyricFile) > 0) {
      matches.set(identity, { entry, score });
    }
  }
  return [...matches.values()].sort((a, b) => b.score.total - a.score.total
    || b.entry.rawLyricFile.localeCompare(a.entry.rawLyricFile)).slice(0, 4);
}

// A host may return the original JSONL or project just these search fields.
type IndexRow = {
  rawLyricFile: string;
  title: string | null;
  artists: string[];
  album: string | null;
  neteaseId: string | null;
};

export type AmllIndexResponse = string | IndexRow[];

function* readJsonLines(content: string): Generator<IndexRow> {
  for (const line of content.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let raw: { rawLyricFile?: unknown; metadata?: unknown } | null;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof raw?.rawLyricFile !== "string") continue;
    const metadata = parseMetadata(raw.metadata);
    yield {
      rawLyricFile: raw.rawLyricFile,
      title: metadata.get("musicName")?.[0] ?? null,
      artists: metadata.get("artists") ?? [],
      album: metadata.get("album")?.[0] ?? null,
      neteaseId: metadata.get("ncmMusicId")?.[0] ?? null,
    };
  }
}

export function parseAmllTtmlIndex(content: AmllIndexResponse): AmllTtmlIndexEntry[] {
  const rows = typeof content === "string" ? readJsonLines(content) : content;
  const entries: AmllTtmlIndexEntry[] = [];
  for (const row of rows) {
    if (typeof row?.rawLyricFile !== "string" || !/^[a-zA-Z0-9._-]+\.ttml$/.test(row.rawLyricFile)) continue;
    const title = row.title?.trim();
    if (!title) continue;
    const artist = row.artists.map(value => value.trim()).filter(Boolean).join(" / ");
    if (!artist) continue;
    entries.push({
      rawLyricFile: row.rawLyricFile,
      title,
      artist,
      album: row.album?.trim() || undefined,
      neteaseId: row.neteaseId?.trim() || undefined,
    });
  }
  return entries;
}

function parseMetadata(value: unknown) {
  const metadata = new Map<string, string[]>();
  if (!Array.isArray(value)) return metadata;
  for (const item of value) {
    if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== "string" || !Array.isArray(item[1])) {
      continue;
    }
    const values = item[1].filter((entry): entry is string => typeof entry === "string");
    metadata.set(item[0], values);
  }
  return metadata;
}
