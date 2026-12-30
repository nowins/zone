export const MUSIC_BACKUP_STORAGE_KEYS = [
  "zone-local-lyrics-v1", "zone-lyrics-timing-v1", "zone-lyrics-display-v1",
  "zone-lyrics-providers-v1", "zone-metadata-providers-v1",
] as const;

type JsonObject = Record<string, unknown>;
const invalid = () => new Error("音乐或歌词设置无法完整备份，请保留当前资料并检查设置");

function object(value: unknown): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as JsonObject;
}

function strings(value: unknown): JsonObject {
  const items = value === undefined ? {} : object(value);
  if (Object.values(items).some(item => typeof item !== "string")) throw invalid();
  return items;
}

function lyricsUserData(value: unknown) {
  const store = object(value);
  const bindings = strings(store.bindings);
  const providerBindings = strings(store.providerBindings);
  const queryOverrides = store.queryOverrides === undefined ? {} : object(store.queryOverrides);
  for (const item of Object.values(queryOverrides)) {
    const entry = object(item);
    if (["title", "artist", "album"].some(key => typeof entry[key] !== "string")) throw invalid();
  }
  const remote = store.remoteCache === undefined ? {} : object(store.remoteCache);
  const remoteCache: JsonObject = {};
  for (const [trackId, sourceId] of Object.entries(providerBindings)) {
    const entry = object(remote[trackId]);
    const candidates = entry.candidates;
    if (!Array.isArray(candidates)) throw invalid();
    const selected = candidates.find(candidate => `provider:${object(candidate).id}` === sourceId);
    if (!selected || typeof object(selected).content !== "string") throw invalid();
    // A manual online binding depends on this candidate, even though its owner is named remoteCache.
    remoteCache[trackId] = { ...entry, candidates: [selected] };
  }
  return { bindings, providerBindings, queryOverrides, remoteCache, cache: {} };
}

/** Read only: preserve explicit lyric choices, not automatic search/parser caches. */
export function collectMusicBackupUserData(storage: Pick<Storage, "getItem">): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  try {
    for (const key of MUSIC_BACKUP_STORAGE_KEYS) {
      const raw = storage.getItem(key);
      if (raw === null) continue;
      if (new TextEncoder().encode(raw).length > 16 * 1024 * 1024) throw invalid();
      const parsed: unknown = JSON.parse(raw);
      const value = key === "zone-local-lyrics-v1" ? lyricsUserData(parsed) : parsed;
      if (key === "zone-lyrics-providers-v1") {
        if (!Array.isArray(value)) throw invalid();
      } else { object(value); }
      if (key === "zone-lyrics-timing-v1") {
        for (const item of Object.values(object(value))) {
          const entry = object(item);
          const offset = entry.offsetMs;
          if (typeof offset !== "number" || !Number.isFinite(offset) || Math.abs(offset) > 5_000 || offset % 250 !== 0) throw invalid();
        }
      }
      if (new TextEncoder().encode(JSON.stringify(value)).length > 8 * 1024 * 1024) throw invalid();
      result[key] = value;
    }
    return result;
  } catch { throw invalid(); }
}
