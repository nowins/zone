// Use the compatibility player's real policy as an independent oracle.
// No player is launched and no audio device or user database is needed.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '../..');
const parent = join(root, '.tmp', 'playback-tests');
await mkdir(parent, { recursive: true });
const traces = join(await mkdtemp(join(parent, 'session-')), 'actions.json');
const source = await readFile(join(root, 'src', 'utils', 'playback.ts'), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
});
const { createShuffleOrder, resolvePreviousAction, resolveQueueMove } =
  await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));

const rows = [];
for (const queue of [[], ['a'], ['a', 'b'], ['a', 'b', 'c', 'd', 'e'], ['a', 'a', 'b']]) {
  for (const shuffle of [false, true]) {
    const initial = shuffle ? createShuffleOrder(queue, 'b', () => 0.25) : queue;
    for (const current of new Set([...queue, 'missing'])) {
      for (const repeat of ['off', 'one', 'all']) {
        for (const reason of ['next', 'previous', 'ended']) {
          for (const adaptive of [false, true]) {
            for (const position of [0, 3, 3.001]) {
              let order = initial;
              const index = initial.indexOf(current);
              if (shuffle && repeat === 'all' && reason !== 'previous' && initial.length > 1 && index === initial.length - 1) {
                order = createShuffleOrder(queue, current, () => 0.75);
              }
              const restart = (reason === 'ended' && repeat === 'one') || (queue.length && reason === 'previous'
                && resolvePreviousAction(position, adaptive) === 'restart');
              const step = restart ? { kind: 'restart' }
                : resolveQueueMove(order, current, reason === 'previous' ? -1 : 1, repeat);
              rows.push({ queue, shuffled: shuffle ? initial : null, current, repeat, reason,
                adaptive, position, order, expected: step.kind === 'move' ? step.trackId : step.kind });
            }
          }
        }
      }
    }
  }
}
await writeFile(traces, JSON.stringify(rows));
console.log(`Comparing ${rows.length} transport decisions in ${traces}`);
execFileSync('cargo', ['test', '--locked', '-p', 'zone-player', '--lib', 'replay_compatibility_queue', '--', '--ignored'], {
  cwd: join(root, 'src-tauri'), stdio: 'inherit', windowsHide: true,
  env: { ...process.env, ZONE_SESSION_TRACES: traces },
});
