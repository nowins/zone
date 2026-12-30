import { createHash } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import assert from 'node:assert/strict';

export const hash = value => createHash('sha256').update(value).digest('hex');
export function verifyShellIsolation(before, after, manifest, executable) {
  assert.deepEqual(after.protected, before.protected, 'Production Shell registry and shortcut must remain unchanged.');
  assert.equal(after.isolated.app.exists, true, 'This CI AppUserModelId must be registered.');
  const icon = after.isolated.app.values.find(value => value.name === 'IconUri')?.value;
  assert.equal(typeof icon, 'string');
  assert.equal(resolve(icon).toLowerCase(), resolve(executable).toLowerCase());
  assert.equal(after.isolated.shortcut.exists, true, 'This CI shortcut must exist.');
  assert.equal(resolve(after.isolated.shortcut.target).toLowerCase(), resolve(executable).toLowerCase());
  assert.equal(after.isolated.shortcut.appUserModelId, manifest.identifier);
  assert.equal(after.isolated.shortcut.icon.toLowerCase(), `${executable},0`.toLowerCase());
}
export function within(root, path) {
  const difference = relative(root, path);
  return difference !== '' && difference !== '..' && !difference.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(difference);
}
export async function validateArtifact(manifestPath) {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (manifest.format !== 'ZoneNativeCI' || manifest.version !== 2
    || !/^com\.zone\.player\.ci\.run-[a-z0-9-]+$/.test(manifest.identifier)
    || manifest.executable !== 'zone-player.exe' || !/^[a-f0-9]{40}$/.test(manifest.sourceSha)
    || manifest.shellIdentity?.appUserModelId !== manifest.identifier
    || manifest.shellIdentity?.shortcut !== `Zone-${manifest.identifier}.lnk`
    || manifest.shellIdentity?.executableAlias !== false) {
    throw Error('Refusing an artifact without a dedicated CI application identity.');
  }
  const directory = await realpath(dirname(manifestPath));
  const executable = await realpath(resolve(directory, manifest.executable));
  if (!within(directory, executable)) throw Error('Artifact executable escapes its directory.');
  const binary = await readFile(executable);
  if (hash(binary) !== manifest.executableSha256 || !binary.includes(Buffer.from(manifest.identifier))) {
    throw Error('Artifact hash or embedded application identity does not match.');
  }
  return { manifest, executable };
}
export async function writeWave(path, { seconds = 2, channels = 1, sweep = false } = {}) {
  const rate = 22050, frames = Math.round(rate * seconds), stride = channels * 2;
  const bytes = Buffer.alloc(44 + frames * stride);
  bytes.write('RIFF', 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(channels, 22);
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate * stride, 28); bytes.writeUInt16LE(stride, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36); bytes.writeUInt32LE(frames * stride, 40);
  if (sweep) {
    assert.equal(channels, 2);
    // Opposing chirps plus deterministic wideband noise change both spectra.
    const period = Math.min(frames, 4 * rate);
    let seed = 1;
    const noise = () => ((seed = Math.imul(seed, 1664525) + 1013904223 | 0) / 2**31) * 1200;
    for (let i = 0; i < period; i++) {
      const t = i / rate;
      const wave = phase => Math.round(4200 * Math.sin(2 * Math.PI * phase) + noise());
      bytes.writeInt16LE(wave(80*t + 800*t*t), 44 + i*stride);
      bytes.writeInt16LE(wave(6480*t - 800*t*t), 46 + i*stride);
    }
    if (period) bytes.fill(bytes.subarray(44,44+period*stride), 44+period*stride);
  } else for (let i = 0; i < frames; i++) {
    const value = Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 3000);
    for (let ch = 0; ch < channels; ch++) bytes.writeInt16LE(value, 44 + i * stride + ch * 2);
  }
  await writeFile(path, bytes);
  return hash(bytes);
}
