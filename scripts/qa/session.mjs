// Use the compatibility player's real policy as an independent oracle.
// No player is launched and no audio device or user database is needed.
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '../..');
const tree = execFileSync('cargo', ['tree', '--locked', '-p', 'zone-playback', '--features', 'transport',
  '--edges', 'normal', '--prefix', 'none'], { cwd: join(root, 'src-tauri'), windowsHide: true, encoding: 'utf8' });
assert.doesNotMatch(tree, /^(?:tauri(?:-[^ ]+)?|wry|webview2-com|rusqlite|libsqlite3-sys|sqlx) /m,
  'The standalone transport must not depend on a window runtime or application database');
const parent = join(root, '.tmp', 'playback-tests');
await mkdir(parent, { recursive: true });
const traces = join(await mkdtemp(join(parent, 'session-')), 'actions.json');
const source = await readFile(join(root, 'src', 'utils', 'playback.ts'), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
});
const { createShuffleOrder, resolvePreviousAction, resolveQueueEntryMove, playableQueueEntries } =
  await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));

const rows = [];
for (const trackIds of [[], ['a'], ['a', 'b'], ['a', 'b', 'c', 'd', 'e'], ['a', 'a', 'b'], ['a', 'b', 'a', 'c']]) {
  const entries = trackIds.map((trackId, i) => ({ entryId: `entry-${i}`, trackId }));
  const queue = entries.map(entry => entry.entryId);
  const allTracks = [...new Set(trackIds)];
  for (const availableTrackIds of [allTracks, allTracks.filter(id => id !== 'b'), []]) {
    for (const shuffleEnabled of [false, true]) {
      const initial = shuffleEnabled ? createShuffleOrder(queue, queue[1] ?? null, () => 0.25) : null;
      for (const current of [...queue, null, 'missing']) {
        for (const repeat of ['off', 'one', 'all']) {
          for (const reason of ['next', 'previous', 'ended']) {
            for (const adaptive of [false, true]) {
              for (const position of [0, 3, 3.001]) {
                let order = initial;
                let playable = playableQueueEntries(entries, order, availableTrackIds);
                const index = playable.findIndex(entry => entry.entryId === current);
                if (shuffleEnabled && repeat === 'all' && reason !== 'previous'
                    && playable.length > 1 && index === playable.length - 1) {
                  order = createShuffleOrder(queue, current, () => 0.75);
                  playable = playableQueueEntries(entries, order, availableTrackIds);
                }
                const restart = (reason === 'ended' && repeat === 'one') || (index >= 0 && reason === 'previous'
                  && resolvePreviousAction(position, adaptive) === 'restart');
                const step = restart ? { kind: 'restart' }
                  : resolveQueueEntryMove(playable, current, reason === 'previous' ? -1 : 1, repeat);
                rows.push({ entries, shuffled: initial, shuffleEnabled, availableTrackIds, current, repeat, reason,
                  adaptive, position, order: order ?? queue, expected: step.kind === 'move' ? step.entry.entryId : step.kind });
              }
            }
          }
        }
      }
    }
  }
}
await writeFile(traces, JSON.stringify(rows));
console.log(`Comparing ${rows.length} transport decisions in ${traces}`);
const run = execFileSync('cargo', ['test', '--locked', ...(process.argv.includes('--release') ? ['--release'] : []), '-p', 'zone-player', '--lib', 'replay_compatibility_queue', '--', '--ignored'], {
  cwd: join(root, 'src-tauri'), stdio: ['ignore','pipe','inherit'], encoding: 'utf8', windowsHide: true,
  env: { ...process.env, ZONE_SESSION_TRACES: traces },
});
process.stdout.write(run);
assert.match(run, /test result: ok\. 1 passed;/, 'No queue policy was compared');
