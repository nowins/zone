"""Offline real-journey analyzer checks; never start audio/GUI."""
import argparse
from pathlib import Path
import json
import numpy as np
from generate import generate,RATE
from analyze import read_wave,write_offline
from journey import classify

def run(root):
    root=Path(root);root.mkdir();(root/"media").mkdir();manifest=generate(root)
    assert 0 < manifest["appVolume"] <= .04 and manifest["appVolume"] == float(np.float32(manifest["appVolume"]))
    base=10_000_000_000
    def clock(t):return {"beforeNs":str(base+t-1_000_000),"afterNs":str(base+t+1_000_000),"qpc":str(t//100),"frequency":"10000000"}
    def observation(t,name,label,pos,playing):
        center=base+round(t*1e9)
        return {"name":name,"label":label,"beforeNs":str(center-1_000_000),"afterNs":str(center+1_000_000),"position":pos,"playing":playing}
    a,b="Native A","Native B"
    rows=[]
    for i,(kind,name,start,end,pos) in enumerate([
        ("silence",a,1,3,3),("signal",a,3.2,6.2,3),("signal",a,6.6,9.2,18),
        ("signal",b,9.6,12.2,0),("silence",b,12.6,14.3,2.6),("signal",b,14.6,17.1,2.6)]):
        rows.append({"kind":kind,"begin":observation(start,name,str(i),pos,kind=="signal"),
                     "end":observation(end,name,str(i)+"end",pos+(end-start if kind=="signal" else 0),kind=="signal")})
    timeline={"clocks":[clock(0),clock(20_000_000_000)],"segments":rows,
              "outside":{"events":[{"event":"start","ns":str(base+round(.8e9))},{"event":"finished","ns":str(base+round(7.8e9))}],"exitCode":0}}
    references={t["stem"]:read_wave(root/"audio-reference"/t["reference"])[1] for t in manifest["tracks"]}
    external=read_wave(root/"audio-reference"/manifest["outside"]["name"])[1]
    pcm=np.zeros((RATE*20,2))
    for segment in rows:
        if segment["kind"]!="signal":continue
        s,e=segment["begin"],segment["end"]
        start=round((int(s["beforeNs"])+1_000_000-base)/1e9*RATE)
        end=round((int(e["beforeNs"])+1_000_000-base)/1e9*RATE)
        position=round(s["position"]*RATE)
        pcm[start:end]=references[s["name"]][position:position+end-start]*manifest["appVolume"]
    modes={"baseline":pcm,"swapped":pcm[:,::-1],"zero":np.zeros_like(pcm)}
    leaked=pcm.copy();offset=round(.8*RATE);leaked[offset:offset+len(external)]+=external
    modes["outside-leak"]=leaked;modes["packet-error"]=pcm;modes["bad-time"]=pcm
    result={}
    for mode,capture in modes.items():
        prefix=root/mode
        write_offline(prefix,capture,RATE,"capture-timestamp" if mode=="packet-error" else None)
        this=json.loads(json.dumps(timeline))
        if mode=="bad-time":this["clocks"][1]["qpc"]="9999999999999"
        Path(str(prefix)+".timeline.json").write_text(json.dumps(this),encoding="utf8")
        result[mode]=classify(root,prefix,offline=True)
    assert result["baseline"]["classification"]=="calibration-observed",result["baseline"]
    assert result["swapped"]["classification"]=="unverified-calibration" and not result["swapped"]["positiveCorrelationControl"]
    assert result["zero"]["classification"]=="unverified-calibration" and not result["zero"]["positiveCorrelationControl"]
    assert result["outside-leak"]["classification"]=="unverified-calibration" and not result["outside-leak"]["nonTargetSignatureNotObserved"]
    assert result["packet-error"]["classification"]=="invalid-capture"
    assert result["bad-time"]["classification"]=="invalid-capture-or-alignment"
    assert classify(root,root/"baseline")["classification"]=="invalid-capture" # no synthetic record through actual path
    return {"ok":True,"actualAudioCaptured":False,"results":result}

if __name__=="__main__":
    p=argparse.ArgumentParser();p.add_argument("directory",type=Path)
    print(json.dumps(run(p.parse_args().directory),indent=2,allow_nan=False))
