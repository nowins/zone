// Generate a private fixture set, independent of the user's library and player profile.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const output = process.argv.includes('--output');
if (output && process.platform !== 'win32') throw Error('WASAPI requires a Windows client.');
const root = resolve(import.meta.dirname, '../..');
const parent = join(root, '.tmp', 'playback-tests');
await mkdir(parent, { recursive: true });
const fixtures = await mkdtemp(join(parent, 'formats-'));
console.log(fixtures);
const wave = join(fixtures, 'sample.wav');
const run = (...args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-n', ...args], { stdio: 'inherit', windowsHide: true });
run('-f', 'lavfi', '-i', 'aevalsrc=0.25*sin(2*PI*440*t)|0.2*sin(2*PI*660*t):s=44100:d=32', '-c:a', 'pcm_s16le', wave);
for (const [file, codec] of Object.entries({
  'sample.mp3': 'libmp3lame', 'sample.flac': 'flac', 'sample.m4a': 'aac', 'sample.aac': 'aac',
  'sample.ogg': 'libvorbis', 'alac.m4a': 'alac',
})) run('-i', wave, '-c:a', codec, join(fixtures, file));
const options = { cwd: join(root, 'src-tauri'), stdio: 'inherit', windowsHide: true, env: { ...process.env, ZONE_AUDIO_FIXTURES: fixtures } };
const filters = ['formats_match_pcm_and_seek_to_the_same_signal'];
if (output) filters.push('output_tracks_the_device_clock_and_owns_only_one_stream');
execFileSync('cargo', ['test', '--locked', '-p', 'zone-playback', '--lib', '--', '--ignored',
  '--nocapture', '--test-threads=1', ...filters], options);
