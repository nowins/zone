"""Read-only diagnostics of process-loopback packet timing.

This is not a substitute for analyze.read_capture's strict whole-capture
verdict. Process loopback can return an unavailable device position (all
zero in a measured capture). QPC can independently locate discontinuous
packet boundaries, but a well-formed clock alone cannot prove PCM fidelity.
"""
from pathlib import Path
import csv

TICKS_PER_SECOND = 10_000_000


def load_packets(prefix):
    with Path(str(prefix) + ".packets.csv").open(newline="", encoding="utf8") as file:
        return [{k: int(row[k]) for k in (
            "packet_index", "offset_frames", "frames", "device_position",
            "qpc_100ns", "flags")} for row in csv.DictReader(file)]


def audit_packet_clock(packets, rate):
    if not 8000 <= rate <= 192000 or not packets:
        raise ValueError("Expected bounded rate and nonempty packet trace")
    problems, boundaries, extent, previous = [], [], 0, None
    qpc_order = True
    for i, row in enumerate(packets):
        if row["packet_index"] != i or row["offset_frames"] != extent or row["frames"] <= 0:
            problems.append({"packet": i, "kind": "invalid-pcm-extent"})
        if row["qpc_100ns"] < 0:
            problems.append({"packet": i, "kind": "invalid-qpc"})
        if previous is not None:
            delta = row["qpc_100ns"] - previous["qpc_100ns"]
            if delta <= 0:
                qpc_order = False
            # Exact integer arithmetic in 100 ns ticks. Allow only one tick
            # of timestamp quantization, not an empirically tuned dropout
            # tolerance. Other deviations are clock ambiguity, not a proof
            # that the underlying player lost or repeated source samples.
            residual = delta * rate - previous["frames"] * TICKS_PER_SECOND
            if abs(residual) > rate or delta <= 0:
                boundaries.append({
                    "afterPacket": i - 1,
                    "beforePacket": i,
                    "previousQpc100ns": previous["qpc_100ns"],
                    "nextQpc100ns": row["qpc_100ns"],
                    "nextFrames": row["frames"],
                    "elapsedMs": delta / 10_000,
                    "expectedMs": previous["frames"] * 1000 / rate,
                    "excessMs": residual / rate / 10_000,
                    "kind": "qpc-gap" if residual > 0 else "qpc-overlap-or-reversal",
                })
        extent += row["frames"]
        previous = row
    return {
        "packetCount": len(packets),
        "declaredFrames": extent,
        "allDevicePositionsZero": all(p["device_position"] == 0 for p in packets),
        "flagsObserved": sorted({p["flags"] for p in packets}),
        "strictQpcOrder": qpc_order,
        "extentProblems": problems,
        "clockBoundaryAmbiguities": boundaries,
        "quantizationAllowance100ns": 1,
        "scope": "packet-clock observation only, not a PCM or player continuity verdict",
    }


def affected_boundaries(audit, lo_qpc_ns, hi_qpc_ns, rate):
    """Conservatively exclude both packets neighbouring a clock anomaly."""
    if not lo_qpc_ns < hi_qpc_ns:
        raise ValueError("Expected nonempty interior window")
    if audit["extentProblems"] or not audit["strictQpcOrder"]:
        return None  # no reliable global timestamp-to-frame lookup
    hits = []
    for issue in audit["clockBoundaryAmbiguities"]:
        a = issue["previousQpc100ns"] * 100
        b = issue["nextQpc100ns"] * 100 + issue["nextFrames"] * 1e9 / rate
        if min(a, b) < hi_qpc_ns and max(a, b) > lo_qpc_ns:
            hits.append(issue["afterPacket"])
    return hits
