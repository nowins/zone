import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile, stat, rename } from 'node:fs/promises';
import { join, resolve, dirname, basename } from 'node:path';
import { hash, validateArtifact, verifyShellIsolation, writeWave } from './native/artifactSupport.mjs';

if (process.platform !== 'win32') throw Error('Native artifact smoke requires a Windows desktop and WebView2.');
const root = resolve(import.meta.dirname, '..');
const realAudio = process.argv.includes('--real-audio-calibration');
const homeLayout = process.argv.includes('--home-layout');
const localWhisper = process.argv.includes('--local-whisper') || process.argv.includes('--local-whisper-backend');
const musicScenarioFlags = ['--identity-confirmation','--identity-transport','--listen-evidence','--smartdj-context',
  '--queue-intent','--queue-occurrence','--queue-occurrence-old','--asset-lifecycle','--incomplete-audio','--search-journey','--quickplay-offline-journey'];
// Calibration deliberately plays only generated synthetic fixtures and captures
// only this isolated executable/its verified WebView tree. No ordinary smoke,
// CI, or other journey may trigger this path.
if (realAudio && (process.env.ZONE_REAL_AUDIO_APPROVED !== 'isolated-synthetic-only' ||
  !process.argv.includes('--manifest') || !process.argv.includes('--report') ||
  [...musicScenarioFlags,'--home-layout','--local-whisper','--local-whisper-backend','--resources','--faults',
    '--handoff','--journey','--baselines','--mosaic'].some(flag=>process.argv.includes(flag))))
  throw Error('Audio calibration requires separate authorization, explicit artifact/report, and no other scenario.');
if (homeLayout && [...musicScenarioFlags,'--local-whisper','--local-whisper-backend','--resources','--faults','--handoff',
  '--journey','--baselines','--mosaic'].some(flag=>process.argv.includes(flag))) throw Error('Home layout uses an independent generated media fixture.');
if (localWhisper && (musicScenarioFlags.some(flag=>process.argv.includes(flag)) ||
  (process.argv.includes('--local-whisper') && process.argv.includes('--local-whisper-backend'))))
  throw Error('Local Whisper uses an independent synthetic podcast fixture.');
const assetLifecycle = process.argv.includes('--asset-lifecycle');
const queueOccurrenceOld = process.argv.includes('--queue-occurrence-old');
const queueOccurrence = queueOccurrenceOld || process.argv.includes('--queue-occurrence');
const queueIntent = queueOccurrence || process.argv.includes('--queue-intent');
const listenEvidence = process.argv.includes('--listen-evidence');
const smartDjContext = process.argv.includes('--smartdj-context');
const identityTransport = process.argv.includes('--identity-transport');
const identityConfirmation = process.argv.includes('--identity-confirmation');
const searchJourney = process.argv.includes('--search-journey');
const quickplayOfflineJourney = process.argv.includes('--quickplay-offline-journey');
const taggedJourney = searchJourney || quickplayOfflineJourney;
if (searchJourney && quickplayOfflineJourney) throw Error('Run tagged journeys independently.');
if (taggedJourney && (!process.argv.includes('--search-fixture') || !process.argv.includes('--manifest') ||
  !process.argv.includes('--report') || ['--identity-confirmation','--identity-transport','--listen-evidence',
  '--smartdj-context','--queue-intent','--queue-occurrence','--queue-occurrence-old','--asset-lifecycle','--incomplete-audio',
  '--resources','--faults','--handoff','--journey','--baselines','--mosaic'].some(flag=>process.argv.includes(flag)))) {
  throw Error('Tagged journey requires explicit immutable fixture, artifact, and report; run independently.');
}
if (identityConfirmation && ['--identity-transport','--listen-evidence','--smartdj-context','--queue-intent','--queue-occurrence','--queue-occurrence-old','--asset-lifecycle','--incomplete-audio','--resources','--faults','--handoff','--journey','--baselines','--mosaic'].some(flag => process.argv.includes(flag))) throw Error('Identity confirmation uses a dedicated M4A fixture.');
if (identityTransport && ['--identity-confirmation','--listen-evidence','--smartdj-context','--queue-intent','--queue-occurrence','--queue-occurrence-old','--asset-lifecycle','--incomplete-audio','--resources','--faults','--handoff','--journey','--baselines','--mosaic'].some(flag => process.argv.includes(flag))) throw Error('Identity transport uses a dedicated audio fixture.');
if (listenEvidence && ['--identity-confirmation','--identity-transport','--smartdj-context','--queue-intent','--queue-occurrence','--queue-occurrence-old','--asset-lifecycle','--incomplete-audio','--resources','--faults','--handoff','--journey','--baselines','--mosaic'].some(flag => process.argv.includes(flag))) throw Error('Listen evidence uses its own isolated audio fixture.');
if (smartDjContext && ['--identity-confirmation','--identity-transport','--listen-evidence','--queue-intent','--queue-occurrence','--queue-occurrence-old','--asset-lifecycle','--incomplete-audio','--resources','--faults','--handoff','--journey','--baselines','--mosaic'].some(flag => process.argv.includes(flag))) throw Error('SmartDJ context uses its own fixture and isolated profile.');
if (queueIntent && ['--asset-lifecycle', '--incomplete-audio', '--resources', '--faults', '--handoff', '--journey', '--baselines', '--mosaic'].some(flag => process.argv.includes(flag))) throw Error('Queue intent uses an independent fixture and isolated profile.');
const incompleteAudio = process.argv.includes('--incomplete-audio');
if (incompleteAudio && !assetLifecycle) throw Error('Use --incomplete-audio with --asset-lifecycle.');
if (assetLifecycle && ['--resources', '--faults', '--handoff', '--journey', '--baselines', '--mosaic'].some(flag => process.argv.includes(flag))) {
  throw Error('Asset lifecycle uses its own two-file fixture and destructive isolated clear case; run independently.');
}
const argument = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? fallback : process.argv[i + 1]; };
const suppliedManifest = argument('manifest', undefined);
const manifestPath = suppliedManifest ?? JSON.parse(await readFile(join(root, '.tmp/ci-native/latest.json'), 'utf8')).manifest;
const { manifest, executable } = await validateArtifact(resolve(manifestPath));
const report = resolve(argument('report', join(dirname(dirname(executable)), 'smoke')));
if ((assetLifecycle || queueIntent || listenEvidence || smartDjContext || identityTransport || identityConfirmation || taggedJourney || realAudio) && existsSync(report)) throw Error('This scenario requires a fresh report directory.');
await mkdir(report, { recursive: true });
const driverPath = resolve(argument('driver', join(root, '.tmp/ci-tools/msedgedriver.exe')));
if (!existsSync(driverPath)) throw Error('Run scripts/ci/setup-webdriver.ps1 first.');
// Refuse existing profiles before launching anything, even on a developer machine.
const dataDirectory = join(process.env.APPDATA, manifest.identifier);
const localDirectory = join(process.env.LOCALAPPDATA, manifest.identifier);
if ([dataDirectory, localDirectory].some(existsSync)) throw Error('CI application data already exists; build a fresh isolated identity.');
function captureShellIdentity() {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    join(root, 'tests/native/captureShellIdentity.ps1'), '-Identifier', manifest.identifier],
  { windowsHide: true, encoding: 'utf8', timeout: 30000 });
  if (result.status !== 0) throw Error(`Cannot capture Shell identity without mutation: ${result.stderr}`);
  return JSON.parse(result.stdout.replace(/^\uFEFF/, ''));
}
const shellBefore = captureShellIdentity();
await writeFile(join(report, 'shell-before.json'), JSON.stringify(shellBefore, null, 2));
const media = join(report, 'media');
await mkdir(media);
const child = join(media, 'Child');
if (assetLifecycle) await mkdir(child);
const primary = quickplayOfflineJourney ? join(media,'primary') : media;
if (quickplayOfflineJourney) await mkdir(primary);
const searchFixture=taggedJourney?await (await import('./native/musicSearchFixture.mjs')).copySearchFixture(argument('search-fixture'),primary):null;
if (quickplayOfflineJourney) {
  // Split this run's own verified fixture copies into two independent
  // library sources. The original manifest and its files are never moved.
  const available = join(media,'available'); await mkdir(available);
  const from = searchFixture.paths.at(-1), to = join(available, basename(from));
  assert.equal(dirname(from),primary);
  await rename(from,to); searchFixture.paths[searchFixture.paths.length-1]=to;
}
const realAudioFixture = realAudio ? await (await import('./native/audio/real-audio.mjs')).makeRealAudioFixture(report) : null;
const paths = realAudioFixture ? realAudioFixture.paths : searchFixture ? searchFixture.paths : identityConfirmation ? ['Accept new.m4a','Confirm same.m4a'].map(name=>join(media,name)) : identityTransport ? ['Native','Compatible','Successor'].map(name => join(media, name + '.wav')) : listenEvidence ? ['Long','Short','Successor'].map(name => join(media, name + '.wav')) : (queueIntent || smartDjContext) ? [...'ABCDEFGH'].map(name => join(media, name + '.wav')) : [join(media, 'CI Sample One.wav'), join(assetLifecycle ? child : media, 'CI Sample Two.wav')];
const fixtureWriter = identityConfirmation ? async path=>{
  const bytes=await readFile(join(root,'tests/fixtures/track-identity/Encoded.m4a'));await writeFile(path,bytes);return hash(bytes);
} : smartDjContext ? (await import('./native/musicSmartDjContext.mjs')).writeSmartDjWave : writeWave;
const originalHashes = realAudioFixture ? realAudioFixture.originalHashes : searchFixture ? searchFixture.originalHashes : await Promise.all(paths.map((path, i) => fixtureWriter(path, identityTransport ? { seconds: [85, 85, 8][i], channels: i === 1 ? 4 : 1 } : listenEvidence ? { seconds: [85, 5, 8][i] } : (assetLifecycle || queueIntent || smartDjContext) ? { seconds: 30 + i } : {})));
const server = createServer();
await new Promise(yes => server.listen(0, '127.0.0.1', yes));
const port = server.address().port;
await new Promise(yes => server.close(yes));
const address = `http://127.0.0.1:${port}`;
const log = createWriteStream(join(report, 'webdriver-stdio.log'));
const driver = spawn(driverPath, [`--port=${port}`, '--host=127.0.0.1', '--allowed-ips=127.0.0.1', '--verbose', `--log-path=${join(report, 'webdriver.log')}`], {
  windowsHide: true, env: { ...process.env, TAURI_WEBVIEW_AUTOMATION: 'true' }, stdio: ['ignore', 'pipe', 'pipe'],
});
driver.stdout.pipe(log, { end: false }); driver.stderr.pipe(log, { end: false });
let driverError;
driver.on('error', error => { driverError = error; });
let session;
let mayOwnAssetProcess = false;
const steps = [];
const assetDeadline = (assetLifecycle || queueIntent || listenEvidence || smartDjContext || identityTransport || identityConfirmation || taggedJourney || homeLayout || localWhisper || realAudio) ? Date.now() + 12 * 60_000 : Infinity;
const outcome = { sourceSha: manifest.sourceSha, executableSha256: manifest.executableSha256, identifier: manifest.identifier,
  startedAt: new Date().toISOString(), ok: false, steps,
  coverage: { core: false, sqliteLock: false, unavailableSource: false, shellIsolation: false },
  boundaries: ['No audible-output, device-switch, sleep, installer, Store signing or upgrade claims.',
    'Real release executable, WebView2, Rust commands, SQLite and local audio protocol; no IPC mocks or replacement frontend.'] };
async function record(name, details = {}) { steps.push({ name, at: new Date().toISOString(), ...details }); console.log(name); }
async function request(method, path, body, timeout = 90000) {
  if (driverError) throw driverError;
  if (method !== 'DELETE' && (assetLifecycle || queueIntent || listenEvidence || smartDjContext || identityTransport || identityConfirmation || taggedJourney || homeLayout || localWhisper || realAudio)) {
    const remaining = assetDeadline - Date.now();
    if (remaining <= 0) throw Error('Isolated native scenario exceeded its 12-minute deadline.');
    timeout = Math.min(timeout, remaining);
  }
  const response = await fetch(address + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(timeout) });
  const value = await response.json();
  if (!response.ok || value.value?.error) throw Error(`${method} ${path}: ${JSON.stringify(value.value ?? value)}`);
  return value.value;
}
async function until(check, label, timeout = 30000) {
  const end = Date.now() + timeout; let last;
  do {
    try { const value = await check(); if (value) return value; } catch (error) { last = error; }
    await new Promise(yes => setTimeout(yes, 200));
  } while (Date.now() < end);
  throw Error(`${label} timed out${last ? `: ${last.message}` : ''}`);
}
const command = (method, path, body) => request(method, `/session/${session}${path}`, body);
const script = (fn, ...args) => command('POST', '/execute/sync', { script: `return (${fn.toString()})(...arguments);`, args });
async function asynchronous(fn, ...args) {
  const result = await command('POST', '/execute/async', { script: `const done = arguments[arguments.length - 1];
    Promise.resolve().then(() => (${fn.toString()})(...Array.from(arguments).slice(0,-1)))
      .then(value => done({ok:true,value}), error => done({ok:false,error:String(error)}));`, args });
  if (!result.ok) throw Error(result.error);
  return result.value;
}
const invoke = (name, args = {}) => asynchronous((command, args) => window.__TAURI_INTERNALS__.invoke(command, args), name, args);
async function click(using, value) {
  await until(async () => {
    const element = await command('POST', '/element', { using, value });
    const id = element['element-6066-11e4-a52e-4f735466cecf'];
    await command('POST', `/element/${id}/click`, {});
    return true;
  }, value);
}
const clickText = (scope, text) => click('xpath', `${scope}//button[normalize-space(.)='${text}']`);
async function screenshot(name) {
  const bytes = await command('GET', '/screenshot');
  await writeFile(join(report, `${name}.png`), Buffer.from(bytes, 'base64'));
}
function ownedProcesses() {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "@(Get-CimInstance Win32_Process -Filter \"Name='zone-player.exe'\" | Where-Object { $_.ExecutablePath -eq $env:ZONE_CI_TEST_APP } | Select-Object -ExpandProperty ProcessId) | ConvertTo-Json -Compress"],
  { windowsHide: true, env: { ...process.env, ZONE_CI_TEST_APP: executable }, encoding: 'utf8', timeout: 15000 });
  if (result.status !== 0) throw Error(`Cannot inspect the owned application process: ${result.stderr}`);
  const value = result.stdout.trim() ? JSON.parse(result.stdout) : [];
  return Array.isArray(value) ? value : [value];
}
async function assertOfflineFixture() {
  assert.equal(session, undefined, 'Fixture write requires an ended WebDriver session.');
  // The driver server may stay idle within this one test run. No application
  // or browser using this run's isolated profile may survive into the write.
  await until(() => {
    const result = spawnSync('powershell.exe', ['-NoProfile','-Command', `
      $data=(Resolve-Path -LiteralPath $env:ZONE_CI_FIXTURE_DATA).Path
      $db=(Resolve-Path -LiteralPath (Join-Path $data 'zone.sqlite')).Path
      $appData=(Resolve-Path -LiteralPath $env:APPDATA).Path
      if($data -ne (Join-Path $appData $env:ZONE_CI_FIXTURE_ID) -or
        $db -ne (Join-Path $data 'zone.sqlite') -or
        ((Get-Item -LiteralPath $data).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        ((Get-Item -LiteralPath $db).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected fixture path' }
      $hosts=@(Get-CimInstance Win32_Process | Where-Object {
        ($_.Name -eq 'zone-player.exe' -and $_.ExecutablePath -eq $env:ZONE_CI_TEST_APP) -or
        ($_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine -like ('*'+$env:ZONE_CI_FIXTURE_PROFILE+'*'))
      })
      if($hosts.Count -ne 0){exit 3}; Write-Output $db
    `], {windowsHide:true,encoding:'utf8',timeout:15000,env:{...process.env,
      ZONE_CI_TEST_APP:executable,ZONE_CI_FIXTURE_DATA:dataDirectory,ZONE_CI_FIXTURE_ID:manifest.identifier,
      ZONE_CI_FIXTURE_PROFILE:join(report,'webview-profile')}});
    if(result.status===3)return false;
    assert.equal(result.status,0,'Offline fixture ownership proof: '+result.stderr);
    assert.equal(resolve(result.stdout.trim()),resolve(dataDirectory,'zone.sqlite'));
    return true;
  },'isolated Zone and WebView2 fixture hosts exited');
}
async function launch() {
  const created = await request('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'webview2',
    'ms:edgeOptions': { binary: executable, ...(realAudio ? { excludeSwitches:['enable-logging'] } : {}), webviewOptions: { userDataFolder: join(report, 'webview-profile') } } } } });
  session = created.sessionId;
  outcome.capabilities = created.capabilities;
  if (realAudio) outcome.realAudioBrowserLaunch={excludeSwitches:['enable-logging'],webviewProfile:join(report,'webview-profile')};
  await command('POST', '/timeouts', { implicit: 0, script: 60000, pageLoad: 60000 });
  await until(() => script(() => Boolean(document.querySelector('.quickplay')) && !document.querySelector('.startup-loading')), 'Real application ready');
  assert.equal(await script(() => typeof window.__TAURI_INTERNALS__.invoke), 'function');
  assert.equal(ownedProcesses().length, 1, 'Exactly one owned native application must be running.');
}
async function closeNormally() {
  // This is a real window-control click; DELETE session is only later cleanup.
  if (!await script(() => document.querySelector('.titlebar-settings')?.classList.contains('active'))) {
    await click('css selector', '.titlebar-settings');
  }
  await clickText('//nav[@aria-label="设置分区"]', '常规');
  if (await script(() => document.querySelector('.settings-general [role="switch"]').getAttribute('aria-checked') === 'true')) {
    await click('css selector', '.settings-general [role="switch"]');
  }
  await until(() => script(() => Boolean(document.querySelector('.window-controls button[title="关闭"]'))), 'Exit preference applied');
  assert.equal(ownedProcesses().length, 1);
  let clickError;
  try { await click('css selector', '.window-controls button[title="关闭"]'); } catch (error) { clickError = error; }
  await until(() => ownedProcesses().length === 0, 'Native process exited through window control', 15000);
  if (clickError && !/no such window|invalid session|disconnected|web view not found|not connected/i.test(clickError.message)) throw clickError;
  await record('Native application exited through its real close control');
  await request('DELETE', `/session/${session}`).catch(() => {});
  session = undefined;
}
try {
  assert.equal(ownedProcesses().length, 0, 'Refuse an already running artifact.');
  await until(() => request('GET', '/status', undefined, 3000), 'WebDriver ready', 15000);
  mayOwnAssetProcess = assetLifecycle || queueIntent || listenEvidence || smartDjContext || identityTransport || identityConfirmation || taggedJourney || homeLayout || localWhisper || realAudio; // Only after we proved the executable was not running.
  await launch();
  await record('This build launched with an empty isolated library');
  assert.equal((await invoke('music_get_library_snapshot')).tracks.length, 0);
  await screenshot('01-empty');
  if (realAudio) {
    const {checkRealAudio}=await import('./native/audio/real-audio.mjs');
    outcome.realAudioCalibration=await checkRealAudio({report,dataDirectory,media,fixture:realAudioFixture,
      manifestPath:resolve(manifestPath),script,asynchronous,invoke,click,launch,closeNormally,assertOfflineFixture,until,ownedProcesses});
    await closeNormally();
    for(let i=0;i<paths.length;i++) assert.equal(hash(await readFile(paths[i])),originalHashes[i],'Original synthetic audio fixtures unchanged');
    outcome.coverage.realAudioCalibration=outcome.realAudioCalibration.ok;
    assert.ok(outcome.realAudioCalibration.ok,'Audio calibration not verified; see real-audio.json and raw evidence');
    await record('Synthetic actual digital audio calibration observed; no product fidelity thresholds assigned');
  } else if (homeLayout) {
    const { testHomeLayout } = await import('./native/homeLayout.mjs');
    await testHomeLayout({root,report,dataDirectory,manifest,executable,media,paths,invoke,script,command,click,clickText,until,screenshot,ownedProcesses,record});
    await closeNormally();
    outcome.coverage.homeLayout = true;
  } else if (quickplayOfflineJourney) {
    const {checkQuickplayOfflinePins}=await import('./native/quickplayOfflinePins.mjs');
    outcome.quickplayOfflineJourney=await checkQuickplayOfflinePins({report,dataDirectory,fixture:searchFixture,
      invoke,asynchronous,command,script,click,clickText,until,screenshot,launch,closeNormally,ownedProcesses,executable,manifest});
    await closeNormally();
    for(let i=0;i<paths.length;i++)assert.equal(hash(await readFile(paths[i])),originalHashes[i],'Original tagged Quickplay fixtures unchanged');
    outcome.coverage.quickplayOfflineJourney=outcome.quickplayOfflineJourney.ok;
    assert.ok(outcome.quickplayOfflineJourney.ok,'Real offline Quickplay journey failed; see quickplay-offline-pins.json');
    await record('Unavailable Quickplay pins remain visible, editable and recoverable');
  } else if (searchJourney) {
    const {checkMusicLibrarySearch}=await import('./native/musicLibrarySearch.mjs');
    outcome.musicSearchJourney=await checkMusicLibrarySearch({report,dataDirectory,media,fixture:searchFixture,
      invoke,asynchronous,command,script,click,clickText,until,screenshot});
    await closeNormally();
    for(let i=0;i<paths.length;i++)assert.equal(hash(await readFile(paths[i])),originalHashes[i],'Original tagged search fixtures unchanged');
    outcome.coverage.musicSearchJourney=outcome.musicSearchJourney.ok;
    assert.ok(outcome.musicSearchJourney.ok,'Real collection search journey failed; see music-library-search.json');
    await record('Real search rank and returned navigation preserved');
  } else if (identityConfirmation) {
    const { checkMusicIdentityConfirmation } = await import('./native/musicIdentityConfirmation.mjs');
    const resizeWindow=async(width,height)=>{
      const pids=ownedProcesses();assert.equal(pids.length,1);
      const resized=spawnSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',
        join(root,'tests/native/setBaselineWindow.ps1'),'-RootPid',String(pids[0]),'-ExpectedExecutable',executable,
        '-Identifier',manifest.identifier,'-Width',String(width),'-Height',String(height)],{windowsHide:true,encoding:'utf8',timeout:30000});
      assert.equal(resized.status,0,String(resized.stderr));
      await until(()=>script((w,h)=>innerWidth===w&&innerHeight===h,width,height),'actual native viewport '+width+'x'+height,10000);
      return JSON.parse(resized.stdout.replace(/^\uFEFF/,''));
    };
    outcome.musicIdentityConfirmation=await checkMusicIdentityConfirmation({root,report,dataDirectory,media,paths,originalHashes,script,asynchronous,invoke,click,clickText,launch,closeNormally,until,screenshot,resizeWindow});
    await closeNormally();
    for(let i=0;i<paths.length;i++) assert.equal(hash(await readFile(paths[i])),originalHashes[i],'Original M4A fixtures unchanged');
    outcome.coverage.musicIdentityConfirmation=outcome.musicIdentityConfirmation.ok;
    assert.ok(outcome.musicIdentityConfirmation.ok,'Real Settings identity confirmation failed; see music-identity-confirmation.json');
    await record('Real Settings identity confirmation and stale/damaged rejection passed');
  } else if (identityTransport) {
    const { checkMusicIdentityTransport } = await import('./native/musicIdentityTransport.mjs');
    outcome.musicIdentityTransport = await checkMusicIdentityTransport({report,dataDirectory,media,paths,originalHashes,script,asynchronous,invoke,click,clickText,launch,closeNormally,assertOfflineFixture,until,screenshot});
    await closeNormally();
    for (let i=0;i<paths.length;i++) assert.equal(hash(await readFile(paths[i])),originalHashes[i],'Original source audio unchanged');
    outcome.coverage.musicIdentityTransport=outcome.musicIdentityTransport.ok;
    assert.ok(outcome.musicIdentityTransport.ok,'Same-ID native/compatibility transport failed; see music-identity-transport.json');
    await record('Real native and compatible same-ID rename transport passed');
  } else if (listenEvidence) {
    const { checkMusicListenEvidence } = await import('./native/musicListenEvidence.mjs');
    outcome.musicListenEvidence = await checkMusicListenEvidence({ report, dataDirectory, media, paths, originalHashes, command, script, asynchronous, invoke, click, launch, closeNormally, until, screenshot, ownedProcesses });
    await closeNormally();
    for (let i = 0; i < paths.length; i++) assert.equal(hash(await readFile(paths[i])), originalHashes[i], 'Source audio must remain unchanged.');
    outcome.coverage.musicListenEvidence = outcome.musicListenEvidence.ok;
    assert.ok(outcome.musicListenEvidence.ok, 'Native listen evidence failed; see music-listen-evidence.json.');
    await record('Native music consumption, seek, terminal statistics and restart checks passed');
  } else if (smartDjContext) {
    const { checkMusicSmartDjContext } = await import('./native/musicSmartDjContext.mjs');
    outcome.musicSmartDjContext = await checkMusicSmartDjContext({ report, dataDirectory, media, paths, originalHashes, command, script, asynchronous, invoke, click, clickText, launch, closeNormally, assertOfflineFixture, until, screenshot });
    await closeNormally();
    for (let i = 0; i < paths.length; i++) assert.equal(hash(await readFile(paths[i])), originalHashes[i], 'Source audio must remain unchanged.');
    outcome.coverage.musicSmartDjContext = outcome.musicSmartDjContext.ok;
    assert.ok(outcome.musicSmartDjContext.ok, 'SmartDJ context behavior failed; see music-smartdj-context.json for observations.');
    await record('Native SmartDJ context transitions, transport and SQLite passed');
  } else if (queueIntent) {
    const { checkMusicQueueIntent } = await import('./native/musicQueueIntent.mjs');
    outcome.musicQueueIntent = await checkMusicQueueIntent({ report, dataDirectory, media, paths, originalHashes, command, script, asynchronous, invoke, click, clickText, launch, closeNormally, assertOfflineFixture, until, screenshot }, { occurrence: queueOccurrence, oldOccurrence: queueOccurrenceOld });
    await closeNormally();
    for (let i = 0; i < paths.length; i++) assert.equal(hash(await readFile(paths[i])), originalHashes[i], 'Source audio must remain unchanged.');
    outcome.coverage.musicQueueIntent = outcome.musicQueueIntent.ok;
    assert.ok(outcome.musicQueueIntent.ok, 'Queue intent behavior failed; see music-queue-intent.json for all case observations.');
    await record('Native queue intent menu, transport and cursor checks passed');
  } else {
  if (process.argv.includes('--handoff')) {
    const artwork = await script(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 384;
      const context = canvas.getContext('2d');
      const gradient = context.createLinearGradient(0, 0, 384, 384);
      gradient.addColorStop(0, '#e62b88'); gradient.addColorStop(1, '#fb9625');
      context.fillStyle = gradient; context.fillRect(0, 0, 384, 384);
      return canvas.toDataURL().split(',')[1];
    });
    await writeFile(join(media, 'cover.png'), Buffer.from(artwork, 'base64'));
  }

  const scan = await asynchronous(async folder => {
    const api = window.__TAURI_INTERNALS__;
    const progress = api.transformCallback(() => {});
    try { return await api.invoke('music_scan_library', { folders: [{ path: folder, name: 'CI fixture' }], progress: `__CHANNEL__:${progress}` }); }
    finally { api.unregisterCallback(progress); }
  }, media);
  assert.equal(scan.tracks.length, 2);
  assert.ok(scan.tracks.every(track => paths.includes(track.path)), 'Scan must contain only generated fixture audio.');
  if (process.argv.includes('--resources')) {
    // Test the idle decoder before a page reload can restore a paused source.
    const { checkConcurrentLoads } = await import('./native/musicResources.mjs');
    await checkConcurrentLoads(asynchronous, scan.tracks.map(track => track.id), report);
    outcome.coverage.concurrentLoads = true;
    await record('Concurrent music loads left only the acknowledged source active');
  }
  await command('POST', '/refresh', {});
  await until(() => script(() => Boolean(document.querySelector('.quickplay'))), 'Application restored scanned library');
  await clickText('//nav[@aria-label="主要导航"]', '收藏');
  await clickText('//nav[@aria-label="收藏视图"]', '歌曲');
  await until(() => script(() => document.querySelectorAll('.collection-track-row').length === 2), 'Scanned songs rendered');
  const range = await asynchronous(async fixture => {
    const api = window.__TAURI_INTERNALS__;
    const token = await api.invoke('music_media_open', { trackId: fixture.id });
    const url = api.convertFileSrc('music-' + token, 'zone-audio');
    try {
      const response = await fetch(url, { headers: { Range: 'bytes=0-43' } });
      const raw = await fetch(api.convertFileSrc(fixture.path, 'zone-audio'), { headers: { Range: 'bytes=0-43' } });
      return { status: response.status, rawStatus: raw.status, contentRange: response.headers.get('Content-Range'), bytes: Array.from(new Uint8Array(await response.arrayBuffer())) };
    } finally { await api.invoke('music_media_close', { token }); }
  }, { id: scan.tracks.find(t => t.path === paths[0]).id, path: paths[0] });
  assert.equal(range.rawStatus, 404, 'Old raw music URI is not a registered source');
  assert.equal(range.status, 206);
  assert.equal(range.bytes.length, 44);
  assert.equal(Buffer.from(range.bytes).subarray(0, 4).toString(), 'RIFF');
  assert.match(range.contentRange, /^bytes 0-43\//);
  await record('Real Rust scan, SQLite restore, rendered songs and local audio Range protocol passed');
  const favoriteTitle = await script(() => document.querySelector('.collection-track-row strong').textContent);
  const favoriteId = scan.tracks.find(track => track.title === favoriteTitle)?.id;
  assert.ok(favoriteId);
  await click('css selector', '.collection-track-favorite');
  await until(async () => (await invoke('music_get_library_snapshot')).playlists.find(list => list.id === 'favorites')?.trackIds.includes(favoriteId), 'UI favorite saved to SQLite');
  await clickText('//nav[@aria-label="收藏视图"]', '播放列表');
  await click('css selector', '.playlist-create-button');
  await click('css selector', '.playlist-kind-options button');
  const input = await command('POST', '/element', { using: 'css selector', value: '.playlist-dialog-create input' });
  await command('POST', `/element/${input['element-6066-11e4-a52e-4f735466cecf']}/value`, { text: 'CI 持久化列表' });
  await click('css selector', '.playlist-dialog-create button[type="submit"]');
  await until(async () => (await invoke('music_get_library_snapshot')).playlists.some(list => list.name === 'CI 持久化列表'), 'UI playlist saved to SQLite');
  await screenshot('02-persisted');
  await record('Real favorite and playlist UI actions persisted through native commands');
  if (process.argv.includes('--baselines')) {
    const { captureNativeBaselines } = await import('./native/nativeBaseline.mjs');
    const baselines = await captureNativeBaselines({ command, script, asynchronous, clickText, until, ownedProcesses,
      executable, manifest, report, fixtureHashes: originalHashes });
    outcome.baselines = { captureStatus: baselines.captureStatus, visualReview: baselines.visualReview,
      performanceVerdict: baselines.performanceVerdict, result: 'baselines/result.json' };
    await record('Native fixed-scene screenshot candidates repeated exactly; UI/IPC timings observed without product thresholds');
  }
  assert.ok((await stat(join(dataDirectory, 'zone.sqlite'))).size > 0);
  if (process.argv.includes('--faults')) {
    const { DatabaseSync } = await import('node:sqlite');
    const databasePath = join(dataDirectory, 'zone.sqlite');
    // This path belongs to the fresh embedded CI identity already checked above.
    const database = new DatabaseSync(databasePath);
    let locked = false;
    try {
      database.exec('PRAGMA busy_timeout = 2000; BEGIN IMMEDIATE'); locked = true;
      await clickText('//nav[@aria-label="收藏视图"]', '歌曲');
      await click('css selector', '.collection-track-favorite[aria-pressed="true"]');
      await until(() => script(() => {
        const failed = JSON.parse(localStorage.getItem('zone-diagnostics-v1') ?? '[]')
          .some(entry => entry.event === 'save_playlists' && entry.outcome === 'error');
        return failed && Array.from(document.querySelectorAll('.action-toast[role="alert"]'))
          .some(node => node.textContent.includes('未保存') && node.querySelector('button'));
      }), 'Real locked playlist-write failure and notice', 20000);
      assert.equal(database.prepare('SELECT COUNT(*) AS n FROM music_playlist_items WHERE playlist_id = ? AND track_id = ?').get('favorites', favoriteId).n, 1,
        'A failed save must not replace the previous durable favorite.');
      await screenshot('04-locked-save');
    } finally { if (locked) database.exec('ROLLBACK'); database.close(); }
    await click('css selector', '.action-toast[role="alert"] button');
    await until(async () => !(await invoke('music_get_library_snapshot')).playlists.find(list => list.id === 'favorites').trackIds.includes(favoriteId), 'Retry saved the volatile edit after unlocking');
    await until(() => script(() => !document.querySelector('.action-toast[role="alert"]')), 'Save failure cleared after successful retry');
    outcome.coverage.sqliteLock = true;
    await record('Real SQLite write lock preserved durable state; UI retry saved the edit after unlock');
    await click('css selector', '.collection-track-favorite[aria-pressed="false"]');
    await until(async () => (await invoke('music_get_library_snapshot')).playlists.find(list => list.id === 'favorites').trackIds.includes(favoriteId), 'Restore favorite for restart check');
    const before = await invoke('music_get_library_snapshot');
    const failedScan = await asynchronous(async folder => {
      const api = window.__TAURI_INTERNALS__, progress = api.transformCallback(() => {});
      try { await api.invoke('music_scan_library', { folders: [{ path: folder, name: 'Unavailable CI fixture' }], progress: `__CHANNEL__:${progress}` }); return { rejected: false }; }
      catch (error) { return { rejected: true, error: String(error) }; }
      finally { api.unregisterCallback(progress); }
    }, join(media, 'missing-source'));
    assert.equal(failedScan.rejected, true);
    assert.match(failedScan.error, /已保留原资料库/);
    const after = await invoke('music_get_library_snapshot');
    assert.deepEqual(after.tracks, before.tracks);
    assert.deepEqual(after.folders, before.folders);
    assert.deepEqual(after.playlists, before.playlists);
    outcome.coverage.unavailableSource = true;
    await screenshot('05-recovered');
    await record('Unavailable-source scan rejected and retained the real library and playlists');
  }
  if (localWhisper) {
    const {testLocalWhisperClient} = await import('./native/localWhisperClient.mjs');
    const restartAfterCrash = async () => {
      const pids = ownedProcesses(); assert.equal(pids.length, 1);
      const stopped = spawnSync('taskkill.exe', ['/PID', String(pids[0]), '/F'], {windowsHide:true,encoding:'utf8',timeout:15000});
      assert.equal(stopped.status, 0, stopped.stderr);
      await until(() => ownedProcesses().length === 0, 'Exact owned CI application forcibly exited');
      await request('DELETE', `/session/${session}`).catch(() => {}); session = undefined;
      await launch();
    };
    const backendOnly = process.argv.includes('--local-whisper-backend');
    await testLocalWhisperClient({root,report,dataDirectory,manifest,executable,invoke,script,command,click,clickText,until,screenshot,ownedProcesses,restartAfterCrash,record,backendOnly});
    outcome.coverage.localWhisper = true;
    outcome.coverage.localWhisperNativeSmallWindow = !backendOnly;
    if (backendOnly) outcome.boundaries.push('BackendOnly covers a real 1180x760 viewport and explicitly emulated 920x620; native resizing requires the full local transcription mode.');
  }
  await closeNormally();
  await launch();
  const restored = await invoke('music_get_library_snapshot');
  assert.equal(restored.tracks.length, 2);
  assert.ok(restored.playlists.find(list => list.id === 'favorites').trackIds.includes(favoriteId));
  assert.ok(restored.playlists.some(list => list.name === 'CI 持久化列表'));
  await clickText('//nav[@aria-label="主要导航"]', '收藏');
  await clickText('//nav[@aria-label="收藏视图"]', '歌曲');
  await until(() => script(() => document.querySelectorAll('.collection-track-row').length === 2 && document.querySelectorAll('.collection-track-favorite[aria-pressed="true"]').length === 1), 'UI recovered songs and favorite');
  await clickText('//nav[@aria-label="收藏视图"]', '播放列表');
  await until(() => script(() => Array.from(document.querySelectorAll('.playlist-list button')).some(button => button.title === 'CI 持久化列表')), 'UI recovered playlist');
  await screenshot('03-restarted');
  await record('Fresh native process recovered library, favorite, playlist and close preference');
  if (process.argv.includes('--handoff')) {
    const { checkSurfaceHandoff } = await import('./native/surfaceHandoff.mjs');
    const queue = restored.tracks.map(track => track.id);
    await invoke('music_save_playback_state', { playback: { activeTrackId: queue[0], queue,
      positionSeconds: 0, playHistory: [queue[0]], shuffle: false, repeat: 'off', volume: 0.0001, selectedPlaylistId: 'favorites' } });
    await closeNormally();
    await launch();
    await until(() => script(() => document.querySelector('.player-cover img')?.naturalWidth > 0), 'Decoded handoff cover');
    await checkSurfaceHandoff({ report, command, script, asynchronous, until, screenshot, executable, manifest, ownedProcesses });
    outcome.coverage.surfaceHandoff = true;
    await record('Real page and canvases survived handoff at both window sizes with focus and reduced motion checks');
  }
  if (process.argv.includes('--journey')) {
    const { checkQuickplayJourney } = await import('./native/quickplayJourney.mjs');
    await checkQuickplayJourney({ report, invoke, command, script, asynchronous, launch, closeNormally, until, screenshot, ownedProcesses, executable, manifest });
    outcome.coverage.quickplayJourney = true;
    await record('Quickplay resume, lyrics, queue, playback and focus survived the round trip');
  }
  if (process.argv.includes('--mosaic')) {
    const { checkMosaicFrames } = await import('./native/mosaicFrames.mjs');
    await checkMosaicFrames({ command, report });
    outcome.coverage.mosaicFrames = true;
    await record('WebGL 1 and 2 wall updates matched every pixel of the full redraw');
  }
  if (assetLifecycle) {
    const { checkMusicAssetLifecycle } = await import('./native/musicAssetLifecycle.mjs');
    outcome.musicAssetLifecycle = await checkMusicAssetLifecycle({ report, dataDirectory, media, child, paths, originalHashes, restored, incompleteAudio,
      command, script, asynchronous, invoke, click, clickText, launch, closeNormally, assertOfflineFixture, until, screenshot });
    outcome.coverage.musicAssetLifecycle = true;
    if (incompleteAudio) outcome.coverage.incompleteAudio = true;
    await record('Real asset lifecycle, source membership, durable user state and explicit clear passed');
  }
  await closeNormally();
  for (let i = 0; i < paths.length; i++) assert.equal(hash(await readFile(paths[i])), originalHashes[i], 'Source audio must remain unchanged.');
  outcome.coverage.core = true;
  if (process.argv.includes('--resources')) {
    const { checkMusicResources } = await import('./native/musicResources.mjs');
    const windowControl = (action, captured) => {
      const pids = ownedProcesses();
      assert.equal(pids.length, 1);
      if (captured) assert.equal(pids[0], captured.pid, 'Isolated window PID changed');
      const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
        join(root, 'tests/native/restoreOwnedWindow.ps1'), '-Action', action,
        '-RootPid', String(pids[0]), '-ExpectedExecutable', executable, '-Identifier', manifest.identifier];
      if (captured) args.push('-Handle', captured.handle, '-StartTicks', captured.startTicks);
      const checked = spawnSync('powershell.exe', args, { windowsHide: true, encoding: 'utf8', timeout: 15000 });
      assert.equal(checked.status, 0, String(checked.stderr));
      return JSON.parse(checked.stdout.replace(/^\uFEFF/, ''));
    };
    const captureWindow = async () => {
      const captured = windowControl('Capture');
      await writeFile(join(report, 'owned-window-capture.json'), JSON.stringify(captured, null, 2));
      return captured;
    };
    const restoreWindow = async captured => {
      const restored = windowControl('Restore', captured);
      await writeFile(join(report, 'owned-window-restore.json'), JSON.stringify(restored, null, 2));
      assert.equal(restored.handle, captured.handle);
      assert.equal(restored.before.iconic, true);
      assert.equal(restored.after.iconic, false);
      assert.equal(restored.after.visible, true);
      return restored;
    };
    outcome.musicResources = await checkMusicResources({
      root, report, dataDirectory, script, asynchronous, invoke, click, clickText,
      launch, closeNormally, assertOfflineFixture, until, screenshot, captureWindow, restoreWindow,
    });
    await record('Native music resource checks passed with a generated library and one minute of playback');
  }
  }
  outcome.ok = true;
} catch (error) {
  outcome.error = error.stack ?? String(error);
  console.error(outcome.error);
  if (session) {
    await screenshot('failure').catch(() => {});
    await script(() => document.documentElement.outerHTML).then(html => writeFile(join(report, 'failure.html'), html)).catch(() => {});
  }
  process.exitCode = 1;
} finally {
  if (session) await request('DELETE', `/session/${session}`, undefined, 10000).catch(() => {});
  // Failed lifecycle cases must never leave a native test process running. Only
  // the fresh, validated artifact's own PID may be terminated, after checking
  // its executable path again; do not touch the installed Zone or other apps.
  if (mayOwnAssetProcess) {
    try {
      for (const pid of ownedProcesses()) {
        assert.ok(Number.isSafeInteger(pid) && pid > 0, "Invalid owned PID");
        const stopped = spawnSync('powershell.exe', ['-NoProfile', '-Command', `
          $p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
          if ($p) { if ($p.Path -ne $env:ZONE_CI_TEST_APP) { throw 'Unexpected executable path' }; Stop-Process -Id $p.Id -ErrorAction Stop }
        `], { windowsHide: true, timeout: 15000, env: { ...process.env, ZONE_CI_TEST_APP: executable } });
        assert.equal(stopped.status, 0, 'Could not stop isolated artifact: ' + String(stopped.stderr));
      }
    } catch (e) {
      outcome.ok = false; outcome.error = [outcome.error, String(e)].filter(Boolean).join('\n'); process.exitCode = 1;
    }
  }
  driver.stdout.unpipe(log); driver.stderr.unpipe(log);
  driver.kill(); log.end();
  try {
    const shellAfter = captureShellIdentity();
    await writeFile(join(report, 'shell-after.json'), JSON.stringify(shellAfter, null, 2));
    verifyShellIsolation(shellBefore, shellAfter, manifest, executable);
    outcome.coverage.shellIsolation = true;
    await record('Production Shell entries stayed unchanged; CI shortcut and registry use this artifact identity');
  } catch (error) {
    outcome.ok = false;
    outcome.error = [outcome.error, error.stack ?? String(error)].filter(Boolean).join('\n');
    process.exitCode = 1;
  }
  outcome.finishedAt = new Date().toISOString();
  await writeFile(join(report, 'result.json'), JSON.stringify(outcome, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFile } = await import('node:fs/promises');
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `\nNative artifact smoke: **${outcome.ok ? 'PASS' : 'FAIL'}**\n\nSource: ${manifest.sourceSha}\n\nExecutable SHA256: ${manifest.executableSha256}\n\n${steps.map(step => `- ${step.name}`).join('\n')}\n`);
  }
}
