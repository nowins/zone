import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, readFile, mkdir, copyFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
import { resolve, join } from 'node:path';
import { hash, validateArtifact, verifyShellIsolation, writeWave, within } from './native/artifactSupport.mjs';
import { resourceSummary } from './native/foreground.mjs';
import { writeSmartDjWave } from './native/musicSmartDjContext.mjs';

test('foreground counters measure one core over a fixed process tree and keep GPU and private memory separate', () => {
  const rows = [3,1,5,2].map((size,i) => ({pids:[1,2],time:i*2000,cpuSeconds:i*.25,
    workingSetPrivate:size*2**20,privateBytes:size*2**21,dedicatedBytes:size*2**19}));
  assert.deepEqual(resourceSummary(rows),{cpuOneCorePct:12.5, workingSetPrivateMiB:2.5, privateMiB:5, dedicatedMiB:1.25});
  assert.throws(()=>resourceSummary(rows.slice(0,2)),/Insufficient/);
  rows[2].pids=[1,3];
  assert.throws(()=>resourceSummary(rows),/Process set/);
});

test('foreground sweep exercises independent channels and repeats exactly over the observation window', async () => {
  const parent = resolve('.tmp/ci-artifact-guard'); await mkdir(parent, { recursive: true });
  const path = join(await mkdtemp(join(parent, 'sweep-')), 'sweep.wav');
  const digest = await writeWave(path,{seconds:8,channels:2,sweep:true});
  const pcm = await readFile(path);
  assert.equal(digest, hash(pcm));
  assert.notEqual(pcm.readInt16LE(48),pcm.readInt16LE(50));
  assert.deepEqual(pcm.subarray(44,44+4*22050*4), pcm.subarray(44+4*22050*4));
});

test('Shell guard rejects production-entry changes and a shared CI shortcut identity', () => {
  const executable = resolve('.tmp/fixture/zone-player.exe');
  const manifest = {identifier: 'com.zone.player.ci.run-unit-1234'};
  const before = {protected: {app: {exists: true, values: [{name: 'IconUri', value: 'original.exe'}]}, shortcut: {sha256: 'original'}}};
  const after = {...structuredClone(before), isolated: {app: {exists: true, values: [{name: 'IconUri', value: executable}]},
    shortcut: {exists: true, target: executable, icon: `${executable},0`, appUserModelId: manifest.identifier}}};
  verifyShellIsolation(before, after, manifest, executable);
  const changedRegistry = structuredClone(after); changedRegistry.protected.app.values[0].value = executable;
  assert.throws(() => verifyShellIsolation(before, changedRegistry, manifest, executable), /must remain unchanged/);
  const changedShortcut = structuredClone(after); changedShortcut.protected.shortcut.sha256 = 'changed';
  assert.throws(() => verifyShellIsolation(before, changedShortcut, manifest, executable), /must remain unchanged/);
  const shared = structuredClone(after); shared.isolated.shortcut.appUserModelId = 'com.zone.player';
  assert.throws(() => verifyShellIsolation(before, shared, manifest, executable));
});

test('artifact preflight rejects production identity, changed executables and escaping paths', async () => {
  const parent = resolve('.tmp/ci-artifact-guard'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'case-'));
  const identifier = 'com.zone.player.ci.run-unit-1234';
  const bytes = Buffer.from(`fixture-only ${identifier}`);
  const manifest = { format: 'ZoneNativeCI', version: 2, identifier, sourceSha: 'a'.repeat(40), executable: 'zone-player.exe', executableSha256: hash(bytes),
    shellIdentity: { appUserModelId: identifier, shortcut: `Zone-${identifier}.lnk`, executableAlias: false } };
  const file = join(root, 'build-info.json');
  await writeFile(join(root, 'zone-player.exe'), bytes);
  await writeFile(file, JSON.stringify(manifest));
  assert.equal((await validateArtifact(file)).manifest.identifier, identifier);
  for (const unsafe of [{version: 1}, {shellIdentity: {...manifest.shellIdentity, executableAlias: true}},
    {shellIdentity: {...manifest.shellIdentity, shortcut: 'Zone.lnk'}}]) {
    await writeFile(file, JSON.stringify({...manifest, ...unsafe}));
    await assert.rejects(validateArtifact(file), /dedicated CI/);
  }
  await writeFile(file, JSON.stringify({ ...manifest, identifier: 'com.zone.player' }));
  await assert.rejects(validateArtifact(file), /dedicated CI/);
  await writeFile(file, JSON.stringify({ ...manifest, executable: '../zone-player.exe' }));
  await assert.rejects(validateArtifact(file), /dedicated CI/);
  await writeFile(file, JSON.stringify(manifest));
  await writeFile(join(root, 'zone-player.exe'), Buffer.from('changed executable'));
  await assert.rejects(validateArtifact(file), /hash or embedded/);
  assert.equal(within(root, resolve(root, '..', 'unrelated')), false);
  assert.equal(within(root, root), false);
});

test('generated audio fixture has a real bounded PCM WAV payload', async () => {
  const parent = resolve('.tmp/ci-artifact-guard'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'wave-'));
  const path = join(root, 'tone.wav'); const digest = await writeWave(path);
  const bytes = await readFile(path);
  assert.equal(hash(bytes), digest);
  assert.equal(bytes.subarray(0, 4).toString(), 'RIFF');
  assert.equal(bytes.subarray(8, 12).toString(), 'WAVE');
  assert.equal(bytes.readUInt32LE(4), bytes.length - 8);
  assert.equal(bytes.readUInt32LE(40), 22050 * 2 * 2);
  assert.notEqual(bytes.readInt16LE(46), 0);
});

test('SmartDJ fixture preserves PCM and includes correctly padded RIFF INFO metadata', async () => {
  const parent=resolve('.tmp/ci-artifact-guard');await mkdir(parent,{recursive:true});
  const root=await mkdtemp(join(parent,'smartdj-'));
  const plain=join(root,'plain.wav'),tagged=join(root,'B.wav');
  await writeWave(plain,{seconds:1});
  const digest=await writeSmartDjWave(tagged,{seconds:1});
  const before=await readFile(plain),after=await readFile(tagged);
  assert.equal(hash(after),digest);
  assert.equal(after.readUInt32LE(4),after.length-8);
  assert.deepEqual(after.subarray(8,before.length),before.subarray(8),'PCM and format are unchanged');
  const listOffset=before.length;
  assert.equal(after.toString('ascii',listOffset,listOffset+4),'LIST');
  assert.equal(after.toString('ascii',listOffset+8,listOffset+12),'INFO');
  const end=listOffset+8+after.readUInt32LE(listOffset+4);
  assert.equal(end,after.length);
  const tags={};
  for(let offset=listOffset+12;offset<end;){
    const id=after.toString('ascii',offset,offset+4),size=after.readUInt32LE(offset+4);
    assert.equal(after[offset+8+size-1],0);
    tags[id]=after.toString('ascii',offset+8,offset+8+size-1);
    offset+=8+size+size%2;
  }
  assert.deepEqual(tags,{INAM:'B',IART:'Artist B',IPRD:'Album B',IGNR:'Rock'});
});

test('version command updates and validates the tracked lock entry with LF and CRLF', async () => {
  const parent = resolve('.tmp/ci-artifact-guard'); await mkdir(parent, { recursive: true });
  for (const newline of ['\n', '\r\n']) {
    const project = await mkdtemp(join(parent, 'version-'));
    for (const file of ['package.json', 'package-lock.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock',
      'src-tauri/tauri.conf.json', 'src/app/releaseInfo.ts', 'packaging/check-version.mjs']) {
      const target = join(project, file); await mkdir(dirname(target), { recursive: true });
      await copyFile(resolve(file), target);
    }
    const lockPath = join(project, 'src-tauri/Cargo.lock');
    const original = await readFile(lockPath, 'utf8');
    await writeFile(lockPath, original.replace(/\r?\n/g, newline));
    execFileSync(process.execPath, [join(project, 'packaging/check-version.mjs'), '--set', '1.0.1']);
    assert.match(await readFile(lockPath, 'utf8'), /name = "zone-player"\r?\nversion = "1\.0\.1"/);
    execFileSync(process.execPath, [join(project, 'packaging/check-version.mjs')]);
    const lock = await readFile(lockPath, 'utf8');
    await writeFile(lockPath, lock.replace(/(name = "zone-player"\r?\nversion = )"1\.0\.1"/, '$1"1.0.2"'));
    assert.throws(() => execFileSync(process.execPath, [join(project, 'packaging/check-version.mjs')], { stdio: 'pipe' }));
  }
});
