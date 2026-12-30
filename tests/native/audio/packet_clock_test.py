"""Synthetic packet-clock tests: no app, device, playback or recording."""
import argparse
import csv
import json
from pathlib import Path
from copy import deepcopy
from packet_clock import audit_packet_clock, affected_boundaries, load_packets
from analyze import fixture_signal, write_offline, read_capture
import numpy as np


def run(directory):
    rate = 44100
    base = 100_000_000
    source = [
        dict(packet_index=i, offset_frames=i * 441, frames=441,
             device_position=0, qpc_100ns=base + i * 100_000, flags=0)
        for i in range(10)
    ]

    def reindex(rows):
        offset = 0
        for i, row in enumerate(rows):
            row["packet_index"], row["offset_frames"] = i, offset
            offset += row["frames"]
        return rows

    dropped = reindex(deepcopy(source[:4] + source[5:]))
    duplicated = reindex([deepcopy(row) for row in source[:4] + [source[4]] + source[4:]])
    jumped = deepcopy(source)
    for row in jumped[4:]:
        row["qpc_100ns"] += 300_000
    invalid_extent = deepcopy(source)
    invalid_extent[4]["offset_frames"] += 1
    # Timestamp quantization: 44.1 kHz single-frame intervals have fractional
    # 100 ns tick duration, but each rounded-timestamp residual is <= one tick.
    fractional = [
        dict(packet_index=i, offset_frames=i, frames=1,
             device_position=0,
             qpc_100ns=base + round(i * 10_000_000 / rate), flags=0)
        for i in range(100)
    ]
    cases = dict((
            ("continuous", source), ("drop-whole-packet", dropped),
            ("duplicate-whole-packet", duplicated), ("qpc-forward-jump", jumped),
            ("bad-pcm-extent", invalid_extent), ("quantized-timestamps", fractional)
        ))
    # Persist independent non-musical PCM and actual packet rows in fresh
    # offline fixtures. Packet deletion and repetition alter both waveform
    # data and the original QPC sequence, not the offset counter alone.
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=False)
    pcm = fixture_signal(rate, 1)[:4410].astype("<f4")
    payloads = {
        "continuous": pcm,
        "drop-whole-packet": np.concatenate([pcm[:4*441], pcm[5*441:]]),
        "duplicate-whole-packet": np.concatenate([pcm[:4*441], pcm[4*441:5*441], pcm[4*441:]]),
        "qpc-forward-jump": pcm,
        "bad-pcm-extent": pcm,
        "quantized-timestamps": pcm[:100],
    }
    # If data repeats but the capture system substitutes a perfect timestamp
    # sequence, QPC deliberately cannot establish payload continuity.
    hidden_duplicate = pcm.copy()
    hidden_duplicate[4*441:5*441] = pcm[3*441:4*441]
    cases["duplicate-payload-normal-clock"] = deepcopy(source)
    payloads["duplicate-payload-normal-clock"] = hidden_duplicate
    results = {}
    for name, rows in cases.items():
        prefix = directory / name
        write_offline(prefix, payloads[name], rate)
        with Path(str(prefix)+".packets.csv").open("w", newline="", encoding="utf-8") as file:
            writer = csv.DictWriter(file, fieldnames=list(rows[0]))
            writer.writeheader()
            writer.writerows(rows)
        meta_path = Path(str(prefix)+".capture.json")
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        meta["packets"] = len(rows)
        meta_path.write_text(json.dumps(meta), encoding="utf-8")
        _, observed, validity = read_capture(prefix)
        assert not validity["actualProcessCapture"]
        np.testing.assert_array_equal(observed, payloads[name])
        results[name] = audit_packet_clock(load_packets(prefix), rate)
        results[name]["strictCaptureValid"] = validity["valid"]
        results[name]["actualProcessCapture"] = False
    for name in ("continuous", "quantized-timestamps"):
        assert not results[name]["clockBoundaryAmbiguities"]
        assert not results[name]["extentProblems"]
        assert results[name]["strictQpcOrder"]
    gap = results["drop-whole-packet"]["clockBoundaryAmbiguities"]
    assert len(gap) == 1 and gap[0]["kind"] == "qpc-gap" and gap[0]["excessMs"] == 10
    assert not results["drop-whole-packet"]["extentProblems"]
    duplicate = results["duplicate-whole-packet"]["clockBoundaryAmbiguities"]
    assert len(duplicate) == 1 and duplicate[0]["excessMs"] == -10
    assert not results["duplicate-whole-packet"]["extentProblems"]
    assert not results["duplicate-whole-packet"]["strictQpcOrder"]
    jump = results["qpc-forward-jump"]["clockBoundaryAmbiguities"]
    assert len(jump) == 1 and jump[0]["excessMs"] == 30
    assert results["bad-pcm-extent"]["extentProblems"]
    begin = base * 100
    assert affected_boundaries(results["drop-whole-packet"], begin + 35_000_000,
                               begin + 45_000_000, rate) == [3]
    assert affected_boundaries(results["drop-whole-packet"], begin,
                               begin + 20_000_000, rate) == []
    assert affected_boundaries(results["duplicate-whole-packet"], begin,
                               begin + 20_000_000, rate) is None
    assert not results["duplicate-payload-normal-clock"]["clockBoundaryAmbiguities"]
    assert not np.array_equal(hidden_duplicate, pcm)
    assert not results["duplicate-payload-normal-clock"]["strictCaptureValid"]
    return {"ok": True, "actualAudioCaptured": False,
            "fixtures": str(directory),
            "results": results, "boundary": "clock tests; no payload-continuity claim"}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", type=Path)
    print(json.dumps(run(parser.parse_args().directory), indent=2))
