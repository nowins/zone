# Real digital audio QA (Phase 3 preparation)

This test-only utility is **not a product audio acceptance result**. The capture executable has been built and its non-capture argument checks tested; no actual audio device, process-loopback activation, playback, GUI or system settings were used during preparation. The analysis self-test operates on generated non-musical PCM and declared packet metadata only. Live acceptance is a later, separately coordinated native runner test with an isolated Zone profile and controlled synthetic signals.

## Source and capture boundary

- Based on Microsoft's [Application Loopback sample](https://learn.microsoft.com/en-us/samples/microsoft/windows-classic-samples/applicationloopbackaudio-sample/), [`Samples/ApplicationLoopback/cpp`](https://github.com/microsoft/Windows-classic-samples/tree/0b4e48a88ba446f3d87c5f7df12b33a74899a1e1/Samples/ApplicationLoopback/cpp), pinned `0b4e48a88ba446f3d87c5f7df12b33a74899a1e1`. The upstream `LoopbackCapture.cpp` SHA256 is `b7d5bda46d4025b134c5ba918df047382086ff02ccdc28160cac451146fd8334`; its MIT license is preserved in [MICROSOFT-LICENSE.txt](MICROSOFT-LICENSE.txt) (SHA256 `3645a237b872306e4955bc2ce75783537bd7123bcb57332f8819e4cfbcf50b45`). Reuses the sample's process-activation structure, agile WRL completion callback and event-driven GetBuffer flow. Uses only Windows SDK/WRL and ordinary C++ instead of importing WIL, Media Foundation queues or the sample's unconditional WAV writer. See [activation API](https://learn.microsoft.com/en-us/windows/win32/api/mmdeviceapi/nf-mmdeviceapi-activateaudiointerfaceasync), [process parameters](https://learn.microsoft.com/en-us/windows/win32/api/audioclientactivationparams/ns-audioclientactivationparams-audioclient_process_loopback_params), [GetBuffer](https://learn.microsoft.com/en-us/windows/win32/api/audioclient/nf-audioclient-iaudiocaptureclient-getbuffer) and [buffer flags](https://learn.microsoft.com/en-us/windows/win32/api/audioclient/ne-audioclient-_audclnt_bufferflags). Microsoft's console sample supports the process-loopback API from Windows build 20348; this adapted console path still needs live verification.
- The executable hardcodes `PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE`. There is no exclude-tree, system loopback, microphone, endpoint selection, render client, volume control or device configuration. It accepts only an absolute `zone-player.exe` path, exact CI identity embedded in that executable, its exact SHA256, positive target PID, and (capture mode) the previously verified full creation FILETIME. The executable's read guard and target process handle are retained, the target must remain alive, and unexpected target descendants (other than the expected installed WebView2 process image) refuse capture. The adapter additionally requires the native runner's actual private `webview-profile` and validates its private browser root before and after capture. If browser audio is produced outside this target tree it cannot be attributed by this tool; that gate must remain unverified, never expand the capture scope. The descendant audit is a periodic snapshot, not an OS guarantee that transient children never exist; run only controlled isolated application actions. A failed audit or target exit invalidates the evidence.
- Capture is explicit `s16le` or `f32le`, two channels, 44.1 kHz shared mode and bounded duration 100–120000 ms. No silent fallback if float32 or the process device fails. Format support, absolute latency, gain and actual process isolation have not been verified. Digital 44.1 kHz loopback cannot certify 96 kHz/24-bit source precision or physical audio quality. Longer tests need bounded segment/rolling evidence rather than long raw streams.
- `Capture` writes only new files, no overwrite: raw interleaved `.pcm`, `.packets.csv` with sample offset, frame count, device frames, QPC **100ns** time and flags, `.capture.json` only on successful finish. `SILENT` packets are exact known zero signal for the declared frames; no zeros fabricated for missing packets. `DATA_DISCONTINUITY`, `TIMESTAMP_ERROR`, unknown flags, noncontiguous packet extents/device clock or invalid PCM disqualify capture. The wrapper adds `.owner-start.json`/`.owner-end.json`, private tree audit, tool and evidence SHA256. Analyzer refuses actual-process inputs without a successful matching owner receipt and evidence hashes. Raw data alone is not acceptance.

## Build and offline oracle (no sound)

From Zone checkout root, with Visual Studio/MSVC, Windows SDK 10.0.26100.0, Python with NumPy/SciPy, and project's existing Node environment:

```powershell
& .\tests\native\audio\build-capture.ps1
node --check .\tests\native\audio\capture-owned.mjs
& .\tests\native\audio\verify-descendant-refusal.ps1
$env:OPENBLAS_NUM_THREADS='1'; $env:OMP_NUM_THREADS='1'; $env:MKL_NUM_THREADS='1'
python .\tests\native\audio\analyze.py self-test .\.tmp\real-audio\injected-check
```

The verify-only descendant regression uses a short-lived dummy executable and
child under a fresh local QA directory. It must reject the unexpected image
and report the exact offending PID, parent PID, creation time and image path.
It never activates an audio client, starts a Zone release build, or inspects
unrelated process command lines. An unexpected real target descendant remains
an authorization failure, not grounds for expanding the capture whitelist.

The live calibration requests EdgeDriver's documented
[`excludeSwitches`](https://learn.microsoft.com/en-us/microsoft-edge/webdriver/capabilities-edge-options)
for one browser-only flag, `enable-logging`, after an exact CI process was
refused for a `conhost.exe` descendant. This is a hypothesis to verify
against actual driver logs and the same strict process-tree audit; it does
not permit any console host or any additional capture target.

The first authorized live native capture on 2026-12-30 preserved the
original failed full-capture verdict. It completed the isolated transport
journey and captured the expected signal, but the process-loopback API
returned zero device positions for all 3,391 packets. Four QPC gaps
totalling 76.1361 ms were also observed at control boundaries. The generic
[GetBuffer reference](https://learn.microsoft.com/en-us/windows/win32/api/audioclient/nf-audioclient-iaudiocaptureclient-getbuffer)
describes the device frame position; the same all-zero behavior for process
loopback was independently reproduced in
[Microsoft's ApplicationLoopback sample issue #319](https://github.com/microsoft/Windows-classic-samples/issues/319).
That report is an observation, not an API guarantee. The original packet
and journey checks remain unchanged. `clock_interiors.py` produces a
separate diagnostic only for individually continuous, source-matched
interiors, after preserving strict invalidity and re-verifying ownership
and evidence hashes. Do not use it to claim full continuity or product
acceptance. The offline QPC/PCM fixtures explicitly exercise complete
packet loss, repeated packets, timestamp jumps, invalid extents and
timestamp quantization; repeated PCM with a normal QPC is a negative
example of why clock checks alone cannot prove payload continuity.

The next bounded live run preserves four independent capture outcomes.
A complete, ownership-verified capture that fails analysis does not
prevent collecting the other intended independent captures, but an
ownership, user-activity, resource, capture or actual transport failure
stops the run. All four must still pass the original strict journey checks
for an overall calibration pass. Separate per-run diagnostics are emitted
alongside the immutable timeline and strict verdict. The first native
capture has an additional six-second steady-play interval within the
same original 34-second bound; it is not another app, capture, endpoint or
volume change.

The later bounded batch completed native repeat 0 including the steady
interval, then safely stopped at native repeat 1 when the separate
synthetic SoundPlayer failed before its start event. Reproducing only the
hash-and-load path (never `PlaySync`) in the same Windows PowerShell
launcher showed that `Get-FileHash` was unavailable. The fixture now hashes
and loads the same bounded, read-locked stream through .NET, without any
PowerShell module or machine settings changes. The wrong-hash control still
rejects before loading. The runner retains the first failure and external
stderr so a later timeout cannot mask it. The external-playback control is
not yet validated live; verify-only success must not be presented as such.

The self-test requires a new directory and preserves an independent WAV reference plus synthetic capture PCM/packet metadata and JSON results. No music recordings. Actual offline fault injections exercised: float/int baseline, 10/30 ms known zero output, deleted 20 ms, duplicated 30 ms, channel swap, high-amplitude impulse, 180 ppm timing drift, three packet-integrity faults. Actual 44.1 kHz results in the initial development run: float base residual zero, int16 max error 1.5368e-5; zeros measured 8.98/28.93 ms (about one 1-ms analysis bin difference); sample shifts exactly -882/+1323 frames; swap detected; maximum impulse residual 0.911; 180 ppm injected drift measured 180.56 ppm. Packet flags/device clock defects invalidated the capture independently. This proves the synthetic oracle, not Zone audio fidelity. Local 120-ms correlation windows can suggest a gap's location only approximately (the known injected drop/duplication extent is found exactly; boundary timestamp was off up to ~60ms). Establish real repeatability/measurement tolerance before assigning a formal product threshold or claiming zero lost frames. Longer reference rates must be matched explicitly, not silently resampled in analysis.

## Later authorized live runner use (not executed yet)

Reuse `tests/run-native-artifact.mjs`, manifest and exact `ownedProcesses()` PID. The target must already be a controlled isolated instance opened by the existing runner, with its actual `webview-profile` directory. Do not point this utility at an ordinary Zone instance, another user-owned app, or unverified PID. Use only the adapter (which adds profile/private-root validation); the raw binary `verify`/`capture` commands alone are development primitives, not a complete ownership gate.

```js
import { inspectOwnedTarget, startOwnedCapture } from './native/audio/capture-owned.mjs';
const [pid] = ownedProcesses(); // existing runner already enforces exactly one
const owner = await inspectOwnedTarget({ manifestPath, pid, profilePath: join(report, 'webview-profile') });
const capture = await startOwnedCapture({ manifestPath, pid, creationFileTime: owner.creationFileTime,
  profilePath: join(report, 'webview-profile'), outputPrefix: join(report, 'native-audio-control'),
  sampleFormat: 'f32le', durationMs: 10000 });
// Execute the agreed fixture's actual playback actions via the existing runner.
// Hook existing user-activity/resource guard to capture.cancel() if needed.
await capture.done; // complete only when exact target identity and evidence are validated
```

Equivalent explicit inspect/capture CLI for an already owned isolated test instance:

```text
node tests/native/audio/capture-owned.mjs inspect MANIFEST PID PRIVATE_PROFILE
node tests/native/audio/capture-owned.mjs capture MANIFEST PID PRIVATE_PROFILE CREATION_FILETIME f32le DURATION_MS OUTPUT_PREFIX
python tests/native/audio/analyze.py compare INDEPENDENT_REFERENCE.wav OUTPUT_PREFIX
```

Do not change OS volume, default endpoint, drivers, audio services, or hardware. The native runner controls only fixture app volume and existing resource/input guards; if a test is interrupted, `capture.cancel()` stops this helper only. The first eventual real gate must be independent target versus non-target synthetic signal isolation, both native and HTML compatibility output and paused silence, repeated on the actual process capture to establish error/latency. If unsuccessful, retain the failed evidence and stop; no system capture alternative is authorized.

## First live calibration runner

The test-only `--real-audio-calibration` scenario reuses the native artifact runner's isolated CI profile, exact release identity, WebDriver, actual library scan, offline generated-fixture bookmark, queue and normal close. No new product IPC is used, no production code is changed. It names four 40s nonrepeating, independent-channel PCM16 signals (2ch native and 4ch compatible WAV, with silent extra channels). The independent stereo references and the 7s non-target noise source are generated outside the scanned media folder. The target starts with app volume 0.04 and maximum source peak 0.12; the independent outside fixture has baked peak <=0.006 (approximately -44.4 dBFS) and is started in a separately spawned SoundPlayer process, never captured. That process only plays the hashed, generated synthetic WAV. It remains outside the captured Zone process tree. Its PlaySync start/finish and bounded duration are recorded; no claim is made that this proves physical output.

The live test is **not to be run unattended on an in-use desktop**. Before an authorized, quiet dedicated window, confirm the GPU/CPU resources, D free >=145 GiB and available RAM >=18 GiB, existing private CI manifest has not been used before (APPDATA/LOCALAPPDATA identity must be absent), and exact existing isolated release build + installed matched driver are supplied. Preserve system and endpoint volume/mute; do not unmute them for capture. Any unexpected failure, physical user input (via GetLastInputInfo), unavailable capture target ownership, <12 GiB memory, unknown packet/clock/format behavior or tool failure invalidates capture; helper is canceled and native runner closes only the verified private app. GetLastInputInfo sees only the current session; it is not a global activity detector. Keep the operator's separate resource and desktop guard during the single run. Do **not** fall back to system capture.

```powershell
# Offline, no device/GUI
& .\tests\native\audio\build-capture.ps1
node --check .\tests\run-native-artifact.mjs
node --check .\tests\native\audio\real-audio.mjs
$env:OPENBLAS_NUM_THREADS='1'; $env:OMP_NUM_THREADS='1'; $env:MKL_NUM_THREADS='1'
python .\tests\native\audio\journey_test.py .\.tmp\real-audio\journey-offline-new
python .\tests\native\audio\packet_clock_test.py .\.tmp\real-audio\packet-clock-offline-new
node --test .\tests\native\audio\calibration-collection.test.mjs
node --test .\tests\native\audio\outside-fixture.test.mjs

# Later authorized live-only; new report and fresh isolated artifact ID required:
$env:ZONE_REAL_AUDIO_APPROVED='isolated-synthetic-only'
node .\tests\run-native-artifact.mjs --real-audio-calibration --manifest "<fresh CI build-info.json>" --driver "<matched msedgedriver.exe>" --report "<fresh isolated report directory>"
Remove-Item Env:ZONE_REAL_AUDIO_APPROVED
```

One bounded scenario makes four sequential target captures (two native, two compatibility; first control without an external stimulus and second with it); each is 34 seconds maximum. Capture active is signaled only after actual WASAPI Start. QPC clock is sampled by a device-free executable command, bracketed by Node monotonic time before/after helper invocation; every action and independent transport reading is timestamped. The analyzer matches segments using per-packet QPC and source position plus correlation against independent source samples. The sequence is initial pause, play from 3s, seek 18s while playing, next same-route independent track, pause, resume, final pause. It analyzes four signal interiors and two pause interiors plus verifies the non-target control overlaps both kinds in the second repetition. Exact transition, loss/duplication, click/latency tolerances are **not yet qualified**; action and packet timestamps, PCM, 4-channel fixture, observed channel correlations/gain/residual/offset and independently known timing are retained for follow-up.

The calibration checks distinguish wrong target/format, invalid/discontinuous capture, ambiguous clocks, expected paused output and an outsider's matched signature. A negative correlation control uses relative pause signal RMS <=1% of the quietest active segment and non-target normalized correlation <0.45; expected stereo positive anchors must exceed 0.65 summed-signal correlation and 0.60 same-channel correlation. These are deliberately broad evidence-recognition conditions, **not product quality acceptance criteria**. In particular, a capture error, unsupported endpoint, low gain, wrong channel mapping or failed control reports unverified calibration, never a Zone fidelity defect. No thresholds for gapless, seek/drop, resampling or audio clicks are promoted until real repeated calibration is observed.

Evidence under report: `real-audio.json`, `*.timeline.json`, audited `*.owner-{start,end}.json`, `*.capture.json`, `*.pcm`, `*.packets.csv`, source and independent reference files + hashes, native runner result/screenshots and shell isolation. Four 34s f32 stereo captures total ~46 MiB, fixture+references ~69 MiB, plus bounded log/profile; actual artifacts should stay below 0.2 GiB outside installed app data. Python offline test writes ~109 MiB in its fresh report; no repeated auto-generation. No actual capture/playback has been done in development; the existing real Windows output path may still expose issues on its first authorized activation.
