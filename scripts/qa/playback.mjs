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
for (const rate of [96000, 192000]) {
  const original = join(fixtures, `wide-${rate}.wav`);
  run('-f', 'lavfi', '-i', `aevalsrc=0.21*sin(2*PI*t*(230+9700*t))|0.22*cos(2*PI*t*(170+3721*t)):s=${rate}:d=2`, '-c:a', 'pcm_s24le', original);
  run('-i', original, '-c:a', 'alac', join(fixtures, `wide-${rate}.m4a`));
}
// Sparse VBR packets make a startup bitrate estimate shorter than the actual recording.
const sparse = join(fixtures, 'variable.wav');
run('-f', 'lavfi', '-i', "aevalsrc='0.13*sin(2*PI*440*t)*lt(mod(t,11),0.24)|0.12*sin(2*PI*660*t)*lt(mod(t,11),0.24)':s=44100:d=25",
  '-c:a', 'pcm_s16le', sparse);
run('-i', sparse, '-c:a', 'aac', join(fixtures, 'variable.aac'));
const edited = join(fixtures, 'edit.m4a');
run('-f', 'lavfi', '-i', 'aevalsrc=0.21*sin(2*PI*t*(240+4200*t))|0.22*cos(2*PI*t*(460+3721*t)):s=44100:d=4', '-c:a', 'aac', edited);
// Compare both decoders after identical pre-roll, including AAC noise substitution.
run('-ss', '1.5', '-i', edited, '-ss', '0.25', '-t', '0.5', '-f', 'f32le', join(fixtures, 'seek.f32'));
const options = { cwd: join(root, 'src-tauri'), stdio: ['ignore','pipe','inherit'], encoding: 'utf8', windowsHide: true,
  env: { ...process.env, ZONE_AUDIO_FIXTURES: fixtures } };
const filters = ['variable_bitrate_seek_uses_decoded_frames', 'formats_match_pcm_and_seek_to_the_same_signal', 'high_resolution_and_edited_movies_preserve_the_presentation'];
if (output) filters.push('output_tracks_the_device_clock_and_owns_only_one_stream',
  'device_notifications_survive_recreating_the_last_player',
  'standalone_transport_survives_unsubscribe_device_reset_and_late_events');
const report = execFileSync('cargo', ['test', '--locked', '-p', 'zone-playback', ...(output ? ['--features','transport'] : []), '--lib', '--', '--ignored',
  '--nocapture', '--test-threads=1', ...filters], options);
process.stdout.write(report);
if (!report.includes(`test result: ok. ${filters.length} passed;`)) throw Error('Incomplete native playback test set');
