import assert from 'node:assert/strict';
import { checkStagePaint } from './stagePaint.mjs';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';

export async function resizeNativeWindow({ ownedProcesses, executable, manifest, script, until }, width, height) {
  const processes = ownedProcesses();
  assert.equal(processes.length, 1);
  const result = await promisify(execFile)('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    join(import.meta.dirname, 'setBaselineWindow.ps1'), '-RootPid', String(processes[0]),
    '-ExpectedExecutable', executable, '-Identifier', manifest.identifier, '-Width', String(width), '-Height', String(height)],
  { windowsHide: true, timeout: 30000 });
  const observed = await script(() => [innerWidth, innerHeight, devicePixelRatio]);
  await until(() => script((w, h) => innerWidth === w && innerHeight === h, width, height),
    'Native handoff size ' + result.stdout.trim() + ' initially ' + observed, 10000);
}

export async function checkSurfaceHandoff({ report, command, script, asynchronous, until, screenshot,
  executable, manifest, ownedProcesses }) {
  const cdp = (cmd, params) => command('POST', '/ms/cdp/execute', { cmd, params });
  const media = features => cdp('Emulation.setEmulatedMedia', { features });
  const save = data => writeFile(join(report, 'handoff.json'), JSON.stringify(data, null, 2));
  const sizes = [];
  const comparePatch = async (width, names) => {
    // Compare a central patch away from the independent FLIP cover and transport.
    const files = await Promise.all(names.map(name =>
      readFile(join(report, name + '-' + width + '.png'), 'base64')));
    return asynchronous(async images => {
      const patch = new OffscreenCanvas(1, 1);
      const context = patch.getContext('2d', { willReadFrequently: true });
      const pixels = [];
      for (const png of images) {
        const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
        const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        try {
          patch.width = Math.floor(image.width * .24);
          patch.height = Math.floor(image.height * .35);
          context.drawImage(image, -Math.floor(image.width * .44), -Math.floor(image.height * .25));
          pixels.push(new Uint32Array(context.getImageData(0, 0, patch.width, patch.height).data.buffer));
        } finally { image.close(); }
      }
      const [before, after] = pixels;
      let changed = 0, varied = 0;
      for (let i = 0; i < before.length; ++i) {
        if (before[i] !== after[i]) ++changed;
        if (before[i] !== before[0]) ++varied;
      }
      return { area: before.length, varied, changed };
    }, files);
  };
  const resize = (width, height) => resizeNativeWindow({ ownedProcesses, executable, manifest, script, until }, width, height);
  const keyboardMode = async () => {
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  };
  const checkIcons = async selectors => {
    const result = await script(selectors => {
      const isolated = icon => getComputedStyle(icon).willChange.includes('transform');
      return {
        controls: selectors.map(selector => {
          const icon = document.querySelector(selector);
          return !!icon && isolated(icon) && getComputedStyle(icon).visibility === 'visible';
        }),
        otherRows: [...document.querySelectorAll('.now-panel-tracks button:not(.now-panel-current) svg')].filter(isolated).length,
      };
    }, selectors);
    assert.deepEqual(result, { controls: selectors.map(() => true), otherRows: 0 },
      'Only the visible controls and the current row need separate vector surfaces');
  };
  const enter = async width => {
    await keyboardMode();
    await asynchronous(async () => {
      document.querySelector('.shell:not(.shell-now-playing) .player-cover').focus();
      document.querySelector('.quickplay-viewport').scrollLeft = 120;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    if (width) await screenshot('home-' + width);
    const entry = await asynchronous(async () => {
      const root = document.querySelector('.shell:not(.shell-now-playing)');
      const viewport = root.querySelector('.quickplay-viewport');
      const glow = root.querySelector('.audio-glow-canvas');
      const audio = document.querySelector('audio');
      const left = viewport.scrollLeft;
      const animate = Element.prototype.animate;
      let fade;
      Element.prototype.animate = function (...args) {
        const result = animate.apply(this, args);
        if (this === root) {
          fade = result;
          result.pause();
          result.currentTime = 0;
        }
        return result;
      };
      try {
        root.querySelector('.player-cover').click();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const departure = viewport.closest('.motion-departure');
        const frozen = departure?.contains(glow) && glow.width > 0 && glow.height > 0 && viewport.scrollLeft === left;
        return { left, frozen, original: departure?.firstElementChild === root, inert: departure?.inert,
          audio: audio === document.querySelector('audio') && !departure?.contains(audio),
          paused: fade?.playState === 'paused' && getComputedStyle(root).opacity === '1' };
      } finally { Element.prototype.animate = animate; }
    });
    assert.ok(entry.original && entry.inert && entry.audio && entry.frozen && entry.paused, JSON.stringify(entry));
    if (width) await screenshot('home-exit-' + width);
    entry.retired = await asynchronous(async () => {
      const root = document.querySelector('.motion-departure > .shell');
      const glow = root.querySelector('.audio-glow-canvas');
      for (const a of root.getAnimations()) a.play();
      while (root.isConnected) await new Promise(resolve => requestAnimationFrame(resolve));
      return !glow.isConnected && !glow.width && !glow.height;
    });
    assert.ok(entry.retired, JSON.stringify(entry));
    await until(() => script(() => document.activeElement?.matches('.now-back') &&
      document.querySelector('.workspace .now-mosaic-canvas')?.width > 0 && !document.querySelector('.motion-departure')),
    'Keyboard arrival with a wall');
    if (width) {
      entry.pixels = await comparePatch(width, ['home', 'home-exit']);
      assert.ok(entry.pixels.varied > 0);
      assert.equal(entry.pixels.changed, 0, 'The home page must keep its original pixels under the fade');
    }
    return entry;
  };
  const home = () => until(() => script(() => document.activeElement?.matches('.player-cover') &&
    !document.querySelector('.motion-departure,.now-playing-stage,[data-cover-flight]')), 'Focus returned to the player cover');
  try {
    await media([{ name: 'prefers-reduced-motion', value: 'no-preference' }]);
    const { outputFiles } = await build({ entryPoints: [join(import.meta.dirname, 'glowFrameFixture.mjs')],
      bundle: true, jsx: 'automatic', write: false, platform: 'browser', format: 'iife', globalName: 'glowFixture',
      define: { 'process.env.NODE_ENV': '"production"' } });
    const glow = await command('POST', '/execute/sync', { script: outputFiles[0].text + '\nreturn glowFixture.compareGlow();', args: [] });
    await writeFile(join(report, 'glow-frames.json'), JSON.stringify(glow, null, 2));
    assert.ok(glow.compared > 0 && glow.visible > 0 && glow.blank);
    assert.equal(glow.differences, 0, 'Glow damage must match full clearing at every pixel');
    for (const [width, height] of [[1180, 760], [920, 620]]) {
      await resize(width, height);
      await checkStagePaint({ report, script, asynchronous, screenshot }, width);
      await checkIcons(['.titlebar .window-controls svg', '.player .zune-play svg']);
      const title = await script(() => {
        const ghost = document.querySelector('.quickplay-ghost');
        const reference = ghost.cloneNode(false);
        reference.textContent = 'quickplay';
        reference.style.visibility = 'hidden';
        ghost.after(reference);
        try {
          const a = ghost.getBoundingClientRect(), b = reference.getBoundingClientRect();
          const parts = Array.from(ghost.children);
          const split = matchMedia('(min-resolution: 1.5dppx)').matches && CSS.supports('overflow-clip-margin: 0.1em');
          return { text: ghost.textContent, hidden: ghost.getAttribute('aria-hidden'),
            delta: Math.max(...['x', 'y', 'width', 'height'].map(k => Math.abs(a[k] - b[k]))),
            local: !split || (parts.length === 4 && parts.every(el =>
              getComputedStyle(el).transform !== 'none' && el.getBoundingClientRect().width < a.width / 2)) };
        } finally { reference.remove(); }
      });
      assert.equal(title.text, 'quickplay');
      assert.equal(title.hidden, 'true');
      assert.ok(title.local && title.delta < 1, 'One inert depth plane with the original word geometry');
      const entry = await enter(width);
      await delay(2400);
      const presentation = await script(() => {
        const stage = document.querySelector('.now-playing-stage');
        const artist = stage.querySelector('.now-artist-canvas');
        const style = getComputedStyle(artist);
        return { blank: artist.width === 0 && artist.height === 0, measured: artist.clientWidth > 0 && artist.clientHeight > 0,
          hidden: style.visibility === 'hidden' && style.filter === 'none',
          settled: getComputedStyle(stage).opacity === '1' && !stage.getAnimations().some(a => a.animationName === 'now-stage-dissolve') };
      });
      assert.deepEqual(presentation, { blank: true, measured: true, hidden: true, settled: true });
      await checkIcons(['.now-back svg', '.now-transport .zune-play svg']);
      await screenshot('stage-' + width);
      const evidence = await asynchronous(async () => {
        const stage = document.querySelector('.now-playing-stage');
        const wall = stage.querySelector('.now-mosaic-canvas');
        const glow = stage.querySelector('.audio-glow-canvas');
        const animate = Element.prototype.animate;
        // Freeze only the outgoing shell at its first keyframe, outside timed measurements.
        let fade;
        Element.prototype.animate = function (...args) {
          const animation = animate.apply(this, args);
          if (this === stage.closest('.shell') || this.matches('.motion-departure > .shell')) {
            fade = animation;
            fade.pause();
            fade.currentTime = 0;
          }
          return animation;
        };
        try {
          document.querySelector('.now-back').click();
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const shell = document.querySelector('.motion-departure');
          const singleBacking = [shell.firstElementChild, stage].every(node => {
            const style = getComputedStyle(node);
            return style.backgroundImage === 'none' && style.backgroundColor === 'rgba(0, 0, 0, 0)';
          });
          return { original: shell?.firstElementChild === stage.closest('.shell'), singleBacking, inert: shell?.inert, stage: shell?.contains(stage), wall: shell?.contains(wall),
            glow: shell?.contains(glow), alpha: shell && getComputedStyle(shell.firstElementChild).opacity,
            audio: document.querySelectorAll('audio').length, paused: fade?.playState === 'paused',
            fadeOnly: fade?.effect.getKeyframes().every(key => !('transform' in key)) };
        } finally { Element.prototype.animate = animate; }
      });
      await screenshot('departure-' + width);
      assert.deepEqual(evidence, { original: true, singleBacking: true, inert: true, stage: true, wall: true, glow: true, alpha: '1', audio: 1, paused: true, fadeOnly: true });
      const retired = await asynchronous(async () => {
        const shell = document.querySelector('.motion-departure > .shell');
        const glow = shell.querySelector('.audio-glow-canvas');
        const intact = glow.width > 0 && glow.height > 0;
        for (const animation of shell.getAnimations()) animation.play();
        while (shell.isConnected) await new Promise(resolve => requestAnimationFrame(resolve));
        return intact && !glow.isConnected && !glow.width && !glow.height;
      });
      assert.ok(retired, 'The stage glow must survive the fade and release its backing on removal');
      await home();
      const pixels = await comparePatch(width, ['stage', 'departure']);
      sizes.push({ width, height, title, entry, presentation, evidence, retired, pixels });
      await save(sizes);
      assert.ok(pixels.area > 0 && pixels.varied > 0, 'Non-blank wall');
      assert.equal(pixels.changed, 0, 'The departing wall retained exactly the previous frame');
    }
    await enter();
    await delay(2000);
    const reversal = await asynchronous(async () => {
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const old = document.querySelector('.now-mosaic-canvas');
      const gl = old.getContext('webgl2') || old.getContext('webgl');
      const proto = Object.getPrototypeOf(gl);
      const { linkProgram, texImage2D } = proto;
      let links = 0, uploads = 0;
      proto.linkProgram = function (...args) { ++links; return linkProgram.apply(this, args); };
      proto.texImage2D = function (...args) {
        if (args.length === 6) ++uploads;
        return texImage2D.apply(this, args);
      };
      try {
        document.querySelector('.now-back').click();
        await frame();
        const departing = !!old.closest('.motion-departure');
        document.querySelector('.shell:not(.shell-now-playing) .player-cover').click();
        await new Promise(resolve => setTimeout(resolve, 2000));
        const current = document.querySelector('.shell-now-playing .now-mosaic-canvas');
        return { departing, same: current === old, live: !!current?.width && !gl.isContextLost(), links, uploads };
      } finally {
        proto.linkProgram = linkProgram;
        proto.texImage2D = texImage2D;
      }
    });
    await save([...sizes, { reversal }]);
    assert.deepEqual(reversal, { departing: true, same: true, live: true, links: 0, uploads: 0 },
      'A reversal must keep the same live context and resident covers');
    await until(() => script(() => document.querySelector('.now-back') && !document.querySelector('.motion-departure')), 'Reversal settled');
    await script(() => document.querySelector('.now-back').click());
    await home();
    await media([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    await until(() => script(() => matchMedia('(prefers-reduced-motion: reduce)').matches), 'Reduced motion enabled');
    const reduced = await asynchronous(async () => {
      let layers = 0;
      const observer = new MutationObserver(records => {
        for (const record of records) for (const n of record.addedNodes) if (n.matches?.('.motion-departure,[data-cover-flight]')) layers++;
      });
      observer.observe(document.body, { childList: true });
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      try {
        document.querySelector('.player-cover').click();
        await frame(); await frame();
        const width = document.querySelector('.now-mosaic-canvas')?.width;
        document.querySelector('.now-back').click();
        await frame(); await frame();
        return { width, layers, home: !!document.querySelector('.quickplay') };
      } finally { observer.disconnect(); }
    });
    await save([...sizes, { reversal }, { reduced }]);
    assert.ok(reduced.width > 0 && reduced.layers === 0 && reduced.home);
    await media([{ name: 'prefers-reduced-motion', value: 'no-preference' }]);
    await until(() => script(() => !matchMedia('(prefers-reduced-motion: reduce)').matches), 'Normal motion restored');
    await script(() => Array.from(document.querySelectorAll('nav[aria-label="主要导航"] button'))
      .find(button => button.textContent === '收藏').click());
    await until(() => script(() => !!document.querySelector('.workspace .collection-connected') &&
      !document.querySelector('.motion-departure')), 'Library ready for handoff');
    assert.equal(await script(() => getComputedStyle(document.querySelector('.player .zune-play svg')).willChange),
      'auto', 'Other browsing pages keep their existing layer policy');
    await keyboardMode();
    const library = await asynchronous(async () => {
      const canvas = document.querySelector('.shell > .audio-glow-canvas');
      const page = document.querySelector('.workspace .collection-connected');
      const trigger = document.querySelector('.shell .player-cover');
      trigger.focus({ preventScroll: true });
      const focused = document.activeElement === trigger && trigger.matches(':focus-visible');
      trigger.click();
      await new Promise(resolve => requestAnimationFrame(resolve));
      const exit = document.querySelector('.motion-departure');
      return { focused, glow: !!canvas && !!exit?.contains(canvas), clipped: !!exit?.querySelector('.collection-connected') &&
        !exit.contains(page), audio: document.querySelectorAll('audio').length };
    });
    await save([...sizes, { reversal }, { reduced }, { library }]);
    assert.deepEqual(library, { focused: true, glow: true, clipped: true, audio: 1 });
    await until(() => script(() => document.activeElement?.matches('.now-back') && !document.querySelector('.motion-departure')),
      'Arrival from the library');
    await script(() => document.querySelector('.now-back').click());
    await home();
  } finally {
    await media([]);
    await resize(1180, 760);
  }
}
