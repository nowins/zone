import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Compare the production styles with the original analytical gradients on
// the same renderer. No reference screenshot or machine-specific fonts.
export async function checkStagePaint({ report, script, asynchronous, screenshot }, width) {
  const names = ['stage-paint-', 'stage-reference-'].map(prefix => prefix + width);
  try {
    const geometry = await asynchronous(async () => {
      const shell = document.createElement('div');
      shell.id = 'paint-test';
      shell.className = 'shell shell-now-playing';
      shell.dataset.surfaceTheme = 'dark';
      shell.inert = true;
      shell.style.cssText = 'position:fixed;inset:0;z-index:999999;transition:none';
      const stage = document.createElement('div');
      stage.className = 'now-playing-stage';
      stage.style.display = 'none';
      const controls = document.createElement('div');
      controls.className = 'now-transport';
      controls.style.cssText = 'position:absolute;inset:0 auto auto 0;width:520px;height:430px;background:#27192e';
      shell.append(stage, controls);
      document.body.append(shell);
      for (const [i, progress] of [0, .01, 1, 3.14, 12, 30, 33.33, 46.72, 50, 77, 89.89, 99, 100].entries()) {
        for (const [col, className] of ['zune-volume', 'zune-progress'].entries()) {
          const track = document.createElement('div');
          track.className = className;
          track.style.cssText = `position:absolute;display:block;width:auto;transform:none;left:${col ? 190 : 15}px;top:${8 + 32 * i}px;height:24px`;
          const input = document.createElement('input');
          input.type = 'range';
          input.step = 'any';
          input.value = String(progress);
          input.style.cssText = `width:${col ? 310 : 96}px;--range-progress:${progress}%;transition:none`;
          track.append(input);
          controls.append(track);
        }
      }
      const image = new Image();
      image.src = getComputedStyle(shell).backgroundImage.slice(5, -2);
      await image.decode();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return [image.naturalWidth, image.naturalHeight, devicePixelRatio];
    });
    assert.deepEqual(geometry.slice(0, 2), [128, 128]);
    await screenshot(names[0]);
    await asynchronous(async () => {
      const style = document.createElement('style');
      style.textContent = `
        #paint-test { background-image: radial-gradient(ellipse at 54% 44%, rgba(80,48,70,.09), transparent 53%); }
        #paint-test input { position:static; isolation:auto; }
        #paint-test input::before, #paint-test input::after { content:none; }
        #paint-test input::-webkit-slider-runnable-track {
          background: linear-gradient(90deg, rgba(var(--surface-bright),.92) 0 var(--range-progress), rgba(var(--surface-ink),.24) var(--range-progress) 100%);
        }`;
      document.querySelector('#paint-test').append(style);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await screenshot(names[1]);
    const files = await Promise.all(names.map(name => readFile(join(report, name + '.png'), 'base64')));
    const diff = await asynchronous(async files => {
      const pixels = [];
      for (const source of files) {
        const image = await createImageBitmap(new Blob([Uint8Array.from(atob(source), c => c.charCodeAt(0))], { type: 'image/png' }));
        const { width, height } = image;
        const ctx = new OffscreenCanvas(width, height).getContext('2d');
        ctx.drawImage(image, 0, 0);
        image.close();
        pixels.push(ctx.getImageData(0, 0, width, height).data);
      }
      let max = 0, bright = 0;
      for (let i = 0; i < pixels[0].length; ++i) {
        max = Math.max(max, Math.abs(pixels[0][i] - pixels[1][i]));
        if (i % 4 === 0 && pixels[0][i] > 150) bright++;
      }
      return { max, bright, pixels: pixels[0].length / 4 };
    }, files);
    await writeFile(join(report, 'stage-paint-' + width + '.json'), JSON.stringify({ geometry, diff }));
    assert.ok(diff.bright > 1000, 'The seek and volume fills must be visible');
    assert.ok(diff.max <= 2, 'Only eight-bit gradient interpolation and dithering may differ');
  } finally {
    await script(() => document.querySelector('#paint-test')?.remove());
  }
}
