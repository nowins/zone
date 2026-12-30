"""Generate deterministic, non-musical QA media, never play it."""
from pathlib import Path
import argparse
import json
import hashlib
import wave
import numpy as np
from scipy import signal

RATE=44100
NAMES=("Native A","Native B","Compatible A","Compatible B")
def write(path,data):
    with wave.open(str(path),"wb") as w:
        w.setnchannels(data.shape[1]);w.setsampwidth(2);w.setframerate(RATE);w.writeframes(data.astype("<i2").tobytes())
def make(seed,seconds,peak):
    rng=np.random.default_rng(seed)
    out=[]
    for lo,hi in ((250,4200),(1100,7800)):
        values=signal.sosfilt(signal.butter(4,[lo,hi],btype="bandpass",fs=RATE,output="sos"),rng.normal(size=RATE*seconds))
        values*=peak/np.max(np.abs(values))
        out.append(values)
    return np.rint(np.column_stack(out)*32767).astype("<i2")
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def generate(report):
    report=Path(report); media=report/"media";ref=report/"audio-reference";ref.mkdir(exist_ok=False);assert media.is_dir() and not any(media.iterdir())
    tracks=[]
    for i,name in enumerate(NAMES):
        stereo=make(202612300+i,40,.12)
        src=media/(name+".wav"); expected=ref/(name+".wav")
        write(expected,stereo)
        write(src,np.column_stack((stereo,np.zeros_like(stereo))) if i>=2 else stereo)
        tracks.append({"stem":name,"mode":"compatible" if i>=2 else "native","source":src.name,"reference":expected.name,
                       "channels":4 if i>=2 else 2,"durationSeconds":40,"sha256":sha(src),"referenceSha256":sha(expected)})
    outside=ref/"outside-synthetic.wav";write(outside,make(202612399,7,.006))
    # Store the exact low-gain value the native f32 transport can round-trip.
    # The live runner still verifies strict equality, not a relaxed tolerance.
    manifest={"format":"ZoneSyntheticPlaybackV1","rate":RATE,"appVolume":float(np.float32(.04)),"outside":{"name":outside.name,"sha256":sha(outside),"seconds":7},"tracks":tracks}
    (ref/"manifest.json").write_text(json.dumps(manifest,indent=2),encoding="utf8")
    return manifest
if __name__=="__main__":
    parser=argparse.ArgumentParser();parser.add_argument("report",type=Path)
    print(json.dumps(generate(parser.parse_args().report)))
