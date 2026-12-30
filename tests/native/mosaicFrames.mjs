import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { build } from 'esbuild';

export async function checkMosaicFrames({ command, report }) {
  const { outputFiles } = await build({
    entryPoints: [join(import.meta.dirname, 'mosaicFrameFixture.mjs')],
    bundle: true, platform: 'browser', format: 'iife', globalName: 'mosaicFixture', write: false,
  });
  const script = outputFiles[0].text + '\nreturn mosaicFixture.compare(...arguments);';
  const results = [];
  for (const args of [[920, 620, 1.25, 1], [1180, 760, 2, 2], [1460, 860, 1, 2], [953, 637, 2.5, 2]]) {
    const stats = await command('POST', '/execute/sync', { script, args });
    results.push(stats);
    await writeFile(join(report, 'mosaic-frames.json'), JSON.stringify(results, null, 2));
    assert.equal(stats.calibration.length, 15);
    assert.ok(stats.calibration.every(c => c.wall === 0), 'Full wall clears must repeat before lighting.');
    assert.ok(stats.calibration.slice(-4).every(c => c.lit === 0), 'Unstable lighting in the full redraw control.');
    assert.equal(stats.movingLights.length, 6);
    assert.ok(stats.movingLights.every(c => c.wall === 0 && c.lit === 0), 'Moving light controls must match on full redraws.');
    assert.equal(stats.unlitDifferences, 0, 'The entire wall texture must match before lighting.');
    assert.equal(stats.differences, 0, 'Every output pixel must match an unconditional full redraw.');
    assert.ok(stats.compared > 0 && stats.frames === 26);
    assert.equal(stats.relit.length, stats.frames);
    assert.ok(stats.relit.every(changed => changed === 0), 'Lighting the same reference texture twice changed a pixel.');
    assert.equal(stats.passes[1], 1, 'A light-only update needs just the final shader.');
    assert.ok(stats.full.every(draws => draws > 1));
    assert.ok(stats.passes.some((draws, i) => draws > 1 && draws < stats.full[i]), 'A turn must repaint a subset of the wall.');
    assert.equal(stats.entrance.length, 11);
    if (stats.version === 2) {
      assert.deepEqual(stats.format.bits, [8, 0, 0, 0]);
      assert.deepEqual(stats.format.reference, [8, 8, 8, 8]);
      assert.equal(stats.format.frames, stats.frames + stats.entrance.length);
      assert.equal(stats.format.unlit, 0, 'Every reference wall pixel must be opaque and match the single channel.');
      assert.equal(stats.format.lit, 0, 'Every RGBA output pixel must match the full-color control.');
    }
    assert.ok(stats.entrance.every(f => f.compared > 0 && f.wall === 0 && f.lit === 0), 'Entry must match the uncropped full grid.');
    assert.ok(stats.entrance.every(f => f.draws <= f.full) && stats.entrance.some(f => f.draws < f.full / 2),
      'Settled faces stay in place while the last groups reveal.');
  }
}
