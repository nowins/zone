import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

// Every invocation here is intentionally invalid. Refusal must happen before
// artifact lookup, report creation, WebDriver startup, or any audio playback.
function refuse(args, expected, approval) {
  const env = {...process.env};
  delete env.ZONE_REAL_AUDIO_APPROVED;
  if (approval) env.ZONE_REAL_AUDIO_APPROVED = approval;
  const result = spawnSync(process.execPath, ['tests/run-native-artifact.mjs',...args], {
    windowsHide:true, encoding:'utf8', timeout:5000, env
  });
  assert.equal(result.error,undefined);
  assert.equal(result.status,1);
  assert.match(result.stderr,expected);
  assert.doesNotMatch(result.stderr,/ENOENT|ECONNREFUSED/);
}

test('native home layout cannot run together with tagged music or local Whisper fixtures',
  {skip: process.platform !== 'win32'},()=>{
  for (const flag of ['--quickplay-offline-journey','--identity-confirmation','--local-whisper','--resources'])
    refuse(['--home-layout',flag],/Home layout uses an independent generated media fixture/);
});

test('native local Whisper modes cannot hide a distinct journey or backend-only mode',
  {skip: process.platform !== 'win32'},()=>{
  for (const flag of ['--queue-occurrence','--search-journey','--local-whisper-backend'])
    refuse(['--local-whisper',flag],/Local Whisper uses an independent synthetic podcast fixture/);
});

test('digital audio calibration cannot run without separate authorization and explicit isolated arguments',
  {skip: process.platform !== 'win32'},()=>{
  const failure=/Audio calibration requires separate authorization, explicit artifact\/report, and no other scenario/;
  refuse(['--real-audio-calibration','--manifest','no-artifact','--report','no-report'],failure);
  refuse(['--real-audio-calibration','--manifest','no-artifact'],failure,'isolated-synthetic-only');
  refuse(['--real-audio-calibration','--manifest','no-artifact','--report','no-report'],failure,'anything-else');
  for (const flag of ['--home-layout','--quickplay-offline-journey','--local-whisper','--resources'])
    refuse(['--real-audio-calibration','--manifest','no-artifact','--report','no-report',flag],failure,'isolated-synthetic-only');
});
