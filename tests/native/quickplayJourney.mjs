import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { resizeNativeWindow } from './surfaceHandoff.mjs';
import { writeWave } from './artifactSupport.mjs';

export async function checkQuickplayJourney(context) {
  const { report, invoke, command, script, asynchronous, launch, closeNormally, until, screenshot } = context;
  const folder = join(report, 'journey-media');
  await mkdir(folder);
  for (let i = 0; i < 59; i++) {
    await writeWave(join(folder, 'Journey ' + String(i).padStart(2, '0') + '.wav'), { seconds: i ? 2 : 96 });
  }
  await writeFile(join(folder, 'Journey 00.lrc'), Array.from({ length: 80 }, (_, i) =>
    '[0' + Math.floor(i / 60) + ':' + String(i % 60).padStart(2, '0') + '.00]第 ' + i + ' 行').join('\n'));
  const cover = await script(() => {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    canvas.width = canvas.height = 320;
    const gradient = ctx.createLinearGradient(0, 0, 320, 320);
    gradient.addColorStop(0, '#d64377'); gradient.addColorStop(1, '#1c356a');
    ctx.fillStyle = gradient; ctx.fillRect(0, 0, 320, 320);
    return canvas.toDataURL().split(',')[1];
  });
  await writeFile(join(folder, 'cover.png'), Buffer.from(cover, 'base64'));
  const queue = await asynchronous(async path => {
    const api = window.__TAURI_INTERNALS__, progress = api.transformCallback(() => {});
    try {
      const scan = await api.invoke('music_scan_library', { folders: [{ path, name: 'Journey' }], progress: '__CHANNEL__:' + progress });
      return scan.tracks.filter(t => t.title.startsWith('Journey ')).sort((a, b) => a.title.localeCompare(b.title)).map(t => t.id);
    } finally { api.unregisterCallback(progress); }
  }, folder);
  assert.equal(queue.length, 59);
  await invoke('music_save_playback_state', { playback: { activeTrackId: queue[0], queue, positionSeconds: 5,
    playHistory: [queue[0]], shuffle: false, repeat: 'off', volume: 0, selectedPlaylistId: 'favorites' } });
  await closeNormally();
  await launch();
  const cdp = (cmd, params) => command('POST', '/ms/cdp/execute', { cmd, params });
  const media = value => cdp('Emulation.setEmulatedMedia', { features: value ? [{ name: 'prefers-reduced-motion', value }] : [] });
  const cases = [];
  const save = () => writeFile(join(report, 'journey.json'), JSON.stringify(cases, null, 2));
  try {
    for (const [selector, reduced] of [['.quick-caption', false], ['.quick-cover-button', false], ['.quick-caption', true]]) {
      if (reduced || !cases.length) await resizeNativeWindow(context, reduced ? 920 : 1180, reduced ? 620 : 760);
      await media(reduced ? 'reduce' : 'no-preference');
      await until(() => script(() => document.querySelector('.quick-cover-button img')?.naturalWidth > 0 &&
        !document.querySelector('.motion-departure,[data-cover-flight]')), 'Ready resume artwork');
      for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
      const row = await asynchronous(async selector => {
        const trigger = document.querySelector(selector);
        trigger.focus();
        const start = performance.now();
        trigger.click();
        let flight = false, delay = null, entered = null;
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        while (performance.now() - start < 5000) {
          await frame();
          flight ||= !!document.querySelector('[data-cover-flight]');
          const stage = document.querySelector('.workspace .now-playing-stage');
          if (!stage) continue;
          entered ??= performance.now() - start;
          const card = stage.querySelector('.now-track-card'), copy = card.querySelector('.now-track-copy');
          for (const el of [card, copy]) {
            const animation = el.getAnimations().find(a => a.animationName === 'now-track-info-enter');
            if (animation) delay = animation.effect.getTiming().delay;
          }
          const opacity = [stage, card, copy].reduce((n, el) => n * Number(getComputedStyle(el).opacity), 1);
          if (opacity >= .9) return { selector, flight, delay, entered, readable: performance.now() - start };
        }
        throw Error('Track identity did not become visible');
      }, selector);
      cases.push({ ...row, reduced });
      await save();
      await until(async () => {
        const current = await invoke('music_transport_status');
        return current?.playing && current.id === queue[0] && current.position > 5;
      }, 'Native session resumed');
      await delay(1900);
      const sample = cases.at(-1);
      Object.assign(sample, await script(() => {
        const stage = document.querySelector('.workspace .now-playing-stage');
        const artist = stage.querySelector('strong .now-entity-link'), album = stage.querySelector('span .now-entity-link');
        const bounds = el => el.getBoundingClientRect();
        return { width: innerWidth, height: innerHeight, focus: document.activeElement.matches('.now-back'),
          nodes: stage.querySelectorAll('*').length, lyrics: stage.querySelectorAll('.lyrics-line').length,
          rows: stage.querySelectorAll('.now-panel-upcoming button').length,
          gap: bounds(album).top - bounds(artist).bottom, margin: getComputedStyle(artist).marginTop,
          current: stage.querySelector('[aria-current=true] strong')?.textContent };
      }));
      await save();
      if (cases.length === 1) {
        await screenshot('journey-stage');
        await script(() => document.querySelector('button[title="显示歌词"]').click());
        await until(() => script(() => document.querySelectorAll('.lyrics-stage.is-visible .lyrics-line').length === 80), 'All local lines available');
        await delay(350);
        await script(() => document.querySelector('button[title="隐藏歌词"]').click());
        await delay(550);
        sample.afterClose = await script(() => document.querySelectorAll('.lyrics-line').length);
      }
      if (reduced) {
        await script(() => {
          const area = document.querySelector('.now-panel-tracks');
          area.scrollTop = area.scrollHeight;
        });
        await until(() => script(() => document.querySelector('[aria-posinset="58"] strong')?.textContent === 'Journey 57'),
          'Windowed queue reached its last page');
        await script(() => document.querySelector('button[title="显示歌词"]').click());
        await until(() => script(() => !!document.querySelector('.lyrics-line.is-active')), 'Playing line at the restored clock');
        await script(() => {
          const current = document.querySelector('.lyrics-line.is-active');
          current.focus();
          current.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        });
        await until(() => script(() => document.activeElement.matches('.lyrics-line.is-focus')), 'Keyboard lyric navigation');
        await script(() => document.querySelectorAll('.lyrics-line')[55].click());
        await until(async () => {
          const status = await invoke('music_transport_status');
          return status.playing && status.position >= 55 && status.position < 60;
        }, 'Seek from real timed lyrics');
        sample.lyric = await until(() => script(() => {
          const active = document.querySelector('.lyrics-line.is-active.is-focus');
          if (!active) return false;
          const index = [...document.querySelectorAll('.lyrics-line')].indexOf(active);
          if (index < 55 || index >= 60) return false;
          const style = getComputedStyle(active);
          const y = style.transform === 'none' ? 0 : new DOMMatrixReadOnly(style.transform).m42;
          return { index, y, opacity: Number(style.opacity), transition: style.transitionProperty };
        }), 'Active line catches up to the native seek');
        await save();
        assert.ok(Math.abs(sample.lyric.y) < .5, 'The focused line must be at its resting position');
        assert.ok(['opacity', 'none'].includes(sample.lyric.transition), 'No cross-screen lyric motion');
        await until(() => script(() => Number(getComputedStyle(document.querySelector('.lyrics-line.is-focus')).opacity) > .95),
          'Active lyric is legible');
        await screenshot('journey-lyrics-920');
        await script(() => document.querySelector('button[title="隐藏歌词"]').click());
        await until(() => script(() => !document.querySelector('.lyrics-line')), 'Reduced motion retires hidden lyrics');
      }
      const before = await invoke('music_transport_status');
      await script(() => document.querySelector('.now-back').click());
      await until(() => script(() => !!document.querySelector('.quick-caption') &&
        !document.querySelector('.motion-departure,[data-cover-flight],.now-playing-stage')), 'Settled quickplay');
      sample.restored = await script(selector => document.activeElement.matches(selector), selector);
      const after = await invoke('music_transport_status');
      sample.position = [before.position, after.position];
      await save();
      assert.ok(after.id === queue[0] && after.playing && after.position >= before.position);
    }
    await script(() => document.querySelector('.zune-play').click());
    for (const c of cases) {
      assert.ok(c.focus && c.restored, 'Keyboard focus follows the original trigger');
      assert.equal(c.current, 'Journey 00');
      assert.equal(c.flight, !c.reduced, 'Both resume controls share the same cover');
      assert.equal(c.delay, c.reduced ? null : 60);
      assert.equal(c.margin, '0px');
      assert.ok(c.gap >= 0 && c.gap < 14);
      assert.equal(c.lyrics, 0);
      assert.ok(c.rows > 0 && c.rows < 30);
    }
    assert.equal(cases[0].afterClose, 0);
  } finally {
    await media(null);
    await resizeNativeWindow(context, 1180, 760);
  }
}
