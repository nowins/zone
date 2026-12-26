// Windows-only, isolated test binary. Compile the actual app modules by path.
// No driver port, production command, system shortcut or shared profile.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { access, copyFile, mkdir, readFile, writeFile, appendFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { checkGallery, exerciseForeground, measureForeground, resourceSummary } from "../../tests/native/foreground.mjs";

const root = resolve(import.meta.dirname, "../..");
const folder = join(root, ".tmp/background-qa");
const workspace = join(folder, "entry");
const target = resolve(process.env.CARGO_TARGET_DIR || join(folder, "target"));
const exe = join(target, "release/zone-background-qa.exe");
const src = join(root, "src-tauri");
const hash = async path => createHash("sha256").update(await readFile(path)).digest("hex");
const read = async path => (await readFile(path, "utf8")).replaceAll("\r","");
const opts = { cwd: root, windowsHide: true };
const suffix = () => randomUUID().replaceAll("-","").slice(0,12);
const manifest = join(folder,"build.json");
assert.equal(process.platform, "win32", "This check requires Windows audio output and WebView2.");

function inject(source, anchor, code) {
  assert.equal(source.split(anchor).length, 2, "Changed driver anchor " + anchor);
  return source.replace(anchor, () => code);
}

async function build() {
  await access(join(root,"dist/index.html"));
  await mkdir(workspace,{recursive:true});
  const id = "com.zone.player.ci.run-bg-" + suffix();
  const config = JSON.parse(await read(join(src, "tauri.conf.json")));
  config.identifier = id;
  config.productName = "Zone Background CI";
  config.build.frontendDist = "../../../dist";
  delete config.build.devUrl;
  config.bundle.active = false;
  config.bundle.resources = {};
  Object.assign(config.app.windows[0], { visible: false, focus: false });
  await writeFile(join(workspace,"tauri.conf.json"), JSON.stringify(config));
  for (const file of ["build.rs","Cargo.lock","capabilities/default.json", ...config.bundle.icon]) {
    await mkdir(dirname(join(workspace, file)), {recursive:true});
    await copyFile(join(src,file),join(workspace,file));
  }
  for (const name of ["background.rs","background.js","foreground.js"]) {
    await copyFile(join(root,"tests/native",name), join(workspace,name));
  }
  const original = await read(join(src,"Cargo.toml"));
  const cargo = original.slice(0,original.indexOf("[workspace]")) +
    '[workspace]\nresolver="2"\n\n[[bin]]\nname="zone-background-qa"\npath="entry.rs"\n\n' +
    original.slice(original.indexOf("[build-dependencies]"));
  await writeFile(join(workspace,"Cargo.toml"), inject(cargo, 'path = "playback"', 'path = "../../../src-tauri/playback"'));
  const source = await read(join(src,"src/lib.rs"));
  const boundary = source.indexOf("use tauri::http");
  const banner = '#[path="../../../src-tauri/src"] mod production {\n' +
    source.slice(0,boundary).replaceAll("mod ", "pub(crate) mod ") + '}\nuse production::*;\ninclude!("background.rs");\n';
  let entry = banner + source.slice(boundary);
  entry = inject(entry, "pub fn run() {", "fn main() {");
  entry = inject(entry, "lyrics_provider::request_lyrics_provider,", "fixture_lyrics_provider,");
  entry = inject(entry, "music::music_decode_beat_window,", "measure_beat_window,");
  const start = entry.indexOf("  let context = tauri::generate_context!();");
  const end = entry.indexOf("  let initial_window_fitted",start);
  assert.ok(start>0 && end>start && entry.slice(start,end).includes("set_process_app_id"));
  entry = entry.slice(0,start) + `
  let mut context = tauri::generate_context!();
  assert_eq!(context.config().identifier, "${id}");
  let nonce = std::env::var("ZONE_QA_RUN").unwrap();
  assert!(nonce.len() == 12 && nonce.bytes().all(|c| c.is_ascii_hexdigit()));
  context.config_mut().identifier += &format!("-{nonce}");
  assert_eq!(context.config().identifier, std::env::var("ZONE_QA_ID").unwrap());
  webview_runtime::configure(&mut context.config_mut().app.windows);
  unsafe {
    windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID(
      &windows::core::HSTRING::from(&context.config().identifier)).unwrap();
  }
` + entry.slice(end);
  entry = inject(entry, "      setup_system_tray(app);", "      setup_system_tray(app);\n      inspect_background(app.handle().clone());");
  // In passive runs exercise the real single-instance callback and rebuild,
  // but let the driver show the window without bringing it to the foreground.
  entry = inject(entry, "  tray::activate(app, true);",
    '  tray::activate(app, std::env::var_os("ZONE_QA_PASSIVE").is_none());');
  const load = ".on_page_load(move |webview, payload| {";
  entry = inject(entry, load, load + `
      if webview.label() == "main" && payload.event() == tauri::webview::PageLoadEvent::Finished {
        observe_document(&webview);
      }
  `);
  assert.ok(!entry.includes("system_media::set_process_app_id"));
  await writeFile(join(workspace,"entry.rs"),entry);
  execFileSync("cargo", ["build","--locked","--release","--features","tauri/custom-protocol","--manifest-path",
    join(workspace,"Cargo.toml"),"--target-dir",target], { ...opts,stdio:"inherit" });
  const metadata = {id, exe, sha256:await hash(exe), entry:await hash(join(workspace,"entry.rs")),
    html:await hash(join(root,"dist/index.html")), head: execFileSync("git",["rev-parse","HEAD"],opts).toString().trim() };
  await writeFile(manifest, JSON.stringify(metadata,null,2));
  console.log(manifest);
}

if (process.argv.includes("--build")) await build();

function option(name, fallback) {
  const index = process.argv.indexOf("--" + name);
  return index > 0 ? process.argv[index+1] : fallback;
}

const powershell = (args) => execFileSync("powershell.exe",
  ["-NoProfile","-NonInteractive",...args],opts).toString().replace(/^\uFEFF/,"").trim();
const shell = id => JSON.parse(powershell(["-ExecutionPolicy","Bypass","-File",
  join(root,"tests/native/captureShellIdentity.ps1"),"-Identifier",id]));
const exists = async path => access(path).then(() => true, () => false);

async function exercise(mode) {
  const { writeWave } = await import("../../tests/native/artifactSupport.mjs");
  const { DatabaseSync } = await import("node:sqlite");
  const artifact = JSON.parse(await read(manifest));
  const nonce = suffix(), id = artifact.id + "-" + nonce;
  const report = join(folder, id);
  const foreground = mode === "foreground";
  const gallery = process.argv.includes("--gallery");
  const sweep = process.argv.includes("--sweep");
  if (sweep) assert.ok(foreground && !gallery);
  const library = gallery ? join(folder,"calibration") : join(report,"music");
  const tail = Number(option("tail","60"));
  const cycles = Number(option("cycles", "1"));
  const idle = Number(option("idle", "30000"));
  const seconds = Number(option("seconds","5"));
  const passive = process.argv.includes("--passive");
  const showWindow = passive || process.argv.includes("--visible");
  const coldStart = process.argv.includes("--cold");
  const burst = process.argv.includes("--burst");
  const prime = process.argv.includes("--prime");
  const settled = process.argv.includes("--settled");
  if (burst) assert.ok(mode==="repeat" && passive && prime && !coldStart && idle===30000 && cycles===4 && seconds<=10,
    "Use --case repeat --cycles 4 --prime --passive with real tray timers");
  const indexReuse = process.argv.includes("--index-reuse");
  const beatReuse = process.argv.includes("--beat-reuse");
  if (beatReuse) assert.ok(mode==="repeat" && coldStart && settled);
  const slowLyrics = indexReuse || process.argv.includes("--slow-lyrics");
  if (indexReuse) assert.ok(["repeat","keep"].includes(mode) && prime && cycles>1);
  const counters = process.argv.includes("--resources");
  if (counters) assert.ok(foreground ? seconds>=12 : seconds>=30 && ["exit","background","keep"].includes(mode),
    "Use at least 12 seconds per foreground phase or 30 seconds of steady playback");
  const librarySize = Number(option("tracks", mode==="queue" ? "32" : "3"));
  if (gallery) assert.ok(foreground || mode==="repeat" || mode==="keep");
  if (foreground) {
    assert.ok(passive && settled && !prime && !coldStart && [0,5,15,60].includes(tail));
    assert.ok(cycles*5+seconds*4+tail<1000,"Use a shorter foreground run");
  }
  assert.ok(Number.isInteger(librarySize) && librarySize>=3 && librarySize<=999);
  if (prime) assert.ok(passive && ["exit","background","repeat","keep","paused","ended"].includes(mode));
  if (mode==="paused") assert.ok(passive,"Use --passive to exercise a real reopen without taking focus");
  if (mode==="ended") assert.equal(librarySize,3);
  const compatibility = mode === "fallback" || mode === "fallback-skip";
  assert.ok(compatibility || foreground || ["listener","background","repeat","keep","queue","exit","system","collection","stage","activation","locked","paused","ended"].includes(mode));
  assert.ok(Number.isInteger(cycles) && cycles >= 1 && cycles <= 200);
  assert.ok(Number.isInteger(idle) && idle >= 200 && idle <= 60000);
  assert.ok(Number.isInteger(seconds) && seconds >= 1 && seconds <= 7200);
  assert.match(id,/^com\.zone\.player\.ci\.run-bg-[a-f0-9]{12}-[a-f0-9]{12}$/);
  assert.equal(await hash(exe), artifact.sha256);
  assert.equal(await hash(join(root,"dist/index.html")), artifact.html, "Build the harness after the frontend");
  for (const dir of [process.env.APPDATA,process.env.LOCALAPPDATA]) assert.ok(!await exists(join(dir,id)));
  const db = join(process.env.APPDATA, id, "zone.sqlite");
  const prod = join(process.env.APPDATA,"com.zone.player","zone.sqlite");
  const production = async () => await exists(prod) ? hash(prod) : null;
  const obs = { artifact, id, mode, cycles, idle, seconds, passive, coldStart, burst, prime, settled, librarySize, slowLyrics, indexReuse, sweep,
    pre:await production(), shellBefore:shell(id),
    fixtures:[], transitions:[], samples:[], restore:[], coldTrees:[], success:false };
  await mkdir(gallery ? report : library,{recursive:true});
  const save = async () => writeFile(join(report,"report.json"),JSON.stringify(obs,null,2));
  console.log(report);
  const first = join(library,"Song 000.wav");
  if (!gallery && (mode === "system" || prime || foreground)) await copyFile(join(root,"app-icon.png"),join(library,"cover.png"));
  const length = mode === "queue" ? 5 : cycles > 1 || mode === "repeat" || foreground ? 1800
    : Math.max(180,seconds + Math.ceil(idle / 1000) + (settled ? 200 : 70));
  if (gallery) obs.gallery=await checkGallery(library,librarySize);
  else obs.fixtures.push(await writeWave(first, {seconds:length,channels:2,sweep}));
  for (let i=1;!gallery && i<librarySize;i++) {
    const path = join(library, "Song " + String(i).padStart(3,"0") + ".wav");
    if (compatibility && i === 1) obs.fixtures.push(await writeWave(path, {seconds:60, channels:4}));
    else if (i>=3 && mode!=="queue") obs.fixtures.push(await writeWave(path,{seconds:.25}));
    else if (mode === "repeat" || length > 180) obs.fixtures.push(await writeWave(path,{seconds:30,channels:2}));
    else { await copyFile(first,path); obs.fixtures.push(await hash(path)); }
  }
  assert.equal(powershell(["-Command","Get-Process -Name zone-player,zone-tray-probe,zone-audio-probe,zone-background-qa -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id; exit 0"]), "", "Another Zone player is active");
  const env = {...process.env,ZONE_QA_RUN:nonce,ZONE_QA_ID:id,ZONE_QA_LIBRARY:library};
  if (passive) env.ZONE_QA_PASSIVE="1";
  else delete env.ZONE_QA_PASSIVE;
  if (slowLyrics) env.ZONE_QA_SLOW_LYRICS="1";
  else delete env.ZONE_QA_SLOW_LYRICS;
  if (indexReuse) env.ZONE_QA_VALID_INDEX="1";
  else delete env.ZONE_QA_VALID_INDEX;
  if (mode === "keep") env.ZONE_KEEP_WEBVIEW="1";
  else delete env.ZONE_KEEP_WEBVIEW;
  const child = spawn(exe,[],{cwd:report,env,windowsHide:true,stdio:"pipe"});
  obs.pid = child.pid;
  console.log("Zone background QA pid",child.pid);
  const pending = new Map();
  const notices = [];
  const trace = (event,data) => {
    const entry = {time:Date.now(),event,data};
    obs.transitions.push(entry);
    console.log(event,JSON.stringify(data));
  };
  const out = join(report,"output.txt");
  child.stderr.on("data",block => void appendFile(out,block));
  let started = false;
  let pendingReplies = 0;
  let startedReplies = 0;
  let abandonedReplies = 0;
  const lines = createInterface({input:child.stdout});
  lines.on("line",line => {
    if (!line.startsWith("@@zone ")) {void appendFile(out,line+"\n");return;}
    const row = JSON.parse(line.slice(7));
    if (row.beatBytes) trace("beat-window",row.beatBytes);
    if (row.fixture) {
      if (row.fixture==="pending") { pendingReplies++; startedReplies++; }
      if (row.fixture==="reply") pendingReplies--;
      trace("fixture",row.fixture);
    }
    if (row.web?.notice) notices.push(row.web);
    if (row.ready) started=true;
    const result = row.web ?? row;
    const request = pending.get(result.nonce);
    if (request && (request.web === Boolean(row.web) || row.result === false)) {
      pending.delete(result.nonce);
      request.complete(result.result);
    }
  });
  child.stdin.on("error", error=>{obs.pipeError=error.message;});
  const ended = new Promise(resolve => child.on("exit", code=>{obs.code=code;resolve(code);}));
  let seq = 0;
  async function send(action,operation,value,timeout=5000) {
    const n = ++seq;
    if (obs.code !== undefined) throw Error("Unexpected exit " + obs.code);
    return new Promise((resolve,reject)=>{
      const timer = setTimeout(()=>{pending.delete(n);reject(Error("No reply: "+action+"/"+operation));},timeout);
      pending.set(n,{web:action==="web",complete: result=>{
        clearTimeout(timer);
        if (result?.error) reject(Error(result.error));
        else resolve(result);
      }});
      child.stdin.write(JSON.stringify({nonce:n,action,operation,value})+"\n");
    });
  }
  async function until(fn,label,ms=12000,period=70) {
    const deadline = performance.now()+ms;
    do {
      const value = await fn();
      if (value) return value;
      await delay(period);
    } while (performance.now()<deadline);
    throw Error("Timeout: "+label);
  }
  const status = async () => {
    const s = await send("status");
    obs.samples.push({time:Date.now(), ...s});
    if (passive && s.foreground) throw Error("Passive QA window took focus");
    if (s.player) assert.equal(s.player.underruns,0,"Audio underrun");
    return s;
  };
  const processes = (measure = false) => JSON.parse(powershell(["-ExecutionPolicy","Bypass","-File",
    join(root,"tests/native/backgroundProcesses.ps1"),"-ProcessId",String(child.pid),...(measure ? ["-Counters"] : [])]));
  const waitStatus = (predicate,label,ms,period) => until(async () => {
    const s = await status();
    return predicate(s) && s;
  },label,ms,period);
  const isReady = async () => {
    let value;
    try {value = await send("web","ready",undefined,800);} catch {return false;}
    return value?.ready && value;
  };
  const snapshot = () => {
    const connection = new DatabaseSync(db,{readOnly:true});
    try {
      connection.exec("PRAGMA busy_timeout = 5000; BEGIN");
      const query = table => connection.prepare("SELECT * FROM music_"+table).all();
      return {playback:query("playback_state"),sessions:query("play_sessions"),
        history:query("play_history"),stats:query("track_stats")};
    } finally {connection.close();}
  };
  const quit = async () => {
    if (obs.code === undefined) child.stdin.end(JSON.stringify({action:"quit"})+"\n");
    let timer;
    const code=await Promise.race([ended,new Promise(resolve=>{timer=setTimeout(()=>resolve("timeout"),15000);})]);
    clearTimeout(timer);
    if (code==="timeout") {child.kill();await ended;}
    assert.equal(code,0,"Tray exit");
  };
  try {
    await until(()=>started,"host setup",30000);
    await until(isReady,"fresh UI");
    const queue = await send("web","scan",mode==="queue"?"all":"off",60000);
    assert.equal(queue.length, librarySize);
    const cold = await waitStatus(s=>s.player?.id===queue[0] && s.player.position>0 && !s.player.playing,"cold restore");
    assert.ok(cold.player.managed && cold.player.volume<.001);
    assert.ok(cold.canDetach,"independent SMTC owner");
    await until(isReady,"music UI");
    if (prime || foreground) {
      assert.ok(await send("passive"));
      assert.ok(await send("web","frame"));
    }
    assert.equal(await send("web","play"),true);
    const initial = (await waitStatus(s=>s.player?.playing && s.player.position>1.4,"music output")).player;
    trace("play",initial.key);
    if (prime) {
      await send("web","scene","nowPlaying");
      await until(async()=> (await isReady())?.page==="nowPlaying","populated player view");
      await delay(5000);
      assert.ok((await status()).visible);
      trace("primed", librarySize);
    }
    obs.attached = processes();
    assert.ok(obs.attached.webviews > 0);
    const action = async (type,op,predicate,value) => {
      await send(type,op,value);
      const {player} = await waitStatus(s=>s.player && predicate(s.player),type+" "+op);
      trace(type+" "+op, [player.key,player.position,player.playing]);
      return player;
    };
    if (mode==="locked") {
      // Create a reversible write lock only in this run's isolated library.
      const lock = new DatabaseSync(db);
      let timer;
      try {
        lock.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
        timer = setTimeout(()=>lock.exec("ROLLBACK"),2000);
        const at = performance.now();
        const released = await send("detach-listener",undefined,undefined,6000);
        const elapsed = performance.now()-at;
        trace("busy detach",{released,elapsed});
        assert.equal(released,false,"A locked writer must veto detach");
        assert.ok(elapsed<1500,"Waiting on a database lock blocked transport");
        const paused = await action("tray","toggle",p=>!p.playing);
        assert.equal(paused.key,initial.key);
        assert.ok(lock.isTransaction,"Transport should work before the lock clears");
      } finally {
        clearTimeout(timer);
        if (lock.isTransaction) lock.exec("ROLLBACK");
        lock.close();
      }
      await action("smtc","play",p=>p.playing);
    }
    async function closeView(ms, retain = mode==="keep") {
      await until(isReady,"view ready");
      await delay(450);
      const before=await status();
      assert.ok(before.player.playing && before.attached);
      trace("close",ms);
      await send("web","close",ms);
      if (retain) {
        await delay(ms+(burst ? 3500 : 500));
        const {attached,views,visible}=await status();
        assert.ok(attached && views===1 && !visible);
      } else {
        const limit=ms===30000 && obs.restore.length ? 60000 : ms;
        const off=await waitStatus(s=>!s.attached && !s.views && s.player?.playing,"destroy last WebView",limit+10000,ms>2000?400:70);
        if (mode!=="queue") assert.equal(off.player.key,before.player.key);
        trace("detached",off.player.position);
        abandonedReplies += pendingReplies;
      }
    }
    async function restoreWarm() {
      const before=(await status()).player;
      const origin=Date.now();
      assert.ok(await send("passive"));
      const at=await until(()=>send("web","frame"),"visible warm controls");
      const current=await status();
      assert.ok(current.visible && current.player?.playing);
      assert.equal(current.player.key,before.key);
      assert.equal(current.player.revision,before.revision);
      assert.ok(current.player.position>=before.position);
      obs.restore.push({visible:true,frame:at-origin});
      trace("warm frame",at-origin);
    }
    async function restore(visible,playing=true) {
      const before=(await status()).player;
      assert.equal(before.playing,playing);
      notices.length=0;
      const origin=Date.now();
      const at=performance.now();
      if (mode==="activation") {
        // A second launch uses precisely this run's identity. It must signal
        // the existing player and exit without opening another audio device.
        const second=spawn(exe,[],{cwd:report,env,windowsHide:true,stdio:"ignore"});
        let timer;
        const exit=await Promise.race([new Promise(resolve=>second.once("exit", resolve)),
          new Promise(resolve=>{timer=setTimeout(()=>resolve("timeout"),10000);})]);
        clearTimeout(timer);
        if (exit==="timeout") second.kill();
        assert.equal(exit,0);
      } else {
        await send(visible && !passive ? "show" : "warm");
      }
      if (passive) await until(()=>send("passive"),"passive window",12000,8);
      const shown = Date.now() - origin;
      const dom = await until(()=>notices.find(item=>item.notice==="dom"),"replacement DOM",16000,10);
      const web = await until(isReady,"replacement UI",16000,25);
      const resumed=await waitStatus(s=>s.attached && s.views===1 && s.player?.playing===playing,"reattach");
      assert.equal(resumed.visible,visible);
      const ready = dom.time-origin;
      const frame = visible ? (await until(()=>notices.find(item=>item.notice==="frame"),"interactive frame")).time-origin : undefined;
      const elapsed=performance.now()-at;
      assert.equal(web.resume,true);
      if (prime) assert.equal(web.page,"nowPlaying","Restore the primed surface");
      assert.ok(!web.element && !web.playing,"HTML audio must stay idle");
      assert.equal(resumed.player.key,before.key);
      assert.equal(resumed.player.revision,before.revision);
      if (!playing) assert.equal(resumed.player.position,before.position);
      assert.ok(resumed.player.position>=before.position && resumed.player.position-before.position <= elapsed/1000+.1);
      assert.equal(resumed.player.recoveries,before.recoveries);
      obs.restore.push({ready,elapsed,visible,frame,shown,origin,
        document:dom.origin-origin,response:dom.response,parsed:dom.parsed,loaded:dom.loaded});
      trace("restored", [Math.round(ready),Math.round(elapsed),resumed.player.position]);
      assert.ok(await send("web","stale",{key:initial.key,lease:initial.key}));
      return web;
    }
    let focus;
    if (mode==="collection") {
      await send("web","scene","collection");
      await until(async()=> (await isReady())?.page==="collection","collection route");
      await delay(600);
      await send("web","scene","songs");
      await until(async()=> (await isReady())?.row,"song rows");
      await send("web","scene","focus");
      focus=(await isReady()).focus;
      assert.ok(focus);
    }
    if (mode==="stage") {
      await send("web","scene","nowPlaying");
      await until(async()=> (await isReady())?.page==="nowPlaying","stage route");
      await send("web","scene","collapse");
      await until(async()=> (await isReady())?.queue==="false","hide queue");
      await send("web","scene","lyrics");
      await until(async()=> (await isReady())?.lyrics,"stage lyrics");
    }
    if (mode==="paused") {
      const show = async () => {
        assert.ok(await send("passive"));
        await until(async()=> (await isReady())?.hidden===false,"visible original view");
      };
      await show();
      const paused = await action("tray","toggle",p=>!p.playing);
      await send("web","close",idle);
      await delay(idle+900);
      const held = await status();
      assert.ok(held.attached && held.views===1 && !held.visible && !held.player.playing);
      assert.equal(held.player.position,paused.position);
      assert.ok(processes().webviews>0);
      trace("paused view retained",paused.position);
      await show();
      await send("web","play");
      await waitStatus(s=>s.player?.playing && s.player.position>paused.position,"resume original view");
      await send("web","close",idle);
      await waitStatus(s=>!s.visible,"hide before reactivation");
      await show();
      await delay(idle+900);
      const kept = await status();
      assert.ok(kept.attached && kept.views===1 && kept.visible && kept.player.playing);
      assert.equal(kept.player.key,initial.key);
      assert.equal((await isReady()).resume,false);
      trace("early activation retained",kept.player.position);
    }
    if (mode==="listener") {
      assert.ok(await send("detach-listener"));
      assert.equal((await status()).views,1);
    } else if (!foreground) await closeView(idle);
    if (settled) {
      const connection = new DatabaseSync(db,{readOnly:true});
      try {
        connection.exec("PRAGMA busy_timeout = 5000");
        const analyzed = connection.prepare("SELECT COUNT(*) AS n FROM music_feature_jobs WHERE status='done'");
        await until(()=>analyzed.get().n===librarySize,"acoustic analysis finished",150000,500);
        trace("analysis completed", librarySize);
      } finally { connection.close(); }
    }
    trace("steady",mode);
    const steady=performance.now();
    const usage = [];
    let measureAt = steady + 4000;
    if (foreground) {
      const exercise = () => exerciseForeground({send,status,initial,cycles,seconds,tail,trace,until,obs});
      if (counters) await measureForeground(obs,exercise);
      else await exercise();
    }
    while (!foreground && performance.now()-steady<seconds*1000) {
      const s=mode==="queue"
        ? await waitStatus(s=>s.player?.playing,"next track after natural end",500,12)
        : await status();
      assert.ok(s.player?.playing);
      if (!["listener","keep"].includes(mode)) assert.equal(s.views,0);
      if (counters && performance.now()>=measureAt) {
        const sample = processes(true);
        assert.equal(sample.webviews>0, mode==="keep");
        usage.push(sample);
        measureAt += Math.max(8000,seconds*1000/15);
      }
      await delay(950);
    }
    trace("steady-end",seconds);
    const retained = foreground || ["listener","keep"].includes(mode);
    obs.background = await until(() => {
      const tree = processes();
      return (tree.webviews > 0) === retained && tree;
    }, "WebView2 process tree",12000,300);
    trace("tree",obs.background);
    if (counters && !foreground) {
      obs.usage=usage;
      obs.metrics=resourceSummary(usage);
      trace("metrics",obs.metrics);
    }
    if (foreground) {
      assert.equal(obs.phases.at(-1).page,"quickplay");
    } else if (mode==="collection" || mode==="stage" || mode==="activation") {
      if (mode==="collection") {
        // This change happens without a single live view listener.
        await copyFile(first, join(library,"WhileAway.wav"));
        await delay(500);
      }
      const web = await restore(mode==="activation" || showWindow);
      if (mode==="collection") {
        assert.equal(web.page,"collection");
        await until(async()=> (await isReady())?.focus===focus,"preserve collection focus");
        await until(async()=> (await send("web","tracks")).includes("WhileAway"),"replay the file event",25000,400);
        assert.equal((await status()).player.key,initial.key);
      }
      if (mode==="stage") {
        assert.equal(web.page,"nowPlaying");
        assert.equal(web.queue,"false");
        assert.ok(web.lyrics);
      }
    } else if (mode==="paused" || mode==="ended") {
      if (mode==="paused") {
        await action("tray","toggle",p=>!p.playing);
        await action("smtc","seek",p=>!p.playing && p.position===12,12);
      } else {
        await action("tray","next",p=>p.id===queue[1] && p.playing);
        const last = await action("smtc","next",p=>p.id===queue[2] && p.playing);
        await action("smtc","seek",p=>p.position>last.duration-2,last.duration-1.25);
        await waitStatus(s=>s.player?.id===last.id && !s.player.playing && s.player.position>=last.duration-.05,"queue drained");
        await until(()=>snapshot().sessions.some(s=>s.track_id===last.id && s.outcome==="completed"),"settled final listen");
      }
      await restore(showWindow,false);
      await send("web","play");
      const live = await waitStatus(s=>s.player?.playing && (mode==="paused"
        ? s.player.key===initial.key && s.player.position>12 && s.player.position<15
        : s.player.id===queue[2] && s.player.position>0 && s.player.position<3),"explicit resume from a stopped window");
      trace("explicit resume",live.player.position);
    } else if (mode==="keep" && passive) {
      for (let i=0;i<cycles;i++) {
        if (i>0) await closeView(idle);
        await restoreWarm();
      }
    } else if (burst) {
      await restore(true);
      for (let i=1;i<cycles;i++) {
        await closeView(idle,true);
        await restoreWarm();
      }
    } else if (mode==="repeat") {
      if (coldStart) obs.coldTrees.push(obs.background);
      for (let i=0;i<cycles;i++) {
        if (i>0) {
          await closeView(idle);
          if (coldStart) {
            await delay(2000);
            const tree = await until(()=>{
              const boundary = processes();
              return !boundary.webviews && boundary;
            },"cold process boundary",12000,300);
            obs.coldTrees.push(tree);
          }
        }
        await restore(showWindow);
        if (i%10===0) await save();
      }
      if (coldStart) {
        assert.equal(obs.coldTrees.length,cycles);
        assert.ok(obs.coldTrees.every(tree=>tree.host===child.pid && tree.webviews===0));
      }
    } else if (mode==="system") {
      const os = (action="read", seconds=0) => {
        const result = JSON.parse(powershell(["-ExecutionPolicy","Bypass","-File",
          join(root,"tests/native/backgroundSystemMedia.ps1"),"-Id",id,"-ProcessId",String(child.pid),
          "-Action",action,"-Seconds",String(seconds)]));
        trace("Windows "+action, result);
        assert.equal(result.ID,id);
        if (action !== "read") assert.ok(result.Accepted);
        return result;
      };
      const playing=os();
      assert.equal(playing.Title,"Song 000");
      assert.equal(playing.Artist,"未知艺术家");
      assert.ok(playing.Cover && playing.Status==="Playing" && playing.Next && !playing.Previous);
      assert.ok(playing.Position>0 && playing.Duration===length);
      os("pause");
      await waitStatus(s=>!s.views && !s.player?.playing,"Windows pause");
      os("seek",24);
      await waitStatus(s=>!s.views && s.player?.position===24,"Windows seek");
      const paused=os();
      assert.equal(paused.Status,"Paused");
      assert.equal(paused.Position,24);
      os("play");
      await waitStatus(s=>!s.views && s.player?.position>24.2,"Windows resume");
      os("next");
      await waitStatus(s=>!s.views && s.player?.id===queue[1],"Windows next");
      const next=os();
      assert.equal(next.Title,"Song 001");
      assert.ok(next.Cover && next.Previous && next.Status==="Playing");
      os("previous");
      await waitStatus(s=>!s.views && s.player?.id===queue[0],"Windows previous");
      await restore(showWindow);
      const back=os();
      assert.ok(back.Title==="Song 000" && back.Cover && back.Status==="Playing");
    } else if (compatibility) {
      if (mode==="fallback") {
        await send("smtc","seek",length-6);
        await waitStatus(s=>s.views===1 && s.attached && s.player?.id===queue[0],"compatibility prewarm");
      } else {
        await send("tray","next");
        await waitStatus(s=>s.views===1 && s.attached,"unpredicted compatibility handoff");
      }
      await until(async()=>{const web=await isReady();return web?.element && web.playing;},"real compatibility output");
      assert.equal((await status()).player,null);
      await until(()=>snapshot().sessions.some(s=>s.track_id===queue[1]),"one compatibility listen");
      trace("fallback",true);
    } else if (mode==="listener" || mode==="background") {
      const pause=await action("tray","toggle",p=>!p.playing);
      await delay(240);
      assert.equal((await status()).player.position,pause.position);
      await action("smtc","seek",p=>!p.playing && p.position===12,12);
      await action("smtc","play",p=>p.playing && p.position>12.2);
      await action("tray","next",p=>p.id===queue[1] && p.playing);
      await action("smtc","previous",p=>p.id===queue[0] && p.playing);
      await action("smtc","seek",p=>p.position>length-2,length-1.25);
      await waitStatus(s=>s.player?.id===queue[1] && s.player.playing,"natural transition",5000);
      trace("natural",queue[1]);
      if (mode==="background") await restore(showWindow);
    }
    obs.running = snapshot();
    if (obs.restore.length) {
      obs.rebuilt = processes();
      assert.ok(obs.rebuilt.webviews > 0);
      const distribution = key => {
        const values = obs.restore.map(sample=>sample[key]).filter(Number.isFinite).sort((a,b)=>a-b);
        if (!values.length) return null;
        const at = fraction => values[Math.ceil(fraction*values.length)-1];
        return {count:values.length, p50:at(.5), p95:at(.95), p99:at(.99), max:at(1)};
      };
      obs.latencyMs = {dom:distribution("ready"),interactiveFrame:distribution("frame")};
      trace("latency",obs.latencyMs);
    }
    if (burst) {
      const start=performance.now();
      await closeView(idle);
      const wait=performance.now()-start;
      trace("delayed release",wait);
      assert.ok(wait>=60000 && wait<71000);
      obs.retired=await until(()=>{
        const tree=processes();
        return !tree.webviews && tree;
      },"retire after return burst",12000,300);
      assert.equal(obs.retired.host,child.pid);
    }
    await quit();
    obs.final = snapshot();
    if (beatReuse) {
      const sizes = obs.transitions.filter(item=>item.event==="beat-window").map(item=>item.data);
      assert.equal(sizes.length,cycles+1,"Expect one verified analysis per live view");
      assert.ok(sizes[0]>24 && sizes.slice(1).every(n=>n===24),"Unchanged file must only return the version header after reconnect");
    }
    if (slowLyrics) {
      obs.provider = { startedReplies, abandonedReplies };
      assert.ok(startedReplies, "Slow index fixture never started");
      assert.equal(abandonedReplies,0,"Retired a view with a pending index reply");
      if (indexReuse) assert.equal(startedReplies,1,"Reloaded the index for an identical query");
    }
    const rows = obs.final.sessions;
    assert.equal(new Set(rows.map(s=>s.id)).size,rows.length);
    if (["background","listener"].includes(mode)) assert.equal(rows.length,4);
    if (foreground || ["repeat","exit","keep","collection","stage","activation","locked","paused"].includes(mode)) assert.equal(rows.length,1);
    if (mode==="ended") {
      const ordered = rows.slice().sort((a,b)=>a.started_at-b.started_at);
      assert.deepEqual(ordered.map(s=>s.track_id),[...queue,queue[2]]);
      // The DB counts a skip only inside the early window. A rapid second advance is a replacement.
      const first = ordered[0];
      assert.ok(first.end_position_ms >= 3000 && first.end_position_ms < first.duration_ms / 2);
      const firstOutcome = first.end_position_ms < Math.max(15000, Math.round(first.duration_ms * .2)) ? "skipped" : "stopped";
      assert.ok(ordered[1].end_position_ms < 3000);
      assert.deepEqual(ordered.map(s=>s.outcome),[firstOutcome,"replaced","completed","stopped"]);
    }
    assert.ok(rows.length && rows.every(s=>s.ended_at!=null),"A listen was not closed");
    if (compatibility) {
      assert.deepEqual(rows.map(s=>s.track_id).sort(),queue.slice(0,2).sort());
      assert.equal(rows.find(s=>s.track_id===queue[1]).outcome,"stopped");
      assert.equal(rows.find(s=>s.track_id===queue[0]).outcome,mode==="fallback"?"completed":"skipped");
    }
    if (mode==="queue") {
      assert.ok(rows.length>=Math.floor(seconds/6),"Queue stopped");
      const chronological = rows.slice().sort((a,b)=>a.started_at-b.started_at);
      for (const [i, row] of chronological.entries()) {
        assert.equal(row.track_id, queue[i % queue.length]);
        if (i===chronological.length-1) break;
        assert.equal(row.outcome,"completed");
        assert.ok(Math.abs(row.listened_ms + row.start_position_ms - row.duration_ms)<=30);
      }
    }
    obs.success=true;
  } catch (err) {
    obs.error=err.stack;
    throw err;
  } finally {
    if (obs.code===undefined) {
      try {obs.ui=await send("web","ready",undefined,1200);} catch {}
      try {await quit();} catch(e) {obs.exitError=e.message;}
    }
    obs.post=await production();
    obs.shellAfter=shell(id);
    obs.isolated=obs.pre===obs.post && JSON.stringify(obs.shellBefore)===JSON.stringify(obs.shellAfter);
    await save();
    assert.equal(obs.post,obs.pre,"Production DB changed");
    assert.deepEqual(obs.shellAfter,obs.shellBefore,"Shell changed");
    if (gallery) assert.equal(await checkGallery(library,librarySize),obs.gallery);
    for(let i=0;i<obs.fixtures.length;i++) {
      assert.equal(await hash(join(library,"Song "+String(i).padStart(3,"0")+".wav")),obs.fixtures[i]);
    }
  }
  console.log("Passed",mode,obs.final.sessions.length,"listens",obs.restore.length,"restores");
}

if (process.argv.includes("--case")) await exercise(option("case"));
