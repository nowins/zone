async ({ nonce, operation, library, value }) => {
  const api = window.__TAURI_INTERNALS__;
  if (!api) return;
  const invoke = api.invoke.bind(api);
  const send = result => invoke("plugin:event|emit", { event: "zone-qa", payload: { nonce, result } });
  try {
    const find = selector => document.querySelector(selector);
    const ready = Boolean(find('.workspace[aria-busy="false"]'));
    if (operation === "observe") {
      if (!("__ZONE_RESUME__" in window)) return;
      const navigation = performance.getEntriesByType("navigation")[0];
      const notify = type => invoke("plugin:event|emit", { event:"zone-qa", payload:{
        notice:type,time:Date.now(),origin:performance.timeOrigin, response:navigation?.responseEnd,
        parsed:navigation?.domContentLoadedEventEnd,loaded:navigation?.loadEventEnd,
      } });
      const check = () => {
        if (!find('.workspace[aria-busy="false"]') || !find(".quickplay,.collection-band,.now-playing-stage") ||
            !find("button:not(:disabled)")) return;
        observer.disconnect();
        void notify("dom");
        const paint = () => {
          if (document.hidden) return;
          document.removeEventListener("visibilitychange", paint);
          requestAnimationFrame(() => requestAnimationFrame(() => void notify("frame")));
        };
        document.addEventListener("visibilitychange", paint);
        paint();
      };
      const observer = new MutationObserver(check);
      observer.observe(document.documentElement, { childList:true, subtree:true, attributes:true, attributeFilter:["aria-busy"] });
      check();
    } else if (operation === "ready") {
      await send({ ready, page: find(".workspace")?.dataset.page, resume: "__ZONE_RESUME__" in window,
        hidden: document.documentElement.dataset.zoneWindowVisible === "false",
        element: Boolean(find("audio")?.getAttribute("src")), playing: find("audio")?.paused === false,
        blockers: [...document.querySelectorAll('[aria-busy="true"],[aria-modal="true"],[role="dialog"]')].map(n => n.className),
        focus: document.activeElement?.dataset.collectionFocus,
        lyrics: Boolean(find(".lyrics-mode")), queue: find(".now-playing-stage")?.dataset.queueVisible,
        row: find(".collection-track-main")?.dataset.collectionFocus });
    } else if (operation === "scene") {
      if (value === "nowPlaying") find(".player-cover").click();
      if (value === "back") find(".now-back").click();
      if (value === "collapse") find('button[title="隐藏正在播放列表"]').click();
      if (value === "lyrics") find('button[title="显示歌词"]').click();
      if (value === "collection" || value === "songs") {
        const nav = value==="collection" ? "主要导航" : "收藏视图";
        const text = value==="collection" ? "收藏" : "歌曲";
        [...find('nav[aria-label="'+nav+'"]').querySelectorAll("button")].find(n=>n.textContent.includes(text)).click();
      }
      if (value === "focus") find(".collection-track-main").focus();
      await send(true);
    } else if (operation === "tracks") {
      await send((await invoke("music_get_library_snapshot")).tracks.map(track=>track.title));
    } else if (operation === "scan") {
      const { tracks } = await invoke("music_get_library_snapshot");
      if (tracks.length) throw Error("Expected a fresh isolated library");
      const progress = "__CHANNEL__:" + api.transformCallback(() => {});
      const items = await invoke("music_scan_library", { folders: [{ path: library, name: "Playback QA" }], progress });
      const queue = items.tracks.sort((a,b) => a.title.localeCompare(b.title)).map(t => t.id);
      if (!queue.length) throw Error("No test tracks");
      await invoke("music_save_playback_state", { playback: { activeTrackId: queue[0], queue,
        positionSeconds: 1, playHistory: [], shuffle: false, repeat: value || "off", volume: 0.0001, selectedPlaylistId: "favorites" } });
      await send(queue);
      location.reload();
    } else if (operation === "play") {
      find(".zune-play").click();
      await send(true);
    } else if (operation === "close") {
      // Scale only the one-shot tray timer. A run with 30000 leaves it untouched.
      const original = window.setTimeout;
      if (value !== 30000) window.setTimeout = function (fn, delay, ...args) {
        if (delay === 30000 || delay === 60000) {
          window.setTimeout = original;
          return original(fn, value, ...args);
        }
        return original(fn, delay, ...args);
      };
      find('button[title="关闭到托盘"]').click();
      await send(true);
    } else if (operation === "stale") {
      const rejected = await invoke("music_transport", { ...value, action: { kind: "close" } }).then(() => false, () => true);
      await send(rejected);
    } else if (operation === "frame") {
      requestAnimationFrame(() => requestAnimationFrame(() =>
        send(!document.hidden && ready && !!find("button:not(:disabled)") && Date.now())));
    } else throw Error("Unknown request");
  } catch (error) { await send({ error: String(error) }); }
}
