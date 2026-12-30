import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';

// This is an offline test of the actual fixture's PowerShell entry point.
// Never invoke its playback branch or touch endpoint/system settings.
test('isolated Windows PowerShell fixture verifies and loads without a module dependency or audio playback', { skip: process.platform !== 'win32' },async()=>{
  const base=resolve(import.meta.dirname,'../../../.tmp/real-audio');
  await mkdir(base,{recursive:true});
  const report=await mkdtemp(join(base,'outside-verify-only-'));
  const emptyModules=join(report,'empty-modules');await mkdir(emptyModules);
  const rate=44100,frames=4410,wave=Buffer.alloc(44+frames*4);
  wave.write('RIFF',0);wave.writeUInt32LE(wave.length-8,4);wave.write('WAVEfmt ',8);
  wave.writeUInt32LE(16,16);wave.writeUInt16LE(1,20);wave.writeUInt16LE(2,22);
  wave.writeUInt32LE(rate,24);wave.writeUInt32LE(rate*4,28);
  wave.writeUInt16LE(4,32);wave.writeUInt16LE(16,34);wave.write('data',36);wave.writeUInt32LE(frames*4,40);
  // Non-musical, very low-amplitude deterministic pseudo-noise.
  let state=37;
  for(let pos=44;pos<wave.length;pos+=2){state=(state*48271)%2147483647;wave.writeInt16LE((state%17)-8,pos);}
  const fixture=join(report,'outside-synthetic.wav');await writeFile(fixture,wave);
  const hash=createHash('sha256').update(wave).digest('hex');
  const incorrect=join(report,'different-name.wav');await writeFile(incorrect,wave);
  const script=join(import.meta.dirname,'outside-fixture.ps1');
  function verifyOnly(path,sha){
    return spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-File',script,
      '-Fixture',path,'-Sha256',sha,'-VerifyOnly'],
    {windowsHide:true,encoding:'utf8',timeout:15000,env:{...process.env,PSModulePath:emptyModules}});
  }
  const actual=verifyOnly(fixture,hash);
  assert.equal(actual.status,0,actual.stderr||String(actual.error));
  assert.deepEqual(actual.stdout.trim().split(/\r?\n/),['verified','loaded']);
  for(const [path,sha] of [[fixture,'0'.repeat(64)],[incorrect,hash]]){
    const refused=verifyOnly(path,sha);
    assert.notEqual(refused.status,0);
    assert.equal(refused.stdout.trim(),'');
  }
  await writeFile(join(report,'result.json'),JSON.stringify({ok:true,actualAudioCaptured:false,playbackStarted:false,sha256:hash},null,2));
});
