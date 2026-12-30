"""Independent alignment of actual capture packets to bracketed transport actions."""
import argparse
import bisect
import csv
import hashlib
import json
from pathlib import Path
import numpy as np
from analyze import read_capture, read_wave, norm_match, write_offline

def digest(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def read_json(path):return json.loads(path.read_text(encoding="utf-8-sig"))
def ns_to_qpc_ns(ns,clock):
    # QPC sampled within an explicit Node monotonic bracket. Integer arithmetic
    # avoids losing precision to the absolute uptime value.
    midpoint=(int(clock["beforeNs"])+int(clock["afterNs"]))//2
    return int(clock["qpc"])*10**9//int(clock["frequency"])+int(ns)-midpoint
def error_ns(clock):return (int(clock["afterNs"])-int(clock["beforeNs"]))//2
def sample_center(row):return (int(row["beforeNs"])+int(row["afterNs"]))//2
def classify(report,prefix,offline=False):
    report,prefix=Path(report),Path(prefix)
    try:
        meta,pcm,validity=read_capture(prefix)
        if not validity["valid"] or (not offline and not validity["actualProcessCapture"]):
            return {"classification":"invalid-capture","capture":validity}
        timeline=read_json(Path(str(prefix)+".timeline.json"))
        manifest=read_json(report/"audio-reference"/"manifest.json")
        start,end=timeline["clocks"];rate=meta["sampleRate"]
        if rate!=manifest["rate"]:raise ValueError("Unexpected capture sample rate")
        if max(error_ns(start),error_ns(end))>100_000_000:raise ValueError("Clock probe uncertainty >100ms")
        drift=abs(ns_to_qpc_ns(end["beforeNs"],start)-ns_to_qpc_ns(end["beforeNs"],end))
        if drift>error_ns(start)+error_ns(end)+10_000_000:raise ValueError("Clock mapping changed")
        if not offline and (str(meta["startQpc"])!=timeline["ready"]["startQpc"] or str(meta["qpcFrequency"])!=timeline["ready"]["qpcFrequency"]):
            raise ValueError("Ready receipt differs from actual capture")
        packets=list(csv.DictReader(Path(str(prefix)+".packets.csv").open(newline="",encoding="utf8")))
        times=[int(row["qpc_100ns"])*100 for row in packets]
        positions=[int(row["offset_frames"]) for row in packets]
        if any(b<=a for a,b in zip(times,times[1:])):raise ValueError("Packet QPC order cannot support alignment")
        # Check packet time vs sample offset independent of path/transport.
        # Tight enough to avoid gross timeline mismatch; finer drift is retained
        # as measured values, not a formal device fidelity threshold.
        packet_error=max(abs((t-times[0])-(p-positions[0])*10**9/rate) for p,t in zip(positions,times))
        if packet_error>150_000_000:raise ValueError("Capture packet time vs position diverges")
        def frame(t):
            i=bisect.bisect_right(times,t)-1
            if i<0:raise ValueError("Requested segment precedes captured data")
            value=positions[i]+round((t-times[i])*rate/1e9)
            if value<0 or value>len(pcm):raise ValueError("Requested segment exceeds captured data")
            return value
        references={}
        for t in manifest["tracks"]:
            path=report/"audio-reference"/t["reference"]
            if digest(path)!=t["referenceSha256"]:raise ValueError("Reference SHA differs")
            r,x=read_wave(path)
            if r!=rate:raise ValueError("Reference rate differs")
            references[t["stem"]]=x
        external=report/"audio-reference"/manifest["outside"]["name"]
        if digest(external)!=manifest["outside"]["sha256"]:raise ValueError("Non-target reference differs")
        r,external=read_wave(external)
        if r!=rate:raise ValueError("Non-target reference rate differs")
        outsider=timeline.get("outside")
        outside_interval=None
        if outsider:
            events={e["event"]:e["ns"] for e in outsider["events"]}
            if outsider["exitCode"]!=0 or not events.get("start") or not events.get("finished"):raise ValueError("Non-target source did not complete")
            # Actual PlaySync duration must be plausible. Start/finish events
            # bound the API call, not a claimed exact independent acoustic onset.
            duration=(int(events["finished"])-int(events["start"]))/1e9
            if not 6.5<=duration<=10:raise ValueError("Non-target playback duration invalid")
            outside_interval=(ns_to_qpc_ns(events["start"],start)+600_000_000,
                              ns_to_qpc_ns(events["finished"],start)-600_000_000)
        rows=[];width=round(rate*.15)
        for segment in timeline["segments"]:
            a,b=segment["begin"],segment["end"]
            lo=ns_to_qpc_ns(a["afterNs"],start)+450_000_000
            hi=ns_to_qpc_ns(b["beforeNs"],start)-350_000_000
            if hi-lo<500_000_000:raise ValueError("Insufficient interior segment")
            begin,finish=frame(lo),frame(hi)
            window=pcm[begin:finish]
            if len(window)<rate*.5:raise ValueError("Insufficient PCM coverage")
            rec={"kind":segment["kind"],"label":a["label"],"source":a["name"],"frames":len(window),
                 "loQpcNs":lo,"hiQpcNs":hi,"rms":float(np.sqrt(np.mean(window**2))),"peak":float(np.max(np.abs(window))),"anchors":[]}
            captured_sum=window.sum(axis=1)
            for middle in np.linspace(0,len(window)-width,4,dtype=int):
                chunk=window[middle:middle+width]
                stamp=lo+round(middle/rate*1e9)
                if segment["kind"]=="signal":
                    elapsed=(stamp-ns_to_qpc_ns(sample_center(a),start))/1e9
                    nominal=(a["position"]+elapsed)*rate
                    refer=references[a["name"]]
                    left=max(0,round(nominal-rate*1.5));right=min(len(refer),round(nominal+rate*1.5)+width)
                    scores=norm_match(chunk.sum(axis=1),refer[left:right].sum(axis=1))
                    if not len(scores):raise ValueError("Reference range empty")
                    at=int(np.argmax(np.abs(scores)));matching=refer[left+at:left+at+width]
                    mapping=(matching.T@chunk)/np.maximum(np.sqrt(np.outer(np.sum(matching**2,axis=0),np.sum(chunk**2,axis=0))),1e-15)
                    gain=np.sum(matching*chunk,axis=0)/np.maximum(np.sum(matching**2,axis=0),1e-15)
                    anchor={"captureQpcNs":stamp,"referencePosition":(left+at)/rate,"observedOffsetMs":(left+at-nominal)*1000/rate,
                            "score":float(scores[at]),"channelCorrelation":mapping.tolist(),"gain":gain.tolist(),
                            "rmsResidual":float(np.sqrt(np.mean((chunk-matching*gain)**2)))}
                else:anchor={"captureQpcNs":stamp}
                if outside_interval and outside_interval[0]<=stamp and stamp+round(width/rate*1e9)<=outside_interval[1]:
                    corr=norm_match(chunk.sum(axis=1),external.sum(axis=1))
                    anchor["outsideScore"]=float(np.max(np.abs(corr))) if len(corr) else None
                rec["anchors"].append(anchor)
            rows.append(rec)
        active=[r for r in rows if r["kind"]=="signal"];silent=[r for r in rows if r["kind"]=="silence"]
        if len(active)!=4 or len(silent)!=2:raise ValueError("Expected complete six-segment control journey")
        signal_rms=min(r["rms"] for r in active);max_silence=max(r["rms"] for r in silent)
        outside_paused=[a["outsideScore"] for row in silent for a in row["anchors"] if "outsideScore" in a]
        outside_playing=[a["outsideScore"] for row in active for a in row["anchors"] if "outsideScore" in a]
        positive=all(a["score"]>=.65 and a["channelCorrelation"][0][0]>=.60 and a["channelCorrelation"][1][1]>=.60 for r in active for a in r["anchors"])
        negative=signal_rms>1e-7 and max_silence<=signal_rms*.01
        isolation=not outsider or (len(outside_paused)>=1 and len(outside_playing)>=1 and max(outside_paused+outside_playing)<.45)
        return {"classification":"calibration-observed" if positive and negative and isolation else "unverified-calibration",
                "positiveCorrelationControl":positive,"pausedRelativeSilenceControl":negative,"nonTargetSignatureNotObserved":isolation if outsider else None,
                "outsideAnchorsPaused":outside_paused,"outsideAnchorsPlaying":outside_playing,"signalMinRms":signal_rms,"pausedMaxRms":max_silence,
                "capture":validity,"clockBracketUncertaintyMs":[error_ns(start)/1e6,error_ns(end)/1e6],"clockMappingDifferenceMs":drift/1e6,
                "packetPositionClockMaxDifferenceMs":packet_error/1e6,"segments":rows,
                "boundary":"Interior windows only. Raw action/packet times retained; not gapless, transition click, exact latency or product fidelity acceptance."}
    except (ValueError,KeyError,FileNotFoundError,IndexError,TypeError) as error:
        return {"classification":"invalid-capture-or-alignment","error":str(error)}
if __name__=="__main__":
    p=argparse.ArgumentParser();p.add_argument("report",type=Path);p.add_argument("prefix",type=Path);args=p.parse_args()
    print(json.dumps(classify(args.report,args.prefix),indent=2,allow_nan=False))
