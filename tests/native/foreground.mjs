import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { hash } from "./artifactSupport.mjs";

export function resourceSummary(usage) {
  assert.ok(usage.length>=3,"Insufficient samples in phase");
  const first = usage[0], last = usage.at(-1);
  assert.ok(last.time > first.time);
  for (const row of usage) assert.deepEqual(row.pids,first.pids,"Process set changed during CPU sample");
  const median = key => {
    const sizes = usage.map(row=>row[key]).sort((a,b)=>a-b);
    return (sizes[Math.floor((sizes.length-1)/2)] + sizes[Math.floor(sizes.length/2)]) / (2*1024**2);
  };
  return {cpuOneCorePct:(last.cpuSeconds-first.cpuSeconds)*100000/(last.time-first.time),
    workingSetPrivateMiB:median("workingSetPrivate"), privateMiB:median("privateBytes"), dedicatedMiB:median("dedicatedBytes")};
}

// Poll in a separate process so CIM queries do not extend the navigation timeline.
export async function measureForeground(obs, exercise) {
  const monitor = spawn("powershell.exe",["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass",
    "-File",join(import.meta.dirname,"backgroundProcesses.ps1"),"-ProcessId",String(obs.pid),"-Observe"],
    { windowsHide:true, stdio:["ignore","pipe","inherit"] });
  const stopped = new Promise(resolve => {
    monitor.once("error",resolve);
    monitor.once("close",resolve);
  });
  const usage = obs.usage = [];
  let error;
  createInterface({input:monitor.stdout}).on("line",line=>{
    try { usage.push(JSON.parse(line.trim())); } catch (cause) { error = cause; }
  });
  try {
    await exercise();
    assert.equal(monitor.exitCode,null,"Counter observer stopped early");
  } finally {
    monitor.kill();
    const result = await stopped;
    if (result instanceof Error) throw result;
  }
  if (error) throw error;
  const metrics = obs.metrics = {};
  const at = key => obs.phases.find(row=>row.name===key).at;
  for (const name of ["home","stage","paused","homeReturn"]) {
    const start = at(name+" start"), end = at(name+" end");
    metrics[name] = resourceSummary(usage.filter(u=>u.time>=start && u.time<=end));
  }
  // The first cycle contains the long active and paused controls.
  if (obs.cycles>=2) {
    const start = at("enter 1"), end = at("tail 0");
    const repeat = usage.filter(u=>u.time>=start && u.time<=end);
    if (repeat.length>=3) metrics.repeat = resourceSummary(repeat);
  }
  for (const row of obs.phases.filter(r=>r.name.startsWith("tail "))) {
    metrics[row.name] = usage.reduce((a,b)=>Math.abs(a.time-row.at)<Math.abs(b.time-row.at) ? a : b);
  }
  console.log("Metrics",metrics);
}

// Optional read-only calibration folder. The manifest covers every file, including artwork.
export async function checkGallery(folder, tracks) {
  const manifest = JSON.parse(await readFile(folder+".json","utf8"));
  const files = [];
  for (const entry of await readdir(folder,{withFileTypes:true,recursive:true})) {
    assert.ok(entry.isFile() || entry.isDirectory());
    if (entry.isFile()) files.push(join(entry.parentPath,entry.name).slice(folder.length+1).replaceAll("\\","/"));
  }
  assert.deepEqual(files.sort(),Object.keys(manifest).sort());
  assert.equal(files.filter(name=>name.endsWith(".wav")).length,tracks);
  for (const name of files) {
    assert.match(name,/^\d{3}\/(?:Song \d{3}\.wav|cover\.(?:png|jpg))$/);
    assert.equal(hash(await readFile(join(folder,name))),manifest[name],name);
  }
  return hash(JSON.stringify(manifest));
}

export async function exerciseForeground({send, status, initial, cycles, seconds, tail, trace, until, obs}) {
  const frames = obs.phases = [];
  const sample = async name => {
    const view = await send("web","profile");
    const {player,visible,views} = await status();
    assert.ok(visible && views===1 && !view.hidden && view.visible!=="false","Visible WebView required");
    assert.equal(player.key,initial.key);
    assert.equal(player.recoveries,initial.recoveries);
    assert.ok(!frames.length || player.position >= frames.at(-1).position);
    frames.push({name,...view,position:player.position,playing:player.playing});
    trace(name,[view.page,view.canvases.length,view.totals.frames,view.totals.draws,view.totals.lost]);
    return view;
  };
  const hold = async (name,page) => {
    const a=await sample(name+" start");
    await delay(seconds*1000);
    const b=await sample(name+" end");
    assert.equal(a.page,page);
    assert.equal(b.page,page);
    if (name==="stage" && !b.reduced) {
      assert.ok(b.canvases.length && b.totals.draws>a.totals.draws,"WebGL playback did not advance");
    }
    if (name==="paused") {
      assert.equal(b.totals.draws,a.totals.draws,"Paused wall kept rendering");
      assert.ok(!frames.at(-1).playing);
    }
  };
  const change = async (command,page) => {
    await send("web","scene",command);
    await until(async()=> (await send("web","ready")).page===page,"navigate "+page);
  };
  await hold("home","quickplay");
  for (let i=0;i<cycles;i++) {
    await sample("enter "+i);
    await change("nowPlaying","nowPlaying");
    await delay(2200);
    const view = await sample("wall "+i);
    assert.ok(view.canvases.length);
    assert.ok(view.reduced || view.totals.draws>frames.at(-2).totals.draws,"WebGL wall failed to reopen");
    if (!i) {
      await hold("stage","nowPlaying");
      await send("tray","toggle");
      await until(async()=>!(await status()).player.playing,"pause");
      await delay(1800);
      await hold("paused","nowPlaying");
      await send("tray","toggle");
      await until(async()=>(await status()).player.playing,"resume");
      await delay(1100);
    }
    await sample("leave "+i);
    await change("back","quickplay");
    await sample("out "+i);
    await delay(1100);
    const gone=await sample("returned "+i);
    assert.equal(gone.page,"quickplay");
    assert.ok(!gone.pageFlags && !gone.canvases.some(([name])=>name.includes("mosaic")),"Dangling stage");
  }
  const start=performance.now();
  for (const sec of [0,1,5,15,60].filter(s=>s<=tail)) {
    await delay(Math.max(0,start+sec*1000-performance.now()));
    await sample("tail "+sec);
  }
  await hold("homeReturn","quickplay");
  assert.ok(frames.at(-1).playing);
  const { disposable, lost } = frames.at(-1).totals;
  if (disposable) assert.ok(lost >= disposable, "A WebGL drawing buffer survived the return to quickplay");
}
