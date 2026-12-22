import type { Track, TrackActivity, TrackActivityMap } from "../types.js";
import { createTrackActivity } from "./smartPlaylist.js";

export type SmartDjSeedKind = "track" | "album" | "artist" | "playlist" | "mixed";

export type SmartDjSeed = {
  kind: SmartDjSeedKind;
  id: string;
  label: string;
  tracks: Track[];
};

export type SmartDjConstraints = {
  preferFavorites: boolean;
  avoidHighSkip: boolean;
  maxPerArtist: number;
  maxPerAlbum: number;
  horizon: number;
};

export type SmartDjSession = {
  id: string;
  seed: SmartDjSeed;
  status: "idle" | "playing" | "exhausted" | "stopped";
  playedIds: string[];
  bannedIds: string[];
  queuedIds: string[];
  constraints: SmartDjConstraints;
  createdAt: number;
  updatedAt: number;
};

export type SmartDjContext = {
  tracks: Track[];
  activity: TrackActivityMap;
  favoriteTrackIds: ReadonlySet<string>;
  featureVectors?: Record<string, number[]>;
  now?: number;
};

export type SmartDjCandidate = {
  track: Track;
  score: number;
  reasons: string[];
};

const DEFAULT_CONSTRAINTS: SmartDjConstraints = {
  preferFavorites: true,
  avoidHighSkip: true,
  maxPerArtist: 2,
  maxPerAlbum: 1,
  horizon: 12,
};

export function defaultSmartDjConstraints(
  overrides: Partial<SmartDjConstraints> = {},
): SmartDjConstraints {
  return {
    ...DEFAULT_CONSTRAINTS,
    ...overrides,
    maxPerArtist: Math.max(1, overrides.maxPerArtist ?? DEFAULT_CONSTRAINTS.maxPerArtist),
    maxPerAlbum: Math.max(1, overrides.maxPerAlbum ?? DEFAULT_CONSTRAINTS.maxPerAlbum),
    horizon: Math.max(4, overrides.horizon ?? DEFAULT_CONSTRAINTS.horizon),
  };
}

export function createSmartDjSession(
  seed: SmartDjSeed,
  constraints: Partial<SmartDjConstraints> = {},
  now = Date.now(),
): SmartDjSession {
  const seedTrackIds = uniqueIds(seed.tracks.map((track) => track.id));
  return {
    id: `smartdj-${seed.kind}-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    seed: {
      ...seed,
      tracks: seed.tracks.slice(),
    },
    status: "idle",
    playedIds: [],
    bannedIds: [],
    queuedIds: seedTrackIds.slice(0, 1),
    constraints: defaultSmartDjConstraints(constraints),
    createdAt: now,
    updatedAt: now,
  };
}

export function buildSmartDjQueue(
  session: SmartDjSession,
  context: SmartDjContext,
): Track[] {
  return materializeSmartDjQueue(session, context).tracks;
}

export function refillSmartDjSession(
  session: SmartDjSession,
  context: SmartDjContext,
  targetHorizon = session.constraints.horizon,
): SmartDjSession {
  const now = context.now ?? Date.now();
  const blocked = new Set<string>([
    ...session.playedIds,
    ...session.bannedIds,
    ...session.queuedIds,
  ]);

  const nextQueued = [...session.queuedIds];
  const needsTracks = nextQueued.length < targetHorizon;
  const recent = needsTracks ? recentTracks(session, context) : [];
  const pool = needsTracks ? scoreCandidates(session, context, blocked, now) : [];
  while (nextQueued.length < targetHorizon) {
    const candidate = selectCandidate(pool, session.constraints, blocked, recent);
    if (!candidate) break;
    nextQueued.push(candidate.track.id);
    blocked.add(candidate.track.id);
    recent.push(candidate.track);
    if (recent.length > 8) recent.shift();
  }

  return {
    ...session,
    queuedIds: nextQueued,
    status: nextQueued.length > 0 || session.playedIds.length > 0 ? "playing" : "exhausted",
    updatedAt: now,
  };
}

export function advanceSmartDjSession(
  session: SmartDjSession,
  playedTrackId: string,
  context: SmartDjContext,
): SmartDjSession {
  const playedIds = uniqueIds([...session.playedIds, playedTrackId]);
  const queuedIds = session.queuedIds.filter((id) => id !== playedTrackId);
  const next = refillSmartDjSession(
    {
      ...session,
      playedIds,
      queuedIds,
    },
    context,
    session.constraints.horizon,
  );
  return next;
}

export function banSmartDjTrack(
  session: SmartDjSession,
  trackId: string,
  context: SmartDjContext,
): SmartDjSession {
  const bannedIds = uniqueIds([...session.bannedIds, trackId]);
  const queuedIds = session.queuedIds.filter((id) => id !== trackId);
  return refillSmartDjSession(
    {
      ...session,
      bannedIds,
      queuedIds,
    },
    context,
    session.constraints.horizon,
  );
}

export function pickNextSmartDjTrack(
  session: SmartDjSession,
  context: SmartDjContext,
  blocked: ReadonlySet<string> = new Set([
    ...session.playedIds,
    ...session.bannedIds,
    ...session.queuedIds,
  ]),
  recent: Track[] = recentTracks(session, context),
): SmartDjCandidate | null {
  const pool = scoreCandidates(session, context, blocked, context.now ?? Date.now());
  return selectCandidate(pool, session.constraints, blocked, recent);
}

export function rankSmartDjCandidates(
  session: SmartDjSession,
  context: SmartDjContext,
  blocked: ReadonlySet<string>,
  recent: Track[] = recentTracks(session, context),
): SmartDjCandidate[] {
  const ranked: SmartDjCandidate[] = [];
  const pool = scoreCandidates(session, context, blocked, context.now ?? Date.now());
  selectCandidate(pool, session.constraints, blocked, recent, ranked);
  return ranked.sort((a, b) => b.score - a.score || compareTitles(a.track, b.track));
}

type ScoredTrack = SmartDjCandidate & { artistKey: string; albumKey: string };

// Stable for one refill. Never cache scores across changes of seed or activity.
function scoreCandidates(
  session: SmartDjSession,
  context: SmartDjContext,
  blocked: ReadonlySet<string>,
  now: number,
): ScoredTrack[] {
  const seedTracks = session.seed.tracks;
  if (seedTracks.length === 0) return [];

  const seedArtists = new Set(seedTracks.map((track) => normalize(track.artist)).filter(Boolean));
  const seedAlbums = new Set(seedTracks.map((track) => normalize(track.album)).filter(Boolean));
  const seedGenres = new Set(
    seedTracks.flatMap((track) => (track.genres ?? []).map((genre) => normalize(genre))).filter(Boolean),
  );
  const seedYears = seedTracks.map((item) => item.year).filter((year): year is number => typeof year === "number");
  const seedVectors = seedTracks.map((item) => context.featureVectors?.[item.id])
    .filter((vector): vector is number[] => Array.isArray(vector) && vector.length > 0);
  const scored: ScoredTrack[] = [];
  for (const track of context.tracks) {
    if (blocked.has(track.id)) continue;
    const artistKey = normalize(track.artist);
    const albumKey = normalize(track.album);

    const activity = createTrackActivity(context.activity[track.id], now);
    const reasons: string[] = [];
    let score = 0;

    if (seedArtists.has(artistKey) && artistKey) {
      score += 42;
      reasons.push("同艺术家");
    }
    if (seedAlbums.has(albumKey) && albumKey) {
      score += 28;
      reasons.push("同专辑");
    }

    const trackGenres = (track.genres ?? []).map((genre) => normalize(genre)).filter(Boolean);
    const sharedGenres = trackGenres.filter((genre) => seedGenres.has(genre)).length;
    if (sharedGenres > 0) {
      score += Math.min(24, sharedGenres * 12);
      reasons.push("风格接近");
    }

    if (track.year && seedYears.length > 0) {
      const nearest = seedYears.reduce((best, year) => Math.min(best, Math.abs(year - track.year!)), Number.POSITIVE_INFINITY);
      if (nearest <= 3) {
        score += 10 - nearest * 2;
        reasons.push("年代接近");
      }
    }

    // True-similarity boost when feature vectors are available.
    const trackVector = context.featureVectors?.[track.id];
    if (trackVector && seedVectors.length > 0) {
      let best = 0;
      for (const seedVector of seedVectors) {
        best = Math.max(best, cosineSimilarity(seedVector, trackVector));
      }
      if (best > 0.08) {
        score += best * 48;
        if (best >= 0.55) reasons.push("听感相似");
      }
    }

    if (session.constraints.preferFavorites && context.favoriteTrackIds.has(track.id)) {
      score += 16;
      reasons.push("收藏加分");
    }

    // Completion affinity and skip penalty from stats.
    const attempts = activity.playCount + activity.skipCount;
    const completeRate = activity.playCount > 0 ? activity.completedCount / Math.max(1, activity.playCount) : 0;
    const skipRate = attempts > 0 ? activity.skipCount / attempts : 0;
    score += completeRate * 14;
    if (session.constraints.avoidHighSkip) {
      score -= skipRate * 30;
      if (skipRate >= 0.5 && activity.skipCount >= 2) continue;
    }

    // Mild rediscovery bias for tracks not heard recently.
    if (activity.lastPlayedAt) {
      const days = Math.max(0, (now - activity.lastPlayedAt) / 86_400_000);
      score += Math.min(12, days / 15);
    } else {
      score += 6;
    }

    if (score > 0 || reasons.length > 0) scored.push({ track, score, reasons, artistKey, albumKey });
  }
  return scored;
}

let titleOrder: Intl.Collator | undefined;
function compareTitles(left: Track, right: Track) {
  titleOrder ??= new Intl.Collator("zh-Hans");
  return titleOrder.compare(left.title, right.title);
}

// The recent window can only lower scores. A strict inequality keeps all ties
// eligible for the same stable title order as the full ranking.
function selectCandidate(
  pool: ScoredTrack[],
  constraints: SmartDjConstraints,
  blocked: ReadonlySet<string>,
  recent: Track[],
  ranked?: SmartDjCandidate[],
): SmartDjCandidate | null {
  const artists = countBy(recent, track => normalize(track.artist));
  const albums = countBy(recent, track => normalize(track.album));
  const unknownArtists = recent.filter(track => !normalize(track.artist)).length;
  let best: SmartDjCandidate | null = null;
  for (const item of pool) {
    if (best && item.score < best.score) continue;
    const { track, artistKey, albumKey, reasons } = item;
    if (blocked.has(track.id)) continue;
    const artistCount = artists.get(artistKey) ?? 0;
    if (artistCount >= constraints.maxPerArtist || (albums.get(albumKey) ?? 0) >= constraints.maxPerAlbum) continue;
    const score = item.score - (artistKey ? artistCount : unknownArtists) * 4;
    if (score <= 0 && reasons.length === 0) continue;
    if (ranked) {
      ranked.push({ track, score, reasons });
    } else if (!best || score > best.score || (score === best.score && compareTitles(track, best.track) < 0)) {
      best = { track, score, reasons };
    }
  }
  return best;
}

export function syncSmartDjSessionWithQueue(
  session: SmartDjSession,
  queueIds: string[],
  activeTrackId: string | null,
  context: SmartDjContext,
): SmartDjSession {
  const activeIndex = activeTrackId ? queueIds.indexOf(activeTrackId) : -1;
  const playedFromQueue = activeIndex >= 0 ? queueIds.slice(0, activeIndex) : [];
  const upcoming = activeIndex >= 0 ? queueIds.slice(activeIndex + 1) : queueIds.slice();
  const playedIds = uniqueIds([...session.playedIds, ...playedFromQueue]);
  const queuedIds = uniqueIds([
    ...(activeTrackId ? [activeTrackId] : []),
    ...upcoming,
  ]).filter((id) => !session.bannedIds.includes(id));

  return refillSmartDjSession(
    {
      ...session,
      playedIds,
      queuedIds,
      status: "playing",
    },
    context,
    session.constraints.horizon,
  );
}

export function materializeSmartDjQueue(
  session: SmartDjSession,
  context: SmartDjContext,
): { session: SmartDjSession; tracks: Track[] } {
  const filled = refillSmartDjSession(session, context, session.constraints.horizon);
  const seedFirst = filled.seed.tracks[0]?.id;
  const ids = uniqueIds([
    ...(seedFirst ? [seedFirst] : []),
    ...filled.queuedIds,
  ]);
  const tracks = tracksInOrder(ids, context.tracks);
  return {
    session: {
      ...filled,
      queuedIds: tracks.map((track) => track.id),
      status: tracks.length > 0 ? "playing" : "exhausted",
    },
    tracks,
  };
}

export function noteSmartDjSkip(
  session: SmartDjSession,
  trackId: string,
  context: SmartDjContext,
  options?: { ban?: boolean },
): SmartDjSession {
  const playedIds = uniqueIds([...session.playedIds, trackId]);
  const bannedIds = options?.ban
    ? uniqueIds([...session.bannedIds, trackId])
    : session.bannedIds;
  const queuedIds = session.queuedIds.filter((id) => id !== trackId);
  return refillSmartDjSession(
    {
      ...session,
      playedIds,
      bannedIds,
      queuedIds,
    },
    context,
    session.constraints.horizon,
  );
}

export function seedFromTracks(
  kind: SmartDjSeedKind,
  id: string,
  label: string,
  tracks: Track[],
): SmartDjSeed {
  return {
    kind,
    id,
    label,
    tracks: tracks.slice(),
  };
}

function recentTracks(session: SmartDjSession, context: SmartDjContext) {
  const ids = [...session.playedIds.slice(-5), ...session.queuedIds.slice(0, 3)];
  return tracksInOrder(ids, context.tracks);
}

function tracksInOrder(ids: string[], tracks: Track[]) {
  const wanted = new Set(ids);
  const byId = new Map<string, Track>();
  for (const track of tracks) {
    if (wanted.has(track.id)) byId.set(track.id, track);
  }
  return ids.map(id => byId.get(id)).filter((track): track is Track => Boolean(track));
}

function countBy<T>(items: T[], keyOf: (item: T) => string) {
  const map = new Map<string, number>();
  for (const item of items) {
    const key = keyOf(item);
    if (!key) continue;
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  return map;
}

function uniqueIds(ids: string[]) {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

function normalize(value: string | null | undefined) {
  return (value ?? "").trim().toLocaleLowerCase();
}

export function cosineSimilarity(left?: number[] | null, right?: number[] | null) {
  if (!left || !right || left.length === 0 || left.length !== right.length) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm <= 1e-9 || rightNorm <= 1e-9) return 0;
  return Math.max(-1, Math.min(1, dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm))));
}


export type PersistedSmartDjSession = {
  id: string;
  kind?: string;
  seed: {
    kind: SmartDjSeedKind | string;
    id: string;
    label: string;
    trackIds: string[];
  };
  status: SmartDjSession["status"] | string;
  playedIds: string[];
  bannedIds: string[];
  queuedIds: string[];
  skippedIds?: string[];
  constraints?: Partial<SmartDjConstraints> | Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  lastActiveAt?: number;
};

export function toRadioSessionUpsert(session: SmartDjSession, skippedIds: string[] = []) {
  return {
    id: session.id,
    kind: "smartdj",
    seed: {
      kind: session.seed.kind,
      id: session.seed.id,
      label: session.seed.label,
      trackIds: session.seed.tracks.map((track) => track.id),
    },
    status: session.status,
    playedIds: session.playedIds,
    bannedIds: session.bannedIds,
    queuedIds: session.queuedIds,
    skippedIds,
    constraints: session.constraints,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    lastActiveAt: session.updatedAt,
  };
}

export function fromPersistedSmartDjSession(
  record: PersistedSmartDjSession,
  allTracks: Track[],
): SmartDjSession | null {
  const trackMap = new Map(allTracks.map((track) => [track.id, track]));
  const seedTracks = (record.seed.trackIds ?? [])
    .map((id) => trackMap.get(id))
    .filter((track): track is Track => Boolean(track));
  if (seedTracks.length === 0) {
    // Fall back to first queued/played track as seed carrier so session can still resume.
    const fallbackId = record.queuedIds[0] ?? record.playedIds[0];
    const fallback = fallbackId ? trackMap.get(fallbackId) : null;
    if (!fallback) return null;
    seedTracks.push(fallback);
  }
  return {
    id: record.id,
    seed: {
      kind: (record.seed.kind as SmartDjSeedKind) || "track",
      id: record.seed.id,
      label: record.seed.label || seedTracks[0]?.title || "SmartDJ",
      tracks: seedTracks,
    },
    status: (record.status as SmartDjSession["status"]) || "playing",
    playedIds: record.playedIds ?? [],
    bannedIds: uniqueIds([...(record.bannedIds ?? []), ...(record.skippedIds ?? [])]),
    queuedIds: record.queuedIds ?? [],
    constraints: defaultSmartDjConstraints(record.constraints as Partial<SmartDjConstraints> | undefined),
    createdAt: record.createdAt || Date.now(),
    updatedAt: record.updatedAt || Date.now(),
  };
}
