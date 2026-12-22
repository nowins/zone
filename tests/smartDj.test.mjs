import assert from "node:assert/strict";
import test from "node:test";
import {
  advanceSmartDjSession,
  buildSmartDjQueue,
  createSmartDjSession,
  fromPersistedSmartDjSession,
  noteSmartDjSkip,
  rankSmartDjCandidates,
  pickNextSmartDjTrack,
  refillSmartDjSession,
  seedFromTracks,
  syncSmartDjSessionWithQueue,
  toRadioSessionUpsert,
} from "../.tmp/visualizer-tests/utils/smartDj.js";

test("one refill scores each eligible recording once and agrees with full Chinese ranking at every step", () => {
  const tracks = Array.from({ length: 429 }, (_, i) => track(String(i), {
    artist: i % 7 === 0 ? "" : "歌手" + i % 17,
    album: i % 11 === 0 ? "" : "专辑" + i % 41,
    title: ["李", "安", "安", "张", "刘"][i % 5],
    genres: i % 3 === 0 ? ["Pop", "Jazz"] : ["Pop"],
  }));
  const session = createSmartDjSession(seedFromTracks("artist", "zero", "专辑", tracks.slice(0, 4)),
    { horizon: 16 }, 1000);
  session.playedIds = ["1", "2", "3", "4", "5"];
  session.bannedIds = ["6", "9"];
  const context = { tracks, activity: { 12: { playCount: 1, completedCount: 0, skipCount: 3 } },
    now: 1000, favoriteTrackIds: new Set(["7", "8", "10"]),
    featureVectors: { 0: [1, 0], 8: [1, 0], 10: [0.7, 0.1] } };
  const expected = session.queuedIds.slice();
  const recent = [...session.playedIds, ...expected].map(id => tracks[Number(id)]);
  const blocked = new Set([...session.playedIds, ...session.bannedIds, ...expected]);
  while (expected.length < session.constraints.horizon) {
    const ranked = rankSmartDjCandidates(session, context, blocked, recent);
    assert.deepEqual(pickNextSmartDjTrack(session, context, blocked, recent), ranked[0] ?? null);
    if (!ranked.length) break;
    const next = ranked[0].track;
    expected.push(next.id);
    blocked.add(next.id);
    recent.push(next);
    if (recent.length > 8) recent.shift();
  }
  let reads = 0;
  const activity = new Proxy(context.activity, { get(target, key) { reads++; return target[key]; } });
  assert.deepEqual(refillSmartDjSession(session, { ...context, activity }).queuedIds, expected);
  assert.ok(reads > 0 && reads <= tracks.length, `scored ${reads} times for ${tracks.length} tracks`);
  reads = 0;
  refillSmartDjSession({ ...session, queuedIds: expected }, { ...context, activity });
  assert.equal(reads, 0, "a full horizon has no scoring work");
});

function track(id, overrides = {}) {
  return {
    id,
    path: `/music/${id}.mp3`,
    file_name: `${id}.mp3`,
    title: overrides.title ?? id,
    artist: overrides.artist ?? "Artist",
    album: overrides.album ?? "Album",
    album_artist: overrides.artist ?? "Artist",
    genres: overrides.genres ?? ["Pop"],
    year: overrides.year ?? 2020,
    extension: "mp3",
    ...overrides,
  };
}

test("smart dj prefers same artist/album and avoids banned/played tracks", () => {
  const seedTrack = track("seed", { artist: "Aiko", album: "Dawn", genres: ["City Pop"] });
  const tracks = [
    seedTrack,
    track("same-artist", { artist: "Aiko", album: "Night", genres: ["City Pop"] }),
    track("same-album", { artist: "Other", album: "Dawn", genres: ["Jazz"] }),
    track("same-genre", { artist: "Miki", album: "Soft", genres: ["City Pop"] }),
    track("noise", { artist: "ZZ", album: "Far", genres: ["Metal"], year: 1990 }),
  ];
  const session = createSmartDjSession(seedFromTracks("track", seedTrack.id, seedTrack.title, [seedTrack]));
  const ranked = rankSmartDjCandidates(session, {
    tracks,
    activity: {},
    favoriteTrackIds: new Set(),
  }, new Set([seedTrack.id]));

  assert.equal(ranked[0].track.id, "same-artist");
  assert.ok(ranked.some((item) => item.track.id === "same-genre"));
  assert.ok(!ranked.some((item) => item.track.id === seedTrack.id));
});

test("buildSmartDjQueue starts from seed and fills a horizon", () => {
  const seedTrack = track("seed", { artist: "Aiko", album: "Dawn", genres: ["Pop"] });
  const tracks = [
    seedTrack,
    ...Array.from({ length: 20 }, (_, index) => track(`t${index}`, {
      artist: index % 2 === 0 ? "Aiko" : `Artist${index}`,
      album: index % 3 === 0 ? "Dawn" : `Album${index}`,
      genres: ["Pop"],
    })),
  ];
  const session = createSmartDjSession(
    seedFromTracks("track", seedTrack.id, seedTrack.title, [seedTrack]),
    { horizon: 8, maxPerArtist: 3, maxPerAlbum: 2 },
  );
  const queue = buildSmartDjQueue(session, {
    tracks,
    activity: {},
    favoriteTrackIds: new Set([seedTrack.id]),
  });
  assert.equal(queue[0].id, "seed");
  assert.ok(queue.length >= 6);
  assert.equal(new Set(queue.map((item) => item.id)).size, queue.length);
});

test("advanceSmartDjSession consumes played track and refills", () => {
  const seedTrack = track("seed", { artist: "Aiko", album: "Dawn" });
  const tracks = [
    seedTrack,
    track("next-1", { artist: "Aiko", album: "Dawn" }),
    track("next-2", { artist: "Aiko", album: "Other" }),
    track("next-3", { artist: "Miki", album: "Soft", genres: ["Pop"] }),
  ];
  let session = createSmartDjSession(
    seedFromTracks("track", seedTrack.id, seedTrack.title, [seedTrack]),
    { horizon: 3, maxPerArtist: 3, maxPerAlbum: 2 },
  );
  const context = { tracks, activity: {}, favoriteTrackIds: new Set() };
  const initial = buildSmartDjQueue(session, context);
  session = {
    ...session,
    queuedIds: initial.map((item) => item.id),
    status: "playing",
  };
  const advanced = advanceSmartDjSession(session, "seed", context);
  assert.ok(advanced.playedIds.includes("seed"));
  assert.ok(!advanced.queuedIds.includes("seed"));
  assert.ok(advanced.queuedIds.length >= 1);
});


test("skip ban removes track and refills upcoming recommendations", () => {
  const seedTrack = track("seed", { artist: "Aiko", album: "Dawn", genres: ["Pop"] });
  const tracks = [
    seedTrack,
    track("skip-me", { artist: "Aiko", album: "Dawn", genres: ["Pop"] }),
    track("keep-1", { artist: "Aiko", album: "Other", genres: ["Pop"] }),
    track("keep-2", { artist: "Miki", album: "Soft", genres: ["Pop"] }),
    track("keep-3", { artist: "Neko", album: "City", genres: ["Pop"] }),
  ];
  let session = createSmartDjSession(
    seedFromTracks("track", seedTrack.id, seedTrack.title, [seedTrack]),
    { horizon: 4, maxPerArtist: 3, maxPerAlbum: 2 },
  );
  const context = { tracks, activity: {}, favoriteTrackIds: new Set() };
  const queue = buildSmartDjQueue(session, context).map((item) => item.id);
  session = {
    ...session,
    queuedIds: queue,
    status: "playing",
  };
  const next = noteSmartDjSkip(session, "skip-me", context, { ban: true });
  assert.ok(next.bannedIds.includes("skip-me"));
  assert.ok(!next.queuedIds.includes("skip-me"));
  assert.ok(next.queuedIds.length >= 2);
});

test("syncSmartDjSessionWithQueue marks played prefix and keeps active track", () => {
  const seedTrack = track("seed", { artist: "Aiko", album: "Dawn" });
  const tracks = [
    seedTrack,
    track("a", { artist: "Aiko", album: "Dawn" }),
    track("b", { artist: "Aiko", album: "Night" }),
    track("c", { artist: "Miki", album: "Soft", genres: ["Pop"] }),
  ];
  let session = createSmartDjSession(
    seedFromTracks("track", seedTrack.id, seedTrack.title, [seedTrack]),
    { horizon: 4, maxPerArtist: 3, maxPerAlbum: 2 },
  );
  const context = { tracks, activity: {}, favoriteTrackIds: new Set() };
  const queue = buildSmartDjQueue(session, context).map((item) => item.id);
  session = { ...session, queuedIds: queue, status: "playing" };
  const synced = syncSmartDjSessionWithQueue(session, queue, queue[1] ?? queue[0], context);
  if (queue[0] && queue[1]) {
    assert.ok(synced.playedIds.includes(queue[0]));
    assert.ok(synced.queuedIds.includes(queue[1]));
  } else {
    assert.ok(synced.queuedIds.length >= 1);
  }
});


test("feature similarity boosts near vectors over weak metadata matches", () => {
  const seedTrack = track("seed", { artist: "Aiko", album: "Dawn", genres: ["Pop"] });
  const weakMeta = track("weak", { artist: "Other", album: "Else", genres: ["Jazz"] });
  const strongFeature = track("strong", { artist: "Other", album: "Else", genres: ["Jazz"] });
  const session = createSmartDjSession(seedFromTracks("track", seedTrack.id, seedTrack.title, [seedTrack]));
  const ranked = rankSmartDjCandidates(session, {
    tracks: [seedTrack, weakMeta, strongFeature],
    activity: {},
    favoriteTrackIds: new Set(),
    featureVectors: {
      seed: [1, 0, 0, 0],
      weak: [0, 1, 0, 0],
      strong: [0.97, 0.03, 0, 0],
    },
  }, new Set([seedTrack.id]));
  assert.equal(ranked[0].track.id, "strong");
  assert.ok(ranked[0].reasons.includes("听感相似"));
});


test("smart dj session serializes and restores enough state to continue", () => {
  const seedTrack = track("seed", { artist: "Aiko", album: "Dawn" });
  const tracks = [
    seedTrack,
    track("a", { artist: "Aiko", album: "Dawn" }),
    track("b", { artist: "Miki", album: "Soft", genres: ["Pop"] }),
  ];
  const session = createSmartDjSession(
    seedFromTracks("track", seedTrack.id, seedTrack.title, [seedTrack]),
    { horizon: 4 },
  );
  const queue = buildSmartDjQueue(session, {
    tracks,
    activity: {},
    favoriteTrackIds: new Set(),
  });
  const live = {
    ...session,
    queuedIds: queue.map((item) => item.id),
    playedIds: [seedTrack.id],
    bannedIds: ["a"],
    status: "playing",
  };
  const payload = toRadioSessionUpsert(live, ["a"]);
  const restored = fromPersistedSmartDjSession(payload, tracks);
  assert.ok(restored);
  assert.equal(restored.id, live.id);
  assert.equal(restored.seed.label, live.seed.label);
  assert.deepEqual(restored.playedIds, [seedTrack.id]);
  assert.ok(restored.bannedIds.includes("a"));
  assert.ok(restored.queuedIds.length >= 1);
});
