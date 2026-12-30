"""Independent read-only diagnostic of existing audited process PCM.

Do not mutate raw capture evidence, the journey verdict, the process
owner checks, or product quality thresholds. Reports interior observations
separately from the strict whole-capture result. A time gap at a transport
transition must not be hidden by concatenating its two sides.
"""
import argparse
import bisect
import hashlib
import json
from pathlib import Path
import numpy as np
from analyze import read_capture, read_wave, norm_match
from journey import ns_to_qpc_ns, error_ns, sample_center
from packet_clock import load_packets, audit_packet_clock, affected_boundaries


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def diagnose(report, prefix):
    report, prefix = Path(report), Path(prefix)
    meta, pcm, validity = read_capture(prefix)  # verifies owner + evidence hashes
    if not validity["actualProcessCapture"]:
        raise ValueError("Interior diagnostic requires actual audited process data")
    rate = meta["sampleRate"]
    packets = load_packets(prefix)
    audit = audit_packet_clock(packets, rate)
    out = {
        "classification": "unverified-interiors",
        "strictCaptureValid": validity["valid"],
        "strictPacketErrorCount": len(validity["packetErrors"]),
        "strictErrorExample": validity["packetErrors"][:2],
        "productAcceptance": False,
        "packetClock": audit,
        "actualProcessCapture": True,
        "sampleRate": rate,
        "sampleFormat": meta["sampleFormat"],
        "frames": meta["frames"],
        "segments": [],
        "boundary": "Interior observations only; not a substitute for the original result. "
                    "No gapless, transition, endpoint latency or physical output claim.",
    }
    # Permit a separate, partial observation only where strict validation
    # saw zero-position errors and the exact measured API supplied an all-zero
    # position. Other integrity errors prevent interior interpretation.
    unexpected = [e for e in validity["packetErrors"]
                  if not (audit["allDevicePositionsZero"] and
                          e.endswith(": device position discontinuity"))]
    if unexpected or audit["extentProblems"] or not audit["strictQpcOrder"]:
        out["reason"] = "Other packet-integrity errors or ambiguous QPC order"
        return out
    timeline = read_json(str(prefix) + ".timeline.json")
    manifest = read_json(report / "audio-reference" / "manifest.json")
    start, end = timeline["clocks"][0], timeline["clocks"][-1]
    drift = abs(ns_to_qpc_ns(end["beforeNs"], start) - ns_to_qpc_ns(end["beforeNs"], end))
    if drift > error_ns(start) + error_ns(end) + 10_000_000:
        raise ValueError("Clock mapping changed")
    if str(meta["startQpc"]) != timeline["ready"]["startQpc"] or str(meta["qpcFrequency"]) != timeline["ready"]["qpcFrequency"]:
        raise ValueError("Actual ready receipt mismatch")
    out["clockBracketUncertaintyMs"] = [error_ns(start) / 1e6, error_ns(end) / 1e6]
    out["clockMappingDifferenceMs"] = drift / 1e6
    times = [row["qpc_100ns"] * 100 for row in packets]
    offsets = [row["offset_frames"] for row in packets]

    def frame(t):
        i = bisect.bisect_right(times, t) - 1
        if i < 0 or t > times[i] + round(packets[i]["frames"] * 1e9 / rate):
            raise ValueError("Requested timestamp outside a measured packet")
        value = offsets[i] + round((t - times[i]) * rate / 1e9)
        if not 0 <= value <= len(pcm):
            raise ValueError("Requested frame outside PCM")
        return value

    references = {}
    for tr in manifest["tracks"]:
        path = report / "audio-reference" / tr["reference"]
        if hashlib.sha256(path.read_bytes()).hexdigest() != tr["referenceSha256"]:
            raise ValueError("Reference identity differs")
        ref_rate, wave = read_wave(path)
        if ref_rate != rate:
            raise ValueError("Reference rate differs")
        references[tr["stem"]] = wave
    external = None
    external_interval = None
    outside = timeline.get("outside")
    if outside:
        events = {e["event"]: e["ns"] for e in outside["events"]}
        if outside.get("exitCode") == 0 and events.get("start") and events.get("finished"):
            duration = (int(events["finished"]) - int(events["start"])) / 1e9
            path = report / "audio-reference" / manifest["outside"]["name"]
            if not 6.5 <= duration <= 10 or hashlib.sha256(path.read_bytes()).hexdigest() != manifest["outside"]["sha256"]:
                raise ValueError("Non-target source completion/reference differs")
            ref_rate, external = read_wave(path)
            if ref_rate != rate:
                raise ValueError("Non-target reference rate differs")
            external_interval = (ns_to_qpc_ns(events["start"], start)+600_000_000,
                                 ns_to_qpc_ns(events["finished"], start)-600_000_000)

    def inspect_segment(segment):
        a, b = segment["begin"], segment["end"]
        kind = segment["kind"]
        lo = ns_to_qpc_ns(a["afterNs"], start) + 450_000_000
        hi = ns_to_qpc_ns(b["beforeNs"], start) - 350_000_000
        row = dict(label=a["label"], kind=kind, loQpcNs=lo, hiQpcNs=hi,
                   classification="unverified-interior")
        if hi - lo < 500_000_000:
            row["reason"] = "Insufficient interior duration"
            return row
        hits = affected_boundaries(audit, lo, hi, rate)
        if hits is None or hits:
            row["reason"] = "Clock ambiguity touches interior"
            row["gapPackets"] = hits
            return row
        try:
            begin, finish = frame(lo), frame(hi)
        except ValueError as error:
            row["reason"] = str(error)
            return row
        window = pcm[begin:finish]
        if len(window) < rate * .5:
            row["reason"] = "Insufficient PCM coverage"
            return row
        row.update(frames=len(window), rms=float(np.sqrt(np.mean(window**2))),
                   peak=float(np.max(np.abs(window))), anchors=[],
                   classification="clock-contiguous-interior-observed")
        width = round(rate * .15)
        for middle in np.linspace(0, len(window) - width, 4, dtype=int):
            chunk = window[middle:middle + width]
            stamp = lo + round(int(middle) / rate * 1e9)
            anchor = {"captureQpcNs": stamp}
            if kind == "signal":
                elapsed = (stamp - ns_to_qpc_ns(sample_center(a), start)) / 1e9
                nominal = (a["position"] + elapsed) * rate
                ref = references[a["name"]]
                left, right = max(0, round(nominal - rate * 1.5)), min(len(ref), round(nominal + rate * 1.5) + width)
                scores = norm_match(chunk.sum(axis=1), ref[left:right].sum(axis=1))
                if not len(scores):
                    row["reason"] = "Empty reference range"
                    row["classification"] = "unverified-interior"
                    return row
                at = int(np.argmax(np.abs(scores)))
                matched = ref[left+at:left+at+width]
                mapping = (matched.T @ chunk) / np.maximum(np.sqrt(np.outer(
                    np.sum(matched**2, axis=0), np.sum(chunk**2, axis=0))), 1e-15)
                gain = np.sum(matched * chunk, axis=0) / np.maximum(np.sum(matched**2, axis=0), 1e-15)
                anchor.update(
                    score=float(scores[at]), channelCorrelation=mapping.tolist(),
                    gain=gain.tolist(), observedOffsetMs=(left+at-nominal)*1000/rate,
                    rmsResidual=float(np.sqrt(np.mean((chunk-matched*gain)**2))))
            if external_interval and external_interval[0] <= stamp and stamp+round(width/rate*1e9) <= external_interval[1]:
                scores = norm_match(chunk.sum(axis=1), external.sum(axis=1))
                if len(scores):
                    anchor["outsideScore"] = float(np.max(np.abs(scores)))
            row["anchors"].append(anchor)
        return row

    for segment in timeline["segments"]:
        out["segments"].append(inspect_segment(segment))
    if timeline.get("continuousControl"):
        # A separate observation taken without another transport action or
        # extra capture. It never counts towards the six required interiors.
        out["continuousControl"] = inspect_segment(timeline["continuousControl"])
    measured = [s for s in out["segments"] if s["classification"] == "clock-contiguous-interior-observed"]
    active = [s for s in measured if s["kind"] == "signal"]
    silent = [s for s in measured if s["kind"] == "silence"]
    anchors = [a for s in active for a in s["anchors"]]
    if len(active) == 4 and len(silent) == 2 and len(anchors) == 16:
        out.update(minSignalRms=min(s["rms"] for s in active),
                   maxPausedRms=max(s["rms"] for s in silent),
                   minimumAnchorScore=min(a["score"] for a in anchors),
                   minimumSameChannelCorrelation=min(a["channelCorrelation"][i][i] for a in anchors for i in (0, 1)))
        # Match the existing journey's recognition checks verbatim. This
        # diagnostic is explicitly not a successful journey or full gate.
        out["existingInteriorRecognition"] = (
            out["minimumAnchorScore"] >= .65 and out["minimumSameChannelCorrelation"] >= .60
            and out["minSignalRms"] > 1e-7 and out["maxPausedRms"] <= out["minSignalRms"] * .01)
        if out["existingInteriorRecognition"]:
            out["classification"] = "six-interiors-observed-whole-capture-not-certified"
    outside_active = [a["outsideScore"] for s in active for a in s["anchors"] if "outsideScore" in a]
    outside_silent = [a["outsideScore"] for s in silent for a in s["anchors"] if "outsideScore" in a]
    out["nonTargetIsolationVerified"] = False  # full calibration remains unverified
    out["nonTargetInteriorObservation"] = None if not outside else {
        "outsideAnchorsPlaying": outside_active, "outsideAnchorsPaused": outside_silent,
        "existingInteriorRejectionCondition": bool(outside_active and outside_silent and
                                                    max(outside_active+outside_silent) < .45),
        "boundary": "Overlapping measured interiors only; not a whole-capture verdict",
    }
    return out


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("report", type=Path)
    ap.add_argument("prefix", type=Path)
    ap.add_argument("output", type=Path)
    args = ap.parse_args()
    result = diagnose(args.report, args.prefix)
    with args.output.open("x", encoding="utf8") as f:
        json.dump(result, f, indent=2, allow_nan=False)
    print(json.dumps({k: v for k, v in result.items() if k != "segments"}, indent=2, allow_nan=False))
