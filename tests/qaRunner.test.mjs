import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { selectLayers, runCommand } from '../scripts/qa/run.mjs';

test('risk selection retains specialized persistence, device and installer requirements', () => {
  const required = files => selectLayers(files).layers.filter(layer => layer.recommended).map(layer => layer.id);
  assert.deepEqual(required(['README.md']), ['fast']);
  assert.ok(required(['src-tauri/src/music/store.rs']).includes('faults'));
  assert.ok(required(['src/hooks/useAudioEngine.ts']).includes('hardware'));
  for (const file of ['src-tauri/playback/src/windows.rs', 'src-tauri/src/playback.rs',
    'src-tauri/src/playback/spectrum.rs', 'src/hooks/nativePlayback.ts',
    'scripts/qa/playback.mjs', 'tests/native/musicResources.mjs']) {
    assert.ok(required([file]).includes('hardware'), file);
    assert.ok(required([file]).includes('artifact'), file);
  }
  for (const file of ['src/utils/mosaicGpuWall.ts', 'src/utils/irisGpuRenderer.ts',
    'src/utils/nowPlayingWall.ts', 'src/components/NowPlayingMosaicCanvas.tsx', 'tests/native/mosaicFrames.mjs', 'tests/native/mosaicFrameFixture.mjs']) {
    const risk = required([file]);
    assert.ok(risk.includes('artifact') && risk.includes('visual') && risk.includes('performance'), file);
    assert.ok(!risk.includes('hardware'), file);
  }
  assert.ok(required(['src/hooks/useNativeWindowVisibility.ts']).includes('performance'));
  for (const file of ['src-tauri/src/tray.rs', 'src-tauri/src/tray/media.rs', 'src/hooks/useTrayRelease.ts',
    'src/app/nativeEvents.ts', 'src/app/viewRequests.ts', 'src/lyrics/amllResume.ts',
    'tests/native/background.js', 'tests/native/foreground.js', 'tests/native/foreground.mjs', 'scripts/qa/background.mjs']) {
    const risk = required([file]);
    assert.ok(['artifact','performance','hardware'].every(layer => risk.includes(layer)), file);
  }
  assert.ok(required(['packaging/build-msix.ps1']).includes('installer'));
  assert.ok(required(['src/styles/player.css']).includes('visual'));
});

test('performance planning includes the full stage handoff, artwork and index paths', () => {
  const performance = path => selectLayers([path]).layers.find(row => row.id === 'performance');
  for (const file of ['src/App.tsx', 'src/motion/surfaceSnapshot.ts', 'src/motion/surfaceTransition.ts',
    'src/hooks/useNavigation.ts', 'src/hooks/usePlaybackPosition.ts', 'src/views/NowPlayingView.tsx',
    'src/styles/now-playing.css', 'src/styles/stage-wash.png', 'src/styles/quickplay.css', 'src/styles/player.css',
    'src/components/AudioGlowCanvas.tsx', 'src/components/PlaybackProgress.tsx', 'src/app/coverAccess.ts',
    'src/utils/nowPlayingCanvas.ts', 'src/utils/mosaicProjection.ts', 'src/utils/zuneSpectrumGlow.ts',
    'tests/native/stagePaint.mjs', 'tests/native/surfaceHandoff.mjs', 'tests/native/quickplayJourney.mjs']) {
    const row = performance(file);
    assert.ok(row.recommended && row.status === 'not-run', file);
    assert.match(row.reason, /--handoff/);
  }
  for (const file of ['src/lyrics/providers.ts', 'src/utils/lyricsProviders.ts', 'src/utils/amllTtml.ts',
    'src-tauri/src/lyrics_provider.rs', 'src-tauri\\src\\lyrics_provider\\amll.rs']) {
    assert.ok(performance(file).recommended, file);
    assert.match(performance(file).reason, /AMLL/);
  }
  assert.equal(performance('design/engineering/performance.md').recommended, false);
  assert.equal(performance('src/styles/playlists.css').recommended, false);
});

test('QA runner cannot turn a failed command or a zero-test run into a passing matrix', async () => {
  const parent = resolve('.tmp/qa-runner-tests'); await mkdir(parent, { recursive: true });
  const project = await mkdtemp(join(parent, 'project-'));
  await mkdir(join(project, 'scripts/qa'), { recursive: true });
  await copyFile(resolve('scripts/qa/run.mjs'), join(project, 'scripts/qa/run.mjs'));
  await writeFile(join(project, 'source.txt'), 'initial\n');
  const git = args => execFileSync('git', args, { cwd: project, stdio: 'pipe' });
  git(['init', '--initial-branch=main']); git(['add', '.']);
  git(['-c', 'user.name=QA fixture', '-c', 'user.email=qa@example.invalid', 'commit', '-m', 'test fixture']);
  await writeFile(join(project, 'source.txt'), 'changed\n');
  const fakeCli = join(project, 'fixture-npm.mjs');
  for (const mode of ['nonzero', 'no-tests']) {
    await writeFile(fakeCli, `console.log('fixture claims PASS'); process.exit(${mode === 'nonzero' ? 7 : 0});`);
    const run = spawnSync(process.execPath, [join(project, 'scripts/qa/run.mjs'), '--base', 'HEAD', '--layer', 'fast'], {
      cwd: project, encoding: 'utf8', env: { ...process.env, npm_execpath: fakeCli }, timeout: 30000,
    });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    const latest = JSON.parse(await readFile(join(project, '.tmp/qa/latest.json'), 'utf8'));
    const matrix = JSON.parse(await readFile(latest.report, 'utf8'));
    assert.equal(matrix.status, 'failed');
    assert.equal(matrix.matrix.find(row => row.id === 'fast').status, 'failed');
    assert.equal(matrix.matrix.find(row => row.id === 'artifact').status, 'not-run');
    if (mode === 'nonzero') assert.equal(matrix.commands.find(command => command.status === 'failed').exitCode, 7);
    else assert.match(matrix.commands.find(command => command.status === 'failed').error, /positive Node test count/);
  }
});

test('QA timeout stops its owned command and retains a diagnostic log', async () => {
  const parent = resolve('.tmp/qa-runner-tests'); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, 'timeout-'));
  const log = join(directory, 'timeout.log');
  const result = await runCommand(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { log, timeout: 250 });
  assert.equal(result.timedOut, true);
  assert.notEqual(result.exitCode, 0);
  assert.equal(typeof await readFile(log, 'utf8'), 'string');
});
