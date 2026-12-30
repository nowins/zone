"""Offline independent PCM comparison and injected-fault oracle (not a player).

Requires NumPy/SciPy. Generate deterministic *non-musical* independent-channel
band-limited noise, not user music. No audio device or OS settings are touched.
"""
import argparse
import csv
import hashlib
import json
from pathlib import Path

import numpy as np
from scipy import signal
from scipy.io import wavfile


def read_wave(path):
    if Path(path).stat().st_size > 128*1024**2:
        raise ValueError("Independent short-capture reference exceeds memory budget")
    rate, samples = wavfile.read(path)
    if samples.ndim != 2 or samples.shape[1] != 2:
        raise ValueError("Independent reference must be stereo")
    if np.issubdtype(samples.dtype, np.signedinteger):
        samples = samples.astype(np.float64) / (2 ** (samples.dtype.itemsize * 8 - 1))
    else:
        samples = samples.astype(np.float64)
    if not np.isfinite(samples).all():
        raise ValueError("Reference contains nonfinite samples")
    return rate, samples


def read_capture(prefix):
    metadata = json.loads(Path(str(prefix) + ".capture.json").read_text(encoding="utf-8"))
    actual = metadata.get("format") == "ZoneProcessLoopbackV1"
    synthetic = metadata.get("format") == "ZoneSyntheticOfflineV1"
    if not metadata.get("completed") or not (actual or synthetic):
        raise ValueError("No completed supported capture record")
    if actual and metadata.get("mode") != "include_target_process_tree":
        raise ValueError("Refusing non-target process capture")
    if actual:
        owner_start=json.loads(Path(str(prefix)+".owner-start.json").read_text(encoding="utf-8"))
        owner_end=json.loads(Path(str(prefix)+".owner-end.json").read_text(encoding="utf-8"))
        if not owner_end.get("ok") or owner_start["pid"]!=metadata["pid"] or owner_start["creationFileTime"]!=metadata["creationFileTime"] or owner_end["creationFileTime"]!=metadata["creationFileTime"]:
            raise ValueError("Refusing unaudited or changed process owner")
        if owner_start["manifest"]["identifier"]!=metadata["identifier"] or owner_start["manifest"]["executableSha256"]!=metadata["executableSha256"] or owner_start["captureExeSha256"]!=owner_end["captureExeSha256"]:
            raise ValueError("Capture owner or tool identity differs")
        for extension in (".pcm",".packets.csv",".capture.json"):
            with Path(str(prefix)+extension).open("rb") as file:
                digest=hashlib.sha256()
                for block in iter(lambda:file.read(65536),b""):digest.update(block)
            if digest.hexdigest()!=owner_end["evidence"].get(extension):
                raise ValueError("Audited capture evidence hash differs")
    if metadata["channels"] != 2 or metadata["sampleFormat"] not in ("s16le", "f32le"):
        raise ValueError("Unsupported sample format")
    if not (1 <= metadata["frames"] <= metadata["sampleRate"]*121 and 8000 <= metadata["sampleRate"] <= 192000):
        raise ValueError("Capture exceeds short-capture budget")
    dtype = np.dtype("<i2" if metadata["sampleFormat"] == "s16le" else "<f4")
    path = Path(str(prefix) + ".pcm")
    if path.stat().st_size != metadata["frames"] * 2 * dtype.itemsize:
        raise ValueError("PCM length differs from capture record")
    samples = np.fromfile(path, dtype=dtype).reshape((-1, 2)).astype(np.float64)
    if dtype.kind == "i":
        samples /= 32768.0
    if not np.isfinite(samples).all():
        raise ValueError("Capture contains invalid PCM")

    # Preserve declared samples. Never synthesize missing packets or conceal
    # a discontinuity by inserting zeroes; packet anomalies invalidate this
    # capture as evidence of product audio rather than becoming audio defects.
    packets = list(csv.DictReader(Path(str(prefix) + ".packets.csv").open(newline="", encoding="utf-8")))
    errors, count, silent, last_dev, last_qpc = [], 0, 0, None, None
    for i, row in enumerate(packets):
        idx, offset, frames, dev, qpc, flags = (int(row[k]) for k in
            ("packet_index", "offset_frames", "frames", "device_position", "qpc_100ns", "flags"))
        if idx != i or offset != count or frames <= 0 or offset + frames > len(samples):
            errors.append(f"packet {i}: invalid contiguous PCM extent")
        if flags & ~7:
            errors.append(f"packet {i}: unknown buffer flags {flags}")
        if flags & 1:
            errors.append(f"packet {i}: DATA_DISCONTINUITY")
        if flags & 4:
            errors.append(f"packet {i}: TIMESTAMP_ERROR")
        if flags & 2:
            silent += frames
            if np.any(samples[offset:offset+frames]):
                errors.append(f"packet {i}: SILENT PCM is not zero")
        if last_dev is not None and dev != last_dev:
            errors.append(f"packet {i}: device position discontinuity")
        if last_qpc is not None and qpc < last_qpc:
            errors.append(f"packet {i}: nonmonotonic QPC timestamp")
        last_dev, last_qpc = dev + frames, qpc
        count += frames
    if count != len(samples) or len(packets) != metadata["packets"] or not packets:
        errors.append("Packet coverage/count differs from capture record")
    return metadata, samples, {"valid": not errors, "packetErrors": errors, "silentFlagFrames": silent,
                               "actualProcessCapture": actual}


def norm_match(needle, haystack):
    """Normalized correlation in each possible window (DC removed from needle)."""
    needle = needle - needle.mean()
    width = len(needle)
    if len(haystack) < width:
        return np.array([])
    sums = np.concatenate(([0.0], np.cumsum(haystack)))
    squares = np.concatenate(([0.0], np.cumsum(haystack**2)))
    energy = squares[width:] - squares[:-width] - (sums[width:] - sums[:-width])**2/width
    return signal.correlate(haystack, needle, mode="valid", method="fft") / np.maximum(
        np.sqrt(np.maximum(0, energy) * np.dot(needle, needle)), 1e-15)


def align_windows(reference, capture, rate):
    # Summation is insensitive to channel swapping. Local correlation is
    # deliberately retained as evidence; a single global fit hides lost or
    # repeated chunks, discontinuities and timing drift.
    ref, got = reference.sum(axis=1), capture.sum(axis=1)
    width, hop, search = int(0.12*rate), int(0.12*rate), int(0.10*rate)
    if len(ref) < rate//2 or len(got) < width:
        raise ValueError("Need a sufficiently long calibration reference and capture")
    initial = min(rate//5, len(ref)-width)
    coarse_start, coarse_end = max(0,initial-rate*2), min(len(got),initial+rate*2+width)
    coarse = norm_match(ref[initial:initial+width], got[coarse_start:coarse_end])
    if not len(coarse) or float(coarse.max()) < .65:
        raise ValueError("No reliable initial correlation (wrong target or signal)")
    predicted = coarse_start+int(coarse.argmax())-initial
    anchors = []
    for pos in range(0,len(ref)-width+1,hop):
        low, high = max(0,pos+predicted-search), min(len(got),pos+predicted+search+width)
        values = norm_match(ref[pos:pos+width],got[low:high])
        if not len(values):
            continue
        at = int(values.argmax()); score=float(values[at]);offset=low+at-pos
        if score >= .65:
            anchors.append((pos+width//2,offset,score))
            predicted=offset
    if len(anchors)<4:
        raise ValueError("Insufficient reliable local alignment windows")
    return np.array(anchors)


def intervals(mask):
    edges = np.diff(np.pad(mask.astype(np.int8),(1,1)))
    return list(zip(np.flatnonzero(edges==1),np.flatnonzero(edges==-1)))


def compare(reference,capture,rate):
    anchors=align_windows(reference,capture,rate)
    x, offsets, scores=anchors.T
    jumps=np.diff(offsets)
    jump_indices=np.flatnonzero(np.abs(jumps)>=max(6,int(rate*.0006)))
    # Use local piecewise alignment, not a global shift. Avoid interpolating
    # through a known discontinuity (which otherwise conceals sample loss).
    grid=np.arange(len(reference))
    if len(jump_indices):
        mid=(x[:-1]+x[1:])/2
        shift=offsets[np.searchsorted(mid,grid)]
        drift=None
    else:
        shift=np.interp(grid,x,offsets)
        drift=float(np.polyfit(x,offsets,1)[0]*1e6)
    indices=np.rint(grid+shift).astype(np.int64)
    valid=(indices>=0)&(indices<len(capture))
    r=reference[valid]; c=capture[indices[valid]]
    centered_r=r-r.mean(axis=0);centered_c=c-c.mean(axis=0)
    correlations=(centered_r.T@centered_c)/np.maximum(np.sqrt(np.outer(np.sum(centered_r**2,axis=0),np.sum(centered_c**2,axis=0))),1e-15)
    swapped=abs(correlations[0,1])+abs(correlations[1,0]) > abs(correlations[0,0])+abs(correlations[1,1])
    mapped=c[:,::-1] if swapped else c
    # Fit gain rather than pretending low application volume or lossy media
    # have bit-exact aligned values. Retain residual in digital full-scale.
    gain=np.sum(r*mapped,axis=0)/np.maximum(np.sum(r*r,axis=0),1e-15)
    expected=r*gain
    residual=mapped-expected
    block=max(1,round(rate*.001)); blocks=len(r)//block
    exp_rms=np.sqrt(np.mean(expected[:blocks*block].reshape(blocks,block,2)**2,axis=(1,2)))
    got_rms=np.sqrt(np.mean(mapped[:blocks*block].reshape(blocks,block,2)**2,axis=(1,2)))
    silence=(got_rms<np.maximum(exp_rms*.05,1e-12))&(exp_rms>np.median(exp_rms)*.2)
    silence_ranges=[{"referenceStartMs":float((np.flatnonzero(valid)[0]+a*block)*1000/rate),
                      "durationMs":float((b-a)*block*1000/rate)} for a,b in intervals(silence) if (b-a)*block>=rate*.004]
    peak_index=int(np.argmax(np.max(np.abs(residual),axis=1)))
    return {"alignedReferenceFrames":int(valid.sum()),"firstAnchorLagFrames":int(offsets[0]),
            "medianCorrelation":float(np.median(scores)),"minAcceptedCorrelation":float(scores.min()),
            "offsetJumps":[{"referenceMs":float((x[i]+x[i+1])/2*1000/rate),"deltaFrames":int(jumps[i]),
                            "deltaMs":float(jumps[i]*1000/rate)} for i in jump_indices],
            "clockDriftPpm":drift,"correlations":correlations.tolist(),"channelSwapSuspected":bool(swapped),
            "referenceChannelRms":np.sqrt(np.mean(r*r,axis=0)).tolist(),"capturedChannelRms":np.sqrt(np.mean(c*c,axis=0)).tolist(),
            "gain":gain.tolist(),"rmsResidual":float(np.sqrt(np.mean(residual**2))),
            "peakResidual":float(np.max(np.abs(residual))),"peakResidualReferenceMs":float(np.flatnonzero(valid)[peak_index]*1000/rate),
            "peakAdjacentSampleDelta":float(np.max(np.abs(np.diff(mapped,axis=0)))),
            "peakDigitalSample":float(np.max(np.abs(mapped))),"clippedSamples":int(np.count_nonzero(np.abs(mapped)>=.99997)),
            "unexpectedSilence":silence_ranges}


def analyze(reference_path,prefix):
    rate,reference=read_wave(reference_path); meta,capture,validity=read_capture(prefix)
    if rate!=meta["sampleRate"]:
        raise ValueError("Independent reference rate must match capture rate; no implicit resampling")
    if not validity["valid"]:
        return {"capture":validity,"comparison":None}
    return {"capture":validity,"comparison":compare(reference,capture,rate)}


def fixture_signal(rate=44100,seconds=10):
    rng=np.random.default_rng(20261229)
    frames=rate*seconds
    # Independent nonrepeating noise, no musical content. Smooth band-limited
    # signals avoid a synthetic hard transition being mistaken for an impulse.
    channels=[]
    for low,high,peak in [(250,4200,.12),(1100,7800,.08)]:
        values=signal.sosfilt(signal.butter(4,[low,high],btype="bandpass",fs=rate,output="sos"),rng.normal(size=frames))
        values*=peak/np.max(np.abs(values));channels.append(values)
    return np.column_stack(channels)


def write_offline(prefix,pcm,rate,fault=None,sample_format="f32le"):
    prefix=Path(prefix); pcm=np.asarray(pcm,dtype="<f4")
    stored=np.clip(np.round(pcm*32768),-32768,32767).astype("<i2") if sample_format=="s16le" else pcm
    stored.tofile(str(prefix)+".pcm")
    rows=[];offset=0;chunk=round(rate*.010)
    while offset<len(pcm):
        frames=min(chunk,len(pcm)-offset);flags=2 if not np.any(stored[offset:offset+frames]) else 0
        if len(rows)==3:
            if fault=="capture-discontinuity":flags|=1
            if fault=="capture-timestamp":flags|=4
        device_offset=offset+10 if fault=="capture-device-gap" and len(rows)==3 else offset
        rows.append((len(rows),offset,frames,device_offset,round(offset/rate*1e7),flags));offset+=frames
    with open(str(prefix)+".packets.csv","w",newline="",encoding="utf-8") as file:
        writer=csv.writer(file);writer.writerow(["packet_index","offset_frames","frames","device_position","qpc_100ns","flags"]);writer.writerows(rows)
    Path(str(prefix)+".capture.json").write_text(json.dumps({"format":"ZoneSyntheticOfflineV1","completed":True,"sampleFormat":sample_format,
        "sampleRate":rate,"channels":2,"frames":len(pcm),"packets":len(rows)}),encoding="utf-8")


def self_test(out):
    out=Path(out);out.mkdir(parents=True,exist_ok=False)
    rate=44100; reference=fixture_signal(rate); wavfile.write(out/"reference.wav",rate,reference.astype(np.float32))
    delay=round(rate*.1); leading=np.zeros((delay,2)); point=round(rate*4.0)
    versions={"baseline":reference,"baseline-s16":reference,"channel-swap":reference[:,::-1]}
    for duration in (10,30):
        data=reference.copy();data[point:point+round(rate*duration/1000)]=0;versions[f"silence-{duration}ms"]=data
    deleted=round(rate*.02);versions["drop-20ms"]=np.concatenate([reference[:point],reference[point+deleted:]])
    duplicated=round(rate*.03);versions["duplicate-30ms"]=np.concatenate([reference[:point],reference[point-duplicated:point],reference[point:]])
    spike=reference.copy();spike[point,0]=.92;versions["impulse"]=spike
    ppm=180;times=np.arange(round(len(reference)*(1+ppm/1e6)))/(1+ppm/1e6)
    versions["clock-180ppm"]=np.column_stack([np.interp(times,np.arange(len(reference)),reference[:,i]) for i in range(2)])
    for name in ("capture-discontinuity","capture-timestamp","capture-device-gap"):versions[name]=reference
    results={}
    for name,value in versions.items():
        prefix=out/name
        write_offline(prefix,np.concatenate([leading,value]),rate,name if name.startswith("capture-") else None,"s16le" if name=="baseline-s16" else "f32le")
        results[name]=analyze(out/"reference.wav",prefix)
    def comparison(name):return results[name]["comparison"]
    baseline=comparison("baseline")
    assert baseline["firstAnchorLagFrames"]==delay and baseline["peakResidual"]<1e-6 and not baseline["unexpectedSilence"] and not baseline["offsetJumps"]
    assert comparison("baseline-s16")["firstAnchorLagFrames"]==delay and comparison("baseline-s16")["peakResidual"]<2e-5
    assert results["baseline"]["capture"]["silentFlagFrames"]==delay
    for duration in (10,30):
        ranges=comparison(f"silence-{duration}ms")["unexpectedSilence"]
        assert any(abs(item["durationMs"]-duration)<3 and abs(item["referenceStartMs"]-4000)<3 for item in ranges),ranges
    assert any(abs(item["deltaFrames"]+deleted)<3 for item in comparison("drop-20ms")["offsetJumps"])
    assert any(abs(item["deltaFrames"]-duplicated)<3 for item in comparison("duplicate-30ms")["offsetJumps"])
    assert comparison("channel-swap")["channelSwapSuspected"] and not baseline["channelSwapSuspected"]
    assert comparison("impulse")["peakResidual"]>.7 and abs(comparison("impulse")["peakResidualReferenceMs"]-4000)<2
    assert abs(comparison("clock-180ppm")["clockDriftPpm"]-ppm)<25
    for name in ("capture-discontinuity","capture-timestamp","capture-device-gap"):
        assert not results[name]["capture"]["valid"] and results[name]["comparison"] is None
    return {"ok":True,"actualAudioCaptured":False,"injectedCases":results}


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__); sub=parser.add_subparsers(dest="command",required=True)
    test=sub.add_parser("self-test");test.add_argument("directory",type=Path)
    check=sub.add_parser("compare");check.add_argument("reference",type=Path);check.add_argument("capture_prefix",type=Path)
    args=parser.parse_args()
    result=self_test(args.directory) if args.command=="self-test" else analyze(args.reference,args.capture_prefix)
    print(json.dumps(result,indent=2,allow_nan=False))
