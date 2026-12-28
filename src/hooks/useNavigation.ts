import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MOTION_DRIFT } from "../motion/tokens";
import { resolvePageTransition } from "../motion/pageTransition";
import { useReducedMotion } from "../motion/useReducedMotion";
import { SurfaceTransition } from "../motion/surfaceTransition";
import { resolveSearchSurface } from "../utils/collectionSearch";
import { useCollectionNavigation } from "./useCollectionNavigation";
import { resumeAmllLookup, snapshotAmllLookup } from "../lyrics/amllResume";
import type { BeatSnapshot } from "../utils/beatCache";
import type { CollectionEntityRef } from "../utils/collectionEntities";
import type { CollectionHistory, CollectionLocation, QuickplayScroll } from "../utils/collectionNavigation";
import type { PlaylistDialogState } from "../components/PlaylistDialog";
import type {
  AppPage,
  ContextMenuState,
  ContextPayload,
  PodcastPlayback,
  SmartPlaylist,
  Track,
  ViewMode,
} from "../types";

export type NowPlayingTargets = {
  activePodcastEpisode: PodcastPlayback | null;
  activeTrack: Track | null;
};

type NowPlayingFocus = { attribute: string; value: string; keyboard: boolean };

// Group order and membership can change as playback updates history.
function captureQuickplay(root: HTMLElement | null): QuickplayScroll | undefined {
  const viewport = root?.querySelector<HTMLElement>(".quickplay-viewport");
  if (!viewport) return;
  const saved: QuickplayScroll = { left: viewport.scrollLeft, tops: {} };
  for (const group of viewport.querySelectorAll<HTMLElement>("[data-panorama-section]")) {
    const section = group.dataset.panoramaSection!;
    const area = group.querySelector(".quick-section-scroll");
    if (area?.scrollTop) saved.tops[section] = area.scrollTop;
    if (saved.left > 0 && group.offsetLeft <= saved.left && group.offsetLeft + group.offsetWidth > saved.left) {
      saved.anchor = { section, offset: saved.left - group.offsetLeft };
    }
  }
  return saved;
}

function restoreQuickplay(root: HTMLElement | null, saved: QuickplayScroll) {
  const viewport = root?.querySelector<HTMLElement>(".quickplay-viewport");
  if (!viewport) return;
  let left = saved.left;
  for (const group of viewport.querySelectorAll<HTMLElement>("[data-panorama-section]")) {
    const section = group.dataset.panoramaSection!;
    const area = group.querySelector(".quick-section-scroll");
    if (area) area.scrollTop = saved.tops[section] ?? 0;
    if (saved.anchor?.section === section) left = group.offsetLeft + saved.anchor.offset;
  }
  viewport.scrollLeft = left;
}

type TrayScene = {
  beat?: BeatSnapshot;
  releasedAt: number;
  amll?: ReturnType<typeof snapshotAmllLookup>;
  page: "quickplay" | "collection" | "nowPlaying";
  previous: keyof typeof pageReturnLabels;
  origin: NowPlayingFocus | null;
  collection: CollectionHistory;
  quickplay?: CollectionLocation["origin"];
  stage?: { lyrics: boolean; queueVisible: boolean };
};

const pageReturnLabels = {
  quickplay: "返回首页",
  collection: "返回收藏",
  podcasts: "返回播客",
  settings: "返回设置",
};

type UseNavigationParams = {
  shortcutsEnabled?: boolean;
  contextMenu: ContextMenuState | null;
  infoTarget: ContextPayload | null;
  addToPlaylistTarget: ContextPayload | null;
  playlistDialog: PlaylistDialogState | null;
  smartPlaylistDialog: SmartPlaylist | "create" | null;
  nowPlayingTargetsRef: React.MutableRefObject<NowPlayingTargets>;
};

export function useNavigation({
  shortcutsEnabled = true,
  contextMenu,
  infoTarget,
  addToPlaylistTarget,
  playlistDialog,
  smartPlaylistDialog,
  nowPlayingTargetsRef,
}: UseNavigationParams) {
  const previousPageRef = useRef<"quickplay" | "collection" | "podcasts" | "settings">("quickplay");
  const resumedStage = useRef<TrayScene["stage"]>();
  const previousRelease = useRef<number | null>(null);
  const nowPlayingFocus = useRef<NowPlayingFocus | null>(null);
  const pendingNowPlayingFocus = useRef<"stage" | "origin" | null>(null);
  const pageRef = useRef<AppPage>("quickplay");
  const workspaceRef = useRef<HTMLElement | null>(null);
  const pageMotion = useRef<SurfaceTransition | null>(null);
  const [navigationRevision, setNavigationRevision] = useState(0);
  const collection = useCollectionNavigation();
  const { query, searchMode, view, playlistId: selectedPlaylistId } = collection.location;
  const stageOrigin = useRef<QuickplayScroll>();
  const pendingReturn = useRef<CollectionLocation["origin"]>();
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const focusSearchPendingRef = useRef(false);
  const [page, setPage] = useState<AppPage>("quickplay");
  const [navDir, setNavDir] = useState<1 | -1>(1);
  const [navDrift, setNavDrift] = useState<number>(MOTION_DRIFT.m);
  const [navigationAnimated, setNavigationAnimated] = useState(true);
  const [quickplayEntrance, setQuickplayEntrance] = useState(true);
  const reducedMotion = useReducedMotion();

  useLayoutEffect(() => {
    const workspace = workspaceRef.current;
    if (!workspace || !shortcutsEnabled) return;
    const motion = new SurfaceTransition(workspace);
    pageMotion.current = motion;
    const stop = () => motion.stop();
    const hidden = () => { if (document.hidden) stop(); };
    window.addEventListener("resize", stop);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      stop(); pageMotion.current = null;
      window.removeEventListener("resize", stop);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [shortcutsEnabled]);

  useLayoutEffect(() => {
    const motion = pageMotion.current, workspace = workspaceRef.current;
    if (workspace) motion?.attach(workspace);
    if (reducedMotion) { motion?.stop(); return; }
    if (!motion || !workspace || motion.enter()) return;
    const observer = new MutationObserver(() => { if (motion.enter()) observer.disconnect(); });
    observer.observe(workspace, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [page, navigationRevision, reducedMotion, shortcutsEnabled]);

  useLayoutEffect(() => {
    const pending = pendingNowPlayingFocus.current;
    if (!pending || !shortcutsEnabled) return;
    if ((pending === "stage" && page !== "nowPlaying") || (pending === "origin" && page !== previousPageRef.current)) {
      pendingNowPlayingFocus.current = null;
      return;
    }
    const restore = (waiting = false) => {
      // A lazy screen must not take focus back after the user chooses another control.
      if (waiting && document.activeElement instanceof HTMLElement && document.activeElement !== document.body && document.activeElement.isConnected) {
        pendingNowPlayingFocus.current = null;
        return true;
      }
      const origin = nowPlayingFocus.current;
      const target = pending === "stage"
        ? workspaceRef.current?.querySelector<HTMLElement>(".now-back,.podcast-now-back")
        : origin && [...document.querySelectorAll<HTMLElement>(`[${origin.attribute}]`)]
          .find(node => node.getAttribute(origin.attribute) === origin.value && !node.closest(".motion-departure,[inert]"));
      if (!target) return false;
      target.focus({ preventScroll: true });
      pendingNowPlayingFocus.current = null;
      return true;
    };
    if (restore()) return;
    const observer = new MutationObserver(() => { if (restore(true)) observer.disconnect(); });
    const host = workspaceRef.current?.closest(".shell");
    if (host) observer.observe(host, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [page, navigationRevision, shortcutsEnabled]);

  useLayoutEffect(() => {
    if (!pendingReturn.current || page === "collection") return;
    const { focus, scrolls } = pendingReturn.current;
    pendingReturn.current = undefined;
    if (page === "quickplay" && scrolls) restoreQuickplay(workspaceRef.current, scrolls);
    if (!focus) return;
    const target = [...document.querySelectorAll<HTMLElement>("[data-collection-focus]")]
      .find(node => node.dataset.collectionFocus === focus);
    (target?.matches('button,a[href],[tabindex]') ? target : target?.querySelector<HTMLElement>('button,a[href]'))?.focus({ preventScroll: true });
  }, [page, navigationRevision]);

  useEffect(() => {
    if (page !== "collection" || !focusSearchPendingRef.current) return;
    // The collection chunk may mount after the navigation's first frame.
    const observer = new window.MutationObserver(() => focusSearch());
    const focusSearch = () => {
      if (!focusSearchPendingRef.current || pageRef.current !== "collection" || !searchInputRef.current) return;
      focusSearchPendingRef.current = false;
      searchInputRef.current.focus();
      observer.disconnect();
    };
    if (workspaceRef.current) observer.observe(workspaceRef.current, { childList: true, subtree: true });
    const frame = window.requestAnimationFrame(focusSearch);
    return () => { window.cancelAnimationFrame(frame); observer.disconnect(); };
  }, [page]);

  // Commit the intent synchronously, including reversals in one React batch.
  // Visual hand-off overlaps the mounted target and survives rapid reversals.
  function requestNavigation(next: AppPage, rememberCollection = true, animate = true) {
    const from = pageRef.current;
    if (next === from) return;
    if (from === "nowPlaying") resumedStage.current = undefined;
    if (next !== "collection") focusSearchPendingRef.current = false;
    if (from === "collection" && rememberCollection) collection.remember();
    const transition = resolvePageTransition(from, next);
    const enabled = animate && !reducedMotion && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches && !document.hidden;
    const visiblePage = workspaceRef.current?.dataset.page ?? from;
    pageMotion.current?.prepare(visiblePage, next, transition, enabled);
    setNavigationAnimated(enabled);
    setNavigationRevision(revision => revision + 1);
    setNavDir(transition.direction);
    setNavDrift(next === "nowPlaying" ? MOTION_DRIFT.l : MOTION_DRIFT.m);
    if (next === "quickplay") setQuickplayEntrance(false);
    pageRef.current = next;
    setPage(next);
  }

  function clearCollectionSearch() {
    collection.patch({ query: "", searchMode: "browse", filter: "all" });
  }

  function setCollectionSearchQuery(value: string) {
    collection.setQuery(value);
  }

  function focusCollectionSearch() {
    if (pageRef.current === "collection") {
      window.requestAnimationFrame(() => searchInputRef.current?.focus());
      return;
    }
    focusSearchPendingRef.current = true;
    requestNavigation("collection");
  }

  function navigatePage(nextPage: "quickplay" | "collection" | "podcasts" | "settings", animate = true) {
    requestNavigation(nextPage, true, animate);
  }

  function navigateCollection(nextView: ViewMode) {
    collection.openIndex(nextView);
    requestNavigation("collection");
  }

  function openCollectionEntity(entity: CollectionEntityRef) {
    const focus = document.activeElement?.closest<HTMLElement>("[data-collection-focus]")?.dataset.collectionFocus;
    const scrolls = page === "quickplay" ? captureQuickplay(workspaceRef.current) : undefined;
    collection.open(entity, page === "collection" ? undefined : { page, focus, scrolls });
    requestNavigation("collection");
  }

  function travelCollection(direction: 1 | -1, animate = true) {
    const origin = collection.travel(direction, animate);
    if (origin) {
      pendingReturn.current = origin;
      requestNavigation(origin.page, false, animate);
    }
  }

  useEffect(() => {
    function handleCollectionSearchKeys(event: KeyboardEvent) {
      if (!shortcutsEnabled) return;
      if (event.isComposing || event.defaultPrevented) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      if (contextMenu || infoTarget || addToPlaylistTarget || playlistDialog || smartPlaylistDialog) return;
      if (page === "collection" && event.altKey && ["ArrowLeft", "ArrowRight"].includes(event.key)) {
        event.preventDefault();
        travelCollection(event.key === "ArrowLeft" ? -1 : 1);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        if (page === "podcasts") return;
        event.preventDefault();
        focusCollectionSearch();
        return;
      }

      if (event.key !== "Escape" || page !== "collection") return;
      if (contextMenu || infoTarget || addToPlaylistTarget || playlistDialog || smartPlaylistDialog) return;

      if (resolveSearchSurface(query, searchMode) === "results") {
        event.preventDefault();
        clearCollectionSearch();
        return;
      }

      if (query.trim().length > 0 && searchMode === "browse") {
        event.preventDefault();
        collection.patch({ searchMode: "results" });
      }
    }

    window.addEventListener("keydown", handleCollectionSearchKeys, true);
    return () => window.removeEventListener("keydown", handleCollectionSearchKeys, true);
  }, [addToPlaylistTarget, contextMenu, infoTarget, page, playlistDialog, query, searchMode, smartPlaylistDialog, shortcutsEnabled]);

  function openNowPlaying() {
    const { activePodcastEpisode, activeTrack } = nowPlayingTargetsRef.current;
    if (!activePodcastEpisode && !activeTrack) return;
    if (pageRef.current !== "nowPlaying") {
      previousPageRef.current = pageRef.current;
      stageOrigin.current = pageRef.current === "quickplay" ? captureQuickplay(workspaceRef.current) : undefined;
      const active = document.activeElement;
      const trigger = active?.closest<HTMLElement>("[data-now-playing-trigger],[data-collection-focus]");
      const attribute = trigger?.hasAttribute("data-now-playing-trigger") ? "data-now-playing-trigger" : "data-collection-focus";
      nowPlayingFocus.current = trigger ? { attribute, value: trigger.getAttribute(attribute)!, keyboard: active?.matches(":focus-visible") ?? false } : null;
      pendingNowPlayingFocus.current = nowPlayingFocus.current?.keyboard ? "stage" : null;
    }
    requestNavigation("nowPlaying");
  }

  function returnFromNowPlaying() {
    if (previousPageRef.current === "quickplay" && stageOrigin.current) {
      pendingReturn.current = { page: "quickplay", scrolls: stageOrigin.current };
    }
    pendingNowPlayingFocus.current = nowPlayingFocus.current ? "origin" : null;
    requestNavigation(previousPageRef.current);
  }

  // In-process view state only. No track objects, paths or rendered media.
  function snapshotScene(beat?: BeatSnapshot) {
    const page = pageRef.current;
    if (page !== "quickplay" && page !== "collection" && page !== "nowPlaying") return null;
    const stage = document.querySelector<HTMLElement>(".now-playing-stage");
    const scene: TrayScene = {
      beat,
      releasedAt: Date.now(),
      amll: snapshotAmllLookup(),
      page, previous: previousPageRef.current, origin: nowPlayingFocus.current,
      collection: collection.snapshot(),
      quickplay: page === "quickplay" ? {
        page,
        focus: document.activeElement?.closest<HTMLElement>("[data-collection-focus]")?.dataset.collectionFocus,
        scrolls: captureQuickplay(workspaceRef.current),
      } : page === "nowPlaying" && stageOrigin.current ? { page: "quickplay", scrolls: stageOrigin.current } : undefined,
      stage: stage ? { lyrics: stage.classList.contains("lyrics-mode"), queueVisible: stage.dataset.queueVisible === "true" } : undefined,
    };
    return JSON.stringify(scene);
  }

  function resumeScene(value: string) {
    try {
      const scene = JSON.parse(value) as TrayScene;
      if (!["quickplay", "collection", "nowPlaying"].includes(scene.page)) return;
      previousRelease.current = Number.isFinite(scene.releasedAt) ? scene.releasedAt : null;
      collection.resume(scene.collection);
      resumeAmllLookup(scene.amll);
      previousPageRef.current = scene.previous;
      nowPlayingFocus.current = scene.origin;
      resumedStage.current = scene.stage;
      stageOrigin.current = scene.page === "nowPlaying" ? scene.quickplay?.scrolls : undefined;
      pendingReturn.current = scene.page === "quickplay" ? scene.quickplay : undefined;
      setQuickplayEntrance(false);
      setNavigationRevision(revision => revision + 1);
      requestNavigation(scene.page, false, false);
      return scene.beat;
    } catch {
      // A view that cannot be restored must never interrupt the live device.
    }
  }

  return {
    query,
    searchMode,
    searchInputRef,
    view,
    collection,
    selectedPlaylistId,
    setSelectedPlaylistId: collection.setPlaylistId,
    openCollectionEntity,
    travelCollection,
    page,
    workspaceRef,
    navDir,
    navDrift,
    navigationAnimated,
    quickplayEntrance,
    previousPageRef,
    snapshotScene,
    previousRelease,
    resumeScene,
    resumedStage: resumedStage.current,
    nowPlayingBackLabel: pageReturnLabels[previousPageRef.current],
    returnFromNowPlaying,
    requestNavigation,
    clearCollectionSearch,
    setCollectionSearchQuery,
    navigatePage,
    navigateCollection,
    openNowPlaying,
  };
}
