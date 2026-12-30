import { recordDiagnostic } from "../utils/diagnostics";
import { useEffect, useRef } from "react";
import { invoke } from "../app/viewRequests.js";
import { VISUALIZER_SAMPLE_COUNT } from "../constants";
import { BeatGridCache } from "../utils/beatCache";
import {
  createIdleBeatFrame,
  RealtimeBeatAnalyzer,
  type BeatFrame,
  type BeatGrid,
} from "../utils/beatAnalysis";
import { AudioVisualizerAnalyzer, createSilentVisualizerFrame } from "../utils/visualizer";
import { isDocumentVisible, isVisualizerSurfaceActive, publishGlowFrame, publishVisualizerFrame, WINDOW_VISIBILITY_EVENT } from "../utils/visualizerBus";
import { useReducedMotion } from "../motion/useReducedMotion";
import type { NativePlayback } from "./nativePlayback";
import type { ActivePlayback } from "./usePlaybackControls";
import type { Track } from "../types";
import { createPodcastAudioEnhancement, type PodcastAudioOptions } from "./podcastAudioEnhancement";
import { createZuneGlowBands, EMPTY_GLOW_BANDS, GLOW_FFT_SIZE } from "../utils/zuneSpectrumGlow";

export type AudioEngineHandle = {
  beatCache: Pick<BeatGridCache, "snapshot" | "restore">;
  resumeAudioGraph: () => Promise<void>;
  preAnalyzeBeatGrid: (track: Track) => Promise<void>;
  publishIdleBeatFrame: () => void;
  publishPodcastVisualizerReset: () => void;
  visualizerUnavailableRef: React.MutableRefObject<boolean>;
  realtimeBeatRef: React.MutableRefObject<RealtimeBeatAnalyzer | null>;
  offlineBeatGridRef: React.MutableRefObject<BeatGrid | null>;
  beatFrameRef: React.MutableRefObject<BeatFrame>;
  cancelBeatAnalysis: () => void;
};

type UseAudioEngineParams = {
  audioRef: React.RefObject<HTMLAudioElement | null>;
  nativeRef?: React.RefObject<NativePlayback | null>;
  volume: number;
  progress: number;
  isPlaying: boolean;
  activePlayback: ActivePlayback;
  activePlaybackSourceKey: string | null;
  activeTrackId: string | null;
  visualizerVisible: boolean;
  nativeSpectrum?: "full" | "stereo";
  podcastAudio?: { rate: number; normalize: boolean; trim: boolean };
  onEnhancementError?: () => void;
};

export function useAudioEngine({
  audioRef,
  nativeRef,
  volume,
  progress,
  isPlaying,
  activePlayback,
  activePlaybackSourceKey,
  activeTrackId,
  visualizerVisible,
  nativeSpectrum = "full",
  podcastAudio,
  onEnhancementError,
}: UseAudioEngineParams): AudioEngineHandle {
  const reducedMotion = useReducedMotion();
  const audible = isPlaying && volume > 0;
  const audioContextRef = useRef<AudioContext | null>(null);
  const audioResumeRef = useRef<Promise<void> | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const audioSourceRef = useRef<MediaElementAudioSourceNode | null>(null);
  const outputGainRef = useRef<GainNode | null>(null);
  const stereoSpectrumRef = useRef<{ input: GainNode; splitter: ChannelSplitterNode; left: AnalyserNode; right: AnalyserNode } | null>(null);
  const stereoUnavailableRef = useRef(false);
  const visualizerFrameRef = useRef<number | null>(null);
  const visualizerUnavailableRef = useRef(false);
  const beatFrameRef = useRef<BeatFrame>(createIdleBeatFrame());
  const realtimeBeatRef = useRef<RealtimeBeatAnalyzer | null>(null);
  const offlineBeatGridRef = useRef<BeatGrid | null>(null);
  const beatGridCacheRef = useRef<BeatGridCache | null>(null);
  const beatCache = beatGridCacheRef.current ??= new BeatGridCache();
  const beatAnalysisRequestRef = useRef(0);
  const beatWorkerRef = useRef<Worker | null>(null);
  const finishWorkerRef = useRef<(() => void) | null>(null);
  const nativeCancellationRef = useRef<Promise<unknown>>(Promise.resolve());
  const activeTrackRef = useRef(activeTrackId);
  const enhancementRef = useRef<ReturnType<typeof createPodcastAudioEnhancement> | null>(null);
  const enhancementOptionsRef = useRef<PodcastAudioOptions>({ source: null, podcast: false, rate: 1, normalize: false, trim: false, volume });
  enhancementOptionsRef.current = { source: activePlaybackSourceKey, podcast: activePlayback?.kind === "podcast", rate: podcastAudio?.rate ?? 1, normalize: podcastAudio?.normalize ?? false, trim: podcastAudio?.trim ?? false, volume };
  const enhancementErrorRef = useRef(onEnhancementError); enhancementErrorRef.current = onEnhancementError;
  useEffect(() => {
    if (enhancementOptionsRef.current.podcast && (podcastAudio?.normalize || podcastAudio?.trim)) {
      ensureAudioGraph();
      if (audioRef.current && !audioRef.current.paused) void resumeAudioGraph();
    }
    enhancementRef.current?.update(enhancementOptionsRef.current);
  }, [activePlaybackSourceKey, activePlayback?.kind, podcastAudio?.rate, podcastAudio?.normalize, podcastAudio?.trim, volume]);
  useEffect(() => () => { enhancementRef.current?.dispose(); enhancementRef.current = null; }, []);
  activeTrackRef.current = activeTrackId;
  useEffect(() => () => cancelBeatAnalysis(), []);
  useEffect(() => () => {
    const graph = stereoSpectrumRef.current;
    if (!graph) return;
    audioSourceRef.current?.disconnect(graph.input);
    graph.input.disconnect(); graph.splitter.disconnect(); graph.left.disconnect(); graph.right.disconnect();
    stereoSpectrumRef.current = null;
  }, []);

  useEffect(() => {
    if (audioRef.current) audioRef.current.volume = volume;
    nativeRef?.current?.setVolume(volume);
  }, [volume, nativeRef, activePlaybackSourceKey]);

  useEffect(() => {
    const context = audioContextRef.current;
    if (!nativeRef?.current || context?.state !== "running" || !context.suspend) return;
    // A previous podcast/fallback must not leave a second audio device active.
    void context.suspend().then(() => {
      if (!nativeRef.current && !audioRef.current?.paused) return context.resume();
    }).catch(() => {});
  }, [activePlaybackSourceKey, nativeRef]);

  useEffect(() => {
    if (!isPlaying || activePlayback?.kind !== "music") return;
    const returned = () => {
      // Resume only an existing music graph. Media play and podcast sleep intent
      // remain owned by transport; focus must never call audio.play().
      if (!nativeRef?.current && isDocumentVisible() && audioRef.current && !audioRef.current.paused
        && audioContextRef.current?.state === "suspended") void resumeAudioGraph();
    };
    window.addEventListener("focus", returned);
    window.addEventListener("pageshow", returned);
    document.addEventListener("visibilitychange", returned);
    document.addEventListener(WINDOW_VISIBILITY_EVENT, returned);
    return () => {
      window.removeEventListener("focus", returned);
      window.removeEventListener("pageshow", returned);
      document.removeEventListener("visibilitychange", returned);
      document.removeEventListener(WINDOW_VISIBILITY_EVENT, returned);
    };
  }, [activePlayback?.kind, isPlaying, audioRef, nativeRef]);

  useEffect(() => {
    let stopNative: (() => void) | undefined;
    const stopLoop = () => {
      stopNative?.();
      stopNative = undefined;
      if (visualizerFrameRef.current) {
        cancelAnimationFrame(visualizerFrameRef.current);
        visualizerFrameRef.current = null;
      }
    };

    const syncLoop = () => {
      const shouldRun = isVisualizerSurfaceActive(audible && !reducedMotion, visualizerVisible)
        && activePlayback?.kind === "music";
      if (!shouldRun) {
        stopLoop();
        beatFrameRef.current = createIdleBeatFrame();
        if (activePlayback?.kind === "podcast") publishPodcastVisualizerReset();
        else publishIdleBeatFrame();
        return;
      }
      if (!visualizerFrameRef.current && !stopNative) stopNative = startVisualizer();
    };

    syncLoop();
    const onVisibility = () => syncLoop();
    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener(WINDOW_VISIBILITY_EVENT, onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener(WINDOW_VISIBILITY_EVENT, onVisibility);
      stopLoop();
    };
  }, [activePlaybackSourceKey, audible, activePlayback?.kind, visualizerVisible, nativeSpectrum, reducedMotion]);

  function ensureAudioGraph() {
    if (visualizerUnavailableRef.current) return;

    const audio = audioRef.current;
    if (!audio) return;

    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) {
      visualizerUnavailableRef.current = true;
      return;
    }

    try {
      if (!audioContextRef.current) {
        audioContextRef.current = new AudioContextClass();
      }

      if (!analyserRef.current) {
        const analyser = audioContextRef.current.createAnalyser();
        analyser.fftSize = 4096;
        analyser.smoothingTimeConstant = 0.35;
        // Leave headroom for mastered rock/pop; the default -30 dB ceiling
        // flattened their bass bins and hid changes within loud sections.
        analyser.maxDecibels = -12;
        analyserRef.current = analyser;
      }

      if (!audioSourceRef.current) {
        audioSourceRef.current = audioContextRef.current.createMediaElementSource(audio);
        audioSourceRef.current.connect(analyserRef.current);
      }

      if (!outputGainRef.current) {
        const outputGain = audioContextRef.current.createGain();
        outputGain.gain.value = 1;
        analyserRef.current.connect(outputGain);
        outputGain.connect(audioContextRef.current.destination);
        outputGainRef.current = outputGain;
      }

      if (!enhancementRef.current && enhancementOptionsRef.current.podcast && (enhancementOptionsRef.current.normalize || enhancementOptionsRef.current.trim)) {
        enhancementRef.current = createPodcastAudioEnhancement(audio, audioContextRef.current, analyserRef.current, outputGainRef.current, () => {
          recordDiagnostic({ domain: "podcast", event: "audio_enhancement", outcome: "error" });
          enhancementErrorRef.current?.();
        });
        enhancementRef.current.update(enhancementOptionsRef.current);
      }

    } catch (error) {
      console.warn("Audio visualizer disabled", error);
      visualizerUnavailableRef.current = true;
    }
  }

  async function resumeAudioGraph() {
    if (nativeRef?.current || !audioRef.current || visualizerUnavailableRef.current) return;

    ensureAudioGraph();
    if (audioResumeRef.current) return audioResumeRef.current;
    const context = audioContextRef.current;
    if (context?.state !== "suspended") return;
    const pending = Promise.resolve().then(async () => {
      if (nativeRef?.current) return;
      await context.resume();
      // Ownership can switch while the browser's resume promise is pending.
      // Do not leave a second device running after native music takes over.
      if (nativeRef?.current && audioContextRef.current?.state === "running" && context.suspend) {
        await context.suspend();
        if (!nativeRef.current && !audioRef.current?.paused) await context.resume();
      }
    }).catch(() => {
      recordDiagnostic({ domain: enhancementOptionsRef.current.podcast ? "podcast" : "music", event: "audio_graph_resume", outcome: "error" });
    }).finally(() => {
      if (audioResumeRef.current === pending) audioResumeRef.current = null;
    });
    audioResumeRef.current = pending;
    return pending;
  }

  function cancelBeatAnalysis() {
    beatAnalysisRequestRef.current += 1;
    beatWorkerRef.current?.terminate();
    beatWorkerRef.current = null;
    finishWorkerRef.current?.();
    finishWorkerRef.current = null;
    nativeCancellationRef.current = invoke("music_cancel_beat_window").catch(() => undefined);
  }

  function ensureStereoSpectrum() {
    if (stereoSpectrumRef.current || stereoUnavailableRef.current || !audioContextRef.current || !audioSourceRef.current) return;
    const context = audioContextRef.current;
    let input: GainNode | null = null, splitter: ChannelSplitterNode | null = null;
    let left: AnalyserNode | null = null, right: AnalyserNode | null = null;
    try {
      input = context.createGain();
      // Speaker upmix duplicates mono into both sides; stereo retains separation.
      input.channelCount = 2; input.channelCountMode = "explicit"; input.channelInterpretation = "speakers";
      splitter = context.createChannelSplitter(2);
      left = context.createAnalyser(); right = context.createAnalyser();
      for (const analyser of [left, right]) {
        analyser.fftSize = GLOW_FFT_SIZE; analyser.smoothingTimeConstant = 0.35;
        analyser.minDecibels = -100; analyser.maxDecibels = -12;
      }
      input.connect(splitter); splitter.connect(left, 0); splitter.connect(right, 1);
      // This read-only branch has no destination connection or playback gain.
      audioSourceRef.current.connect(input);
      stereoSpectrumRef.current = { input, splitter, left, right };
    } catch {
      input?.disconnect?.(); splitter?.disconnect?.(); left?.disconnect?.(); right?.disconnect?.();
      stereoUnavailableRef.current = true;
      recordDiagnostic({ domain: "visualizer", event: "stereo_spectrum", outcome: "error" });
    }
  }

  async function preAnalyzeBeatGrid(track: Track) {
    const requestId = ++beatAnalysisRequestRef.current;
    const started = performance.now();
    try {
      await nativeCancellationRef.current;
      if (requestId !== beatAnalysisRequestRef.current) return;
      const cached = beatCache.get(track.id);
      const bytes = await invoke<ArrayBuffer>("music_decode_beat_window", {
        trackId: track.id, knownVersion: cached?.version,
      });
      if (requestId !== beatAnalysisRequestRef.current) return;
      const version = Array.from(new Uint8Array(bytes, 8, 16));
      let grid: BeatGrid | null;
      if (bytes.byteLength === 24) {
        if (!cached || !cached.version.every((value, i) => version[i] === value)) throw new Error("节拍缓存已失效");
        grid = cached.grid;
      } else {
        const worker = new Worker(new URL("../workers/beatAnalysis.worker.ts", import.meta.url), { type: "module" });
        beatWorkerRef.current = worker;
        grid = await new Promise<BeatGrid | null>((resolve, reject) => {
          finishWorkerRef.current = () => resolve(null);
          worker.onmessage = (event) => event.data.error ? reject(new Error("节拍计算失败")) : resolve(event.data.grid);
          worker.onerror = () => reject(new Error("节拍计算任务失败"));
          worker.postMessage(bytes, [bytes]);
        });
        if (requestId !== beatAnalysisRequestRef.current) return;
        worker.terminate();
        beatWorkerRef.current = null;
        finishWorkerRef.current = null;
      }
      beatCache.remember(track.id, { version, grid });
      if (activeTrackRef.current === track.id) offlineBeatGridRef.current = grid;
      recordDiagnostic({ domain: "visualizer", event: "beat_analysis", outcome: "ok", elapsedMs: performance.now() - started });
    } catch {
      if (requestId !== beatAnalysisRequestRef.current) return;
      beatWorkerRef.current?.terminate();
      beatWorkerRef.current = null;
      finishWorkerRef.current = null;
      offlineBeatGridRef.current = null;
      // Playback remains on the realtime analyzer; failed requests may retry.
      recordDiagnostic({ domain: "visualizer", event: "beat_analysis", outcome: "error", elapsedMs: performance.now() - started });
    }
  }

  // Clear the previous source's energy as well as its beat timing.
  function publishIdleBeatFrame() {
    publishVisualizerFrame({
      glowBands: EMPTY_GLOW_BANDS,
      sourceKey: activePlaybackSourceKey,
      ...createSilentVisualizerFrame(VISUALIZER_SAMPLE_COUNT),
      beatPulse: 0,
      beatPhase: 0,
      onsetStrength: 0,
      beatConfidence: 0,
    });
  }

  function publishPodcastVisualizerReset() {
    publishVisualizerFrame({
      glowBands: EMPTY_GLOW_BANDS,
      sourceKey: activePlaybackSourceKey,
      ...createSilentVisualizerFrame(VISUALIZER_SAMPLE_COUNT),
      beatPulse: 0,
      beatPhase: 0,
      onsetStrength: 0,
      beatConfidence: 0,
    });
  }

  function startVisualizer() {
    const visualizer = new AudioVisualizerAnalyzer();
    function publish(
      frequency: Uint8Array,
      pcm: Uint8Array | number,
      rate: number | undefined,
      position: number,
      glowBands: readonly number[],
    ) {
      const fftSize = frequency.length * 2;
      const frame = visualizer.sample(position, frequency, pcm, VISUALIZER_SAMPLE_COUNT, rate, fftSize);
      if (!realtimeBeatRef.current) realtimeBeatRef.current = new RealtimeBeatAnalyzer();
      const beat = realtimeBeatRef.current.update(frequency, pcm, position, rate, fftSize, offlineBeatGridRef.current);
      beatFrameRef.current = beat;
      publishVisualizerFrame({
        glowBands,
        sourceKey: activePlaybackSourceKey,
        get samples() { return frame.samples; },
        get transients() { return frame.transients; },
        energy: frame.energy,
        bass: frame.bass,
        texture: frame.texture,
        beatPulse: beat.beatPulse * Math.min(1, frame.onsetStrength * 2),
        beatPhase: beat.beatPhase,
        onsetStrength: frame.onsetStrength,
        beatConfidence: beat.confidence,
      });
    }

    const native = nativeRef?.current;
    if (native) {
      let stopped = false, pending = false;
      const glowOnly = nativeSpectrum === "stereo";
      if (glowOnly) {
        beatFrameRef.current = createIdleBeatFrame();
        publishIdleBeatFrame();
      }
      native.analyze(true, glowOnly);
      const active = () => !stopped && nativeRef?.current === native && isDocumentVisible();
      const sample = () => {
        if (!active()) return;
        visualizerFrameRef.current = requestAnimationFrame(sample);
        if (pending) return;
        pending = true;
        void native.spectrum().then(data => {
          if (!active()) return;
          if (!data) { publishIdleBeatFrame(); return; }
          const glow = createZuneGlowBands(data.left, data.right, data.leftRms, data.rightRms);
          if (data.mono) publish(data.mono, data.monoRms, data.rate, data.position, glow);
          else publishGlowFrame(activePlaybackSourceKey, glow);
        }, () => {
          if (active()) publishIdleBeatFrame();
        }).finally(() => { pending = false; });
      };
      sample();
      return () => {
        stopped = true;
        native.analyze(false);
      };
    }

    void resumeAudioGraph();
    ensureStereoSpectrum();
    const frequencyData = new Uint8Array(analyserRef.current?.frequencyBinCount ?? 512);
    const timeData = new Uint8Array(analyserRef.current?.fftSize ?? 1024);
    const leftFrequency = new Uint8Array(GLOW_FFT_SIZE / 2), rightFrequency = new Uint8Array(GLOW_FFT_SIZE / 2);
    const leftPcm = new Uint8Array(GLOW_FFT_SIZE), rightPcm = new Uint8Array(GLOW_FFT_SIZE);
    const sample = () => {
      if (!isDocumentVisible() || !isPlaying) {
        visualizerFrameRef.current = null;
        publishIdleBeatFrame();
        return;
      }
      const analyser = analyserRef.current;

      let glowBands: readonly number[] = EMPTY_GLOW_BANDS;

      if (analyser && !visualizerUnavailableRef.current) {
        analyser.getByteFrequencyData(frequencyData);
        analyser.getByteTimeDomainData(timeData);
        const stereo = stereoSpectrumRef.current;
        if (stereo) {
          stereo.left.getByteFrequencyData(leftFrequency); stereo.right.getByteFrequencyData(rightFrequency);
          stereo.left.getByteTimeDomainData(leftPcm); stereo.right.getByteTimeDomainData(rightPcm);
          glowBands = createZuneGlowBands(leftFrequency, rightFrequency, leftPcm, rightPcm);
        } else {
          // Older/failed audio graphs retain a truthful mono visualization.
          glowBands = createZuneGlowBands(frequencyData, frequencyData, timeData, timeData);
        }
        publish(frequencyData, timeData, audioContextRef.current?.sampleRate, audioRef.current?.currentTime ?? progress, glowBands);
      } else {
        publishIdleBeatFrame();
      }
      visualizerFrameRef.current = requestAnimationFrame(sample);
    };

    sample();
  }

  return {
    beatCache,
    resumeAudioGraph,
    preAnalyzeBeatGrid,
    publishIdleBeatFrame,
    publishPodcastVisualizerReset,
    visualizerUnavailableRef,
    realtimeBeatRef,
    offlineBeatGridRef,
    beatFrameRef,
    cancelBeatAnalysis,
  };
}
