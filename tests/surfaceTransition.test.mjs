import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { SurfaceTransition, snapshotSurface } from "../.tmp/visualizer-tests/motion/surfaceTransition.js";
import { resolvePageTransition } from "../.tmp/visualizer-tests/motion/pageTransition.js";
import { NAVIGATION_MOTION, BROWSE_MOTION, NOW_PLAYING_MOTION, MOTION_EASINGS } from "../.tmp/visualizer-tests/motion/tokens.js";
import { playBrowseTransition, prepareBrowseTransition } from "../.tmp/visualizer-tests/motion/browseTransition.js";

function setup(t) {
  const dom = new JSDOM('<body><div class="shell"><audio></audio><main class="workspace"><section class="quickplay"><div class="quickplay-ghost">quickplay</div><div class="quickplay-viewport"><div class="quick-group"><button id="pin" data-collection-focus="pin">封面</button></div></div></section></main></div></body>', { pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const { window } = dom, { document } = window, animations = [];
  window.DOMMatrixReadOnly = class {
    constructor(value) {
      const numbers = value?.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
      this.m41 = value?.startsWith("matrix(") ? numbers[4] : numbers[1] ?? 0;
      this.m42 = value?.startsWith("matrix(") ? numbers[5] : numbers[2] ?? 0;
    }
  };
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    const x = new window.DOMMatrixReadOnly(this.style.transform).m41;
    return { left: 48 + x, top: 106, right: 1132 + x, bottom: 686, width: 1084, height: 580 };
  };
  window.HTMLElement.prototype.getAnimations = function (options) {
    return animations.filter(a => !a.cancelled && (a.node === this || options?.subtree && this.contains(a.node)));
  };
  window.HTMLElement.prototype.animate = function (frames, options) {
    const animation = { node: this, effect: { target: this }, frames, options, cancelled: false, playState: 'running', onfinish: null,
      cancel() { this.cancelled = true; this.playState = 'idle'; }, finish() { this.playState = 'finished'; this.onfinish?.(); } };
    animations.push(animation); return animation;
  };
  const host = document.querySelector("main"), motion = new SurfaceTransition(host);
  const mount = (className) => { const page = document.createElement("section"); page.className = className; page.innerHTML = '<div class="quick-group">内容</div>'; host.replaceChildren(page); return page; };
  return { document, host, motion, animations, mount };
}

test("departing surfaces retain their own palette across light and dark navigation", t => {
  const { document, mount } = setup(t);
  const shell = document.querySelector(".shell");
  for (const theme of ["light", "dark"]) {
    shell.dataset.surfaceTheme = theme;
    const page = mount("collection-connected");
    const copy = snapshotSurface(page);
    shell.dataset.surfaceTheme = theme === "light" ? "dark" : "light";
    assert.equal(copy.layer.dataset.surfaceTheme, theme);
    assert.equal(copy.layer.getAttribute("aria-hidden"), "true");
    assert.ok(copy.layer.inert);
    copy.layer.remove();
  }
});

test("entering immersive playback freezes the complete light shell without duplicating audio or moving chrome", t => {
  const { document, host, motion, animations, mount } = setup(t);
  const shell = document.querySelector('.shell');
  shell.dataset.surfaceTheme = 'light'; shell.style.backgroundColor = '#fff'; shell.style.color = '#242424';
  const header = document.createElement('header'); header.className = 'app-header'; header.textContent = '首页 收藏 播客';
  const player = document.createElement('footer'); player.className = 'player'; player.innerHTML = '<button>暂停</button>';
  shell.append(player);
  for (const kind of ['quickplay', 'collection', 'podcasts', 'settings']) {
    const page = mount(kind === 'quickplay' ? 'quickplay' : kind === 'collection' ? 'content-band collection-connected'
      : kind === 'podcasts' ? 'content-band podcast-page' : 'content-band settings-page');
    host.prepend(header);
    if (kind === 'quickplay') page.innerHTML = '<div class="quickplay-ghost">quickplay</div><div class="quickplay-viewport"><div class="quick-group">固定</div></div>';
    if (kind === 'collection') page.innerHTML = '<div class="collection-content"><aside class="playlist-list">播放列表索引</aside><section class="playlist-content">歌曲</section></div>';
    motion.prepare(kind, 'nowPlaying', resolvePageTransition(kind, 'nowPlaying'), true);
    const departure = document.querySelector('.motion-departure'), copy = departure.firstElementChild;
    assert.equal(departure.parentElement, document.body, 'new immersive CSS cannot restyle the old shell');
    assert.ok(copy.matches('.shell:not(.shell-now-playing)'));
    assert.equal(copy.dataset.surfaceTheme, 'light'); assert.equal(copy.querySelector('.app-header').textContent, header.textContent);
    assert.equal(copy.querySelector('.player button').textContent, '暂停');
    if (kind === 'collection') assert.notEqual(copy.querySelector('.playlist-list').style.visibility, 'hidden', 'the complete old screen retains the playlist index');
    assert.equal(copy.querySelectorAll('audio,video,.motion-departure').length, 0);
    assert.equal(document.querySelectorAll('audio').length, 1);
    const exit = animations.findLast(a => a.node === copy);
    assert.equal(exit.options.duration, NAVIGATION_MOTION.exit);
    assert.equal(exit.frames[0].transform, exit.frames[1].transform, 'the whole old frame fades at its original coordinates');
    assert.equal(exit.frames[1].opacity, 0);
    assert.equal(copy.style.backgroundColor, 'rgb(255, 255, 255)', 'the white background belongs to the fading image');
    assert.equal(departure.style.backgroundColor, '');
    mount('now-playing-stage'); shell.classList.add('shell-now-playing'); shell.dataset.surfaceTheme = 'dark';
    assert.equal(motion.enter(), true);assert.equal(copy.dataset.surfaceTheme, 'light');
    motion.stop(); assert.equal(document.querySelector('.motion-departure'), null);
    shell.classList.remove('shell-now-playing'); shell.dataset.surfaceTheme = 'light';
  }
});

test("a keyed home hands over the entire original shell without cloning or moving the audio", t => {
  const { document, host, motion } = setup(t);
  const shell = host.closest(".shell");
  const audio = shell.querySelector("audio");
  shell.before(audio);
  shell.dataset.pageMotion = "managed";
  shell.dataset.surfaceRoot = "browse";
  const titlebar = document.createElement("header"), transport = document.createElement("footer");
  shell.prepend(titlebar);
  shell.append(transport);
  const viewport = shell.querySelector(".quickplay-viewport");
  viewport.scrollLeft = 92;
  const clone = t.mock.method(document.defaultView.Node.prototype, "cloneNode");
  motion.prepare("quickplay", "nowPlaying", resolvePageTransition("quickplay", "nowPlaying"), true);
  assert.equal(clone.mock.callCount(), 0);
  assert.ok(shell.isConnected && !shell.closest(".motion-departure"));
  assert.ok(shell.querySelector("#pin"));
  const next = document.createElement("div");
  next.className = "shell shell-now-playing";
  next.innerHTML = '<main class="workspace"><section class="now-playing-stage"></section></main>';
  shell.replaceWith(next);
  motion.attach(next.firstChild);
  assert.ok(motion.enter());
  const layer = document.querySelector(".motion-departure");
  assert.ok(layer.inert && layer.firstChild === shell);
  assert.ok(layer.contains(titlebar) && layer.contains(transport) && layer.contains(viewport));
  assert.equal(viewport.scrollLeft, 92);
  assert.equal(layer.querySelector("[id],[data-collection-focus],audio"), null);
  assert.equal(document.querySelector("audio"), audio);
  assert.equal(motion.current(), next.firstChild.firstChild);
  motion.stop();
  assert.equal(clone.mock.callCount(), 0, "attaching or retiring the home must not clone it either");
  assert.ok(!shell.isConnected && audio.isConnected);
});

test("a cancelled keyed swap leaves the still-mounted home untouched", t => {
  const { document, host, motion } = setup(t);
  const shell = host.closest(".shell");
  shell.before(shell.querySelector("audio"));
  shell.dataset.pageMotion = "managed";
  shell.dataset.surfaceRoot = "browse";
  const pin = shell.querySelector("#pin");
  motion.prepare("quickplay", "nowPlaying", resolvePageTransition("quickplay", "nowPlaying"), true);
  // A second intent can win before React changes the root.
  motion.attach(host);
  motion.enter();
  assert.ok(shell.isConnected && !shell.inert);
  assert.equal(document.querySelector("#pin"), pin);
  assert.equal(pin.dataset.collectionFocus, "pin");
  assert.equal(document.querySelector(".motion-departure"), null);
  assert.equal(shell.getAnimations().length, 0);
});

test("a keyed stage transfers its original wall and cleans up when the window hides", t => {
  const { document, host, motion, mount } = setup(t);
  const shell = host.closest(".shell");
  shell.before(shell.querySelector("audio"));
  shell.dataset.pageMotion = "managed";
  shell.dataset.surfaceRoot = "stage";
  shell.classList.add("shell-now-playing");
  const stage = mount("now-playing-stage");
  stage.innerHTML = '<div class="now-mosaic-surface"><canvas class="now-mosaic-canvas"></canvas></div>';
  const wall = stage.querySelector("canvas");
  const clone = t.mock.method(document.defaultView.Node.prototype, "cloneNode");
  motion.prepare("nowPlaying", "quickplay", resolvePageTransition("nowPlaying", "quickplay"), true);
  const incoming = document.createElement("div");
  incoming.className = "shell";
  incoming.innerHTML = '<main><section class="quickplay"></section></main>';
  shell.replaceWith(incoming);
  motion.attach(incoming.firstChild);
  assert.equal(motion.enter(), false, "the viewport chunk is still missing");
  incoming.querySelector(".quickplay").innerHTML = '<div class="quickplay-viewport"></div>';
  assert.ok(motion.enter());
  assert.equal(incoming.dataset.surfaceHandoff, "return");
  assert.equal(document.querySelector(".motion-departure > .shell"), shell);
  assert.equal(document.querySelector(".motion-departure canvas"), wall);
  assert.equal(shell.style.background, "none");
  assert.equal(stage.style.background, "none");
  motion.stop();
  assert.equal(clone.mock.callCount(), 0, "a delayed home must not trigger a temporary copy of the stage");
  assert.ok(!shell.isConnected && incoming.isConnected);
  assert.equal(incoming.dataset.surfaceHandoff, undefined);
});

test("only a fully covered outgoing stage retires its two redundant backings", t => {
  const { document, host, motion, mount } = setup(t);
  const shell = host.closest(".shell");
  shell.dataset.pageMotion = "managed";
  shell.classList.add("shell-now-playing");
  shell.style.backgroundColor = "rgb(10, 11, 12)";
  for (const [opacity, width, transform, covered] of [
    ["1", 2360, "none", true], [".5", 2360, "none", false],
    ["1", 0, "none", false], ["1", 2360, "translateX(8px)", false],
  ]) {
    const page = mount("now-playing-stage");
    page.style.opacity = opacity;
    page.style.transform = transform;
    page.innerHTML = '<div class="now-mosaic-surface"><canvas class="now-mosaic-canvas" height="1520"></canvas></div>';
    page.querySelector("canvas").width = width;
    motion.prepare("nowPlaying", "quickplay", resolvePageTransition("nowPlaying", "quickplay"), true);
    assert.equal(page.style.background, "", "do not alter the live page before adoption");
    mount("quickplay");
    motion.enter();
    const exit = document.querySelector(".motion-departure > .shell");
    assert.equal(exit.style.background === "none", covered);
    assert.equal(page.style.background === "none", covered);
    assert.equal(shell.style.backgroundColor, "rgb(10, 11, 12)");
    motion.stop();
  }
});

test("a managed stage hands off its actual pixels only after React detaches it", async t => {
  const { document, host, motion, animations, mount } = setup(t);
  const window = document.defaultView;
  const shell = host.closest('.shell');
  shell.dataset.pageMotion = "managed";
  shell.classList.add("shell-now-playing");
  const page = mount("now-playing-stage");
  page.innerHTML = '<div class="now-mosaic-surface"><canvas width="2360" height="1520"></canvas></div>' +
    '<div class="now-panel-tracks"><button id="current-song" data-collection-focus="song" autofocus></button></div>';
  const canvas = page.querySelector("canvas"), scroll = page.querySelector(".now-panel-tracks");
  scroll.scrollTop = 75;
  const target = scroll.firstElementChild;
  target.style.opacity = ".42";
  target.animate([], {});
  let copies = 0;
  window.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() { copies++; } });
  motion.prepare("nowPlaying", "quickplay", resolvePageTransition("nowPlaying", "quickplay"), true);
  assert.equal(copies, 0);
  assert.equal(page.parentElement, host);
  assert.equal(target.id, "current-song");
  mount("quickplay").innerHTML = '<div class="quickplay-viewport"><div class="quick-group">固定</div></div>';
  target.style.opacity = "1";
  scroll.scrollTop = 0;
  assert.equal(motion.enter(), true);
  const exit = document.querySelector(".motion-departure");
  assert.equal(exit.querySelector("canvas"), canvas);
  assert.equal(exit.querySelector(".now-playing-stage"), page);
  assert.equal(exit.inert, true);
  assert.equal(exit.querySelector("[id],[autofocus],[data-collection-focus]"), null);
  assert.equal(scroll.scrollTop, 75);
  assert.equal(target.style.opacity, "0.42");
  const { retireAfterDeparture } = await import("../.tmp/visualizer-tests/motion/surfaceSnapshot.js");
  let disposed = 0;
  retireAfterDeparture(canvas, () => disposed++);
  assert.equal(disposed, 0);
  animations.findLast(a => a.node === exit.firstElementChild).finish();
  motion.stop();
  assert.equal(disposed, 1);
  assert.equal(canvas.isConnected, false);
});

test("only an immediate return to the departing stage offers its rendering resources", async t => {
  const { retireAfterDeparture } = await import("../.tmp/visualizer-tests/motion/surfaceSnapshot.js");
  for (const [target, enabled] of [["nowPlaying", true], ["nowPlaying", false], ["collection", true]]) {
    const { host, motion, mount } = setup(t);
    host.closest(".shell").dataset.pageMotion = "managed";
    const page = mount("now-playing-stage");
    motion.prepare("nowPlaying", "quickplay", resolvePageTransition("nowPlaying", "quickplay"), true);
    mount("quickplay");
    motion.enter();
    const released = [];
    retireAfterDeparture(page, reversing => released.push(reversing));
    motion.prepare("quickplay", target, resolvePageTransition("quickplay", target), enabled);
    motion.stop();
    assert.deepEqual(released, [target === "nowPlaying" && enabled]);
  }
});

test("immersive arrival keeps the detached panorama and glow, including interruption", t => {
  const { document, host, motion, mount } = setup(t);
  const shell = host.closest(".shell");
  shell.dataset.pageMotion = "managed";
  const page = host.querySelector(".quickplay"), glow = document.createElement("canvas");
  glow.className = "audio-glow-canvas";
  shell.prepend(glow);
  const plan = resolvePageTransition("quickplay", "nowPlaying");
  motion.prepare("quickplay", "nowPlaying", plan, true);
  assert.equal(page.parentElement, host);
  motion.stop();
  assert.equal(glow.parentElement, shell);
  assert.ok(page.querySelector("#pin"));
  motion.prepare("quickplay", "nowPlaying", plan, true);
  glow.remove();
  mount("now-playing-stage");
  motion.enter();
  const old = document.querySelector(".motion-departure");
  assert.equal(old.querySelector(".quickplay"), page);
  assert.equal(old.querySelector("canvas"), glow);
  assert.equal(document.querySelectorAll("audio").length, 1);
  motion.stop();
  assert.equal(glow.isConnected, false);
});

test("a clipped library snapshot hands off the actual shell glow without a canvas copy", t => {
  const { document, host, motion, mount } = setup(t);
  const shell = host.closest(".shell");
  shell.dataset.pageMotion = "managed";
  const page = mount("content-band collection-connected");
  const glow = document.createElement("canvas");
  glow.className = "audio-glow-canvas";
  glow.dataset.glowLit = "";
  shell.prepend(glow);
  let copies = 0;
  document.defaultView.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() { ++copies; } });
  motion.prepare("collection", "nowPlaying", resolvePageTransition("collection", "nowPlaying"), true);
  glow.remove();
  mount("now-playing-stage");
  motion.enter();
  const exit = document.querySelector(".motion-departure");
  assert.equal(exit.querySelector("canvas"), glow);
  assert.ok(exit.querySelector(".collection-connected") !== page);
  assert.equal(copies, 0);
  motion.stop();
  assert.ok(!glow.isConnected);
});

test("a cancelled same-commit switch leaves the active page owned by the host", t => {
  const { document, host, motion } = setup(t);
  host.closest(".shell").dataset.pageMotion = "managed";
  const page = host.querySelector(".quickplay");
  motion.prepare("quickplay", "nowPlaying", resolvePageTransition("quickplay", "nowPlaying"), true);
  motion.enter();
  assert.equal(page.parentElement, host);
  assert.ok(page.querySelector("#pin"));
  assert.equal(document.querySelector(".motion-departure"), null);
});

test("snapshot backgrounds fade on the copy while the clipping layer stays transparent", t => {
  const { document, mount } = setup(t);
  document.querySelector('.shell').dataset.surfaceTheme = 'light';
  for (const background of ['transparent', '#030303']) {
    const page = mount('now-playing-stage'); page.style.backgroundColor = background;
    const snapshot = snapshotSurface(page);
    assert.equal(snapshot.node.style.backgroundColor, background === 'transparent' ? 'var(--app-bg)' : 'rgb(3, 3, 3)');
    assert.equal(snapshot.layer.style.backgroundColor, ''); snapshot.layer.remove();
  }
});

test("returning home reveals a restored light surface in the same phase as the cover return", t => {
  const { document, motion, animations, mount } = setup(t);
  const shell = document.querySelector('.shell');shell.classList.add('shell-now-playing');shell.dataset.surfaceTheme = 'dark';shell.style.backgroundColor = '#0b070c';
  mount('now-playing-stage').innerHTML = '<div class="mini-cover" style="visibility:hidden">封面</div><nav>播放控制</nav>';
  motion.prepare('nowPlaying', 'quickplay', resolvePageTransition('nowPlaying', 'quickplay'), true);
  const layer = document.querySelector('.motion-departure'), copy = layer.firstElementChild;
  assert.equal(layer.parentElement, document.body);assert.ok(copy.matches('.shell-now-playing'));
  assert.equal(copy.dataset.surfaceTheme, 'dark');assert.equal(copy.querySelector('.mini-cover').style.visibility, 'hidden', 'the flying cover is not duplicated in the departing picture');
  assert.equal(shell.dataset.surfaceHandoff, 'return');assert.equal(copy.hasAttribute('data-surface-handoff'), false);
  const exit = animations.findLast(a => a.node === copy);
  assert.equal(exit.options.duration, NOW_PLAYING_MOTION.coverExit);
  assert.equal(exit.options.easing, `cubic-bezier(${MOTION_EASINGS.standard.join(',')})`);
  assert.equal(exit.frames[0].transform, exit.frames[1].transform, 'backgrounds crossfade in place without sliding the stage');
  assert.ok(exit.frames.every(frame => !("transform" in frame)), 'a stationary shell has no transform animation');
  shell.classList.remove('shell-now-playing');shell.dataset.surfaceTheme = 'light';
  const home = mount('quickplay');home.innerHTML = '<div class="quickplay-ghost" style="transform:translate3d(-44px,0,0)">quickplay</div><div class="quickplay-viewport"><div class="quick-group"><div class="quick-feature">继续播放</div></div></div>';
  assert.equal(motion.enter(), true);
  assert.equal(animations.filter(a => home.contains(a.node)).length, 0, 'a settled home never replays the browsing reveal or stagger');
  assert.equal(home.firstElementChild.style.transform, 'translate3d(-44px,0,0)');assert.equal(document.querySelectorAll('audio').length, 1);
  exit.finish();assert.equal(document.querySelector('.motion-departure'), null);assert.equal(shell.hasAttribute('data-surface-handoff'), false);
});

test("interruption and reduced motion release the return palette override", t => {
  const { document, motion, mount } = setup(t);const shell = document.querySelector('.shell');
  mount('now-playing-stage');motion.prepare('nowPlaying', 'quickplay', resolvePageTransition('nowPlaying', 'quickplay'), true);
  assert.equal(shell.dataset.surfaceHandoff, 'return');motion.stop();assert.equal(shell.hasAttribute('data-surface-handoff'), false);
  motion.prepare('nowPlaying', 'quickplay', resolvePageTransition('nowPlaying', 'quickplay'), false);
  assert.equal(shell.hasAttribute('data-surface-handoff'), false);assert.equal(document.querySelector('.motion-departure'), null);
});

test("a quick reversal from the immersive handoff keeps the visible browse alpha and only one finite copy", t => {
  const { document, motion, animations, mount } = setup(t);
  document.querySelector('.shell').dataset.surfaceTheme = 'light';
  motion.prepare('quickplay', 'collection', resolvePageTransition('quickplay', 'collection'), true);
  mount('content-band collection-connected').innerHTML = '<div class="collection-content">曲库</div>';
  motion.prepare('collection', 'nowPlaying', resolvePageTransition('collection', 'nowPlaying'), true);
  assert.equal(document.querySelectorAll('.motion-departure').length, 1, 'the complete shell excludes an older departure');
  motion.stop();
  const page = mount('quickplay');page.innerHTML = '<div class="quickplay-viewport"><div class="quick-group">固定</div></div>';
  motion.prepare('quickplay', 'nowPlaying', resolvePageTransition('quickplay', 'nowPlaying'), true);
  const old = document.querySelector('.motion-departure > .shell');old.style.opacity = '.65';
  old.querySelector('.quick-group').style.opacity = '.9';
  mount('now-playing-stage');motion.enter();
  motion.prepare('nowPlaying', 'quickplay', resolvePageTransition('nowPlaying', 'quickplay'), true);
  const returned = mount('quickplay');returned.innerHTML = '<div class="quickplay-viewport"><div class="quick-group">固定</div></div>';
  motion.enter();
  const group = returned.querySelector('.quick-group');
  const reveal = animations.findLast(a => a.node === group && a.options.duration === BROWSE_MOTION.reveal);
  assert.ok(Math.abs(Number(reveal.frames[0].opacity) - .585) < 1e-6);
  assert.equal(document.querySelectorAll('.motion-departure').length, 1);assert.equal(document.querySelectorAll('audio').length, 1);
  motion.stop();assert.equal(document.querySelector('.motion-departure'), null);
});

test("podcast and now-playing snapshots retain variable-height slots and restore their actual scrollers", t => {
  const { document, mount } = setup(t);
  for (const kind of ["podcasts", "now"]) {
    const root = mount(kind === "podcasts" ? "podcast-page" : "now-playing-stage");
    root.innerHTML = kind === "podcasts" ? '<main class="podcast-screen"><section></section></main>'
      : '<aside><div class="now-panel-tracks"><div class="now-panel-upcoming"></div></div></aside>';
    const area = root.querySelector(kind === "podcasts" ? '.podcast-screen' : '.now-panel-tracks');
    const list = area.firstElementChild;
    area.scrollTop = 2100;
    const bounds = (top, height) => ({ top, bottom: top + height, left: 48, right: 948, width: 900, height });
    area.getBoundingClientRect = () => bounds(106, 480);
    let offset = 0;
    for (let i = 0; i < 100; i++) {
      const row = document.createElement(kind === "podcasts" ? "article" : "button");
      row.className = kind === "podcasts" ? "podcast-episode" : "";
      row.dataset.item = String(i);
      row.innerHTML = '<img><strong>标题</strong><span>简介</span><svg><path></path></svg>';
      const top = offset, height = i % 2 ? 110 : 72;
      offset += height;
      row.getBoundingClientRect = () => bounds(106 + top - area.scrollTop, height);
      list.append(row);
    }
    const snapshot = snapshotSurface(root);
    const frozen = snapshot.node.querySelector(kind === "podcasts" ? '.podcast-screen' : '.now-panel-tracks');
    const copied = frozen.firstElementChild;
    assert.equal(frozen.scrollTop, 2100);
    assert.equal(copied.children.length, 100, "empty offscreen slots preserve the variable layout extent");
    assert.equal(copied.firstElementChild.style.height, "72px");
    assert.ok(copied.querySelectorAll('strong').length > 0 && copied.querySelectorAll('strong').length < 9);
    for (const row of list.children) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom > 106 && rect.top < 586) assert.equal(copied.querySelector(`[data-item="${row.dataset.item}"]`).textContent, row.textContent);
    }
    assert.equal(list.querySelectorAll('strong').length, 100, "the original rows and controls are never removed");
    snapshot.layer.remove();
  }
});

test("quickplay snapshots omit offscreen column contents without losing horizontal position", t => {
  const { document, mount } = setup(t);
  const root = mount('quickplay');
  root.innerHTML = '<div class="quickplay-viewport"><div class="quick-strip"></div></div>';
  const area = root.firstElementChild, strip = area.firstElementChild;
  area.scrollLeft = 1400;
  for (let i = 0; i < 6; i++) {
    const group = document.createElement('section'); group.className = 'quick-group';
    group.innerHTML = '<h2>分组</h2><button>播放</button><img>';
    group.getBoundingClientRect = () => ({ left: 48 + i * 700 - 1400, right: 748 + i * 700 - 1400, top: 106, bottom: 686, width: 700, height: 580 });
    strip.append(group);
  }
  const snapshot = snapshotSurface(root);
  assert.equal(snapshot.node.querySelector('.quickplay-viewport').scrollLeft, 1400);
  assert.equal(snapshot.node.querySelectorAll('h2').length, 2);
  assert.equal(snapshot.node.querySelector('.quick-group').style.width, '700px');
  assert.equal(strip.querySelectorAll('h2').length, 6);
  snapshot.layer.remove();
});

test("collection snapshots bound name and cover cloning while preserving scroll geometry", t => {
  const { document, mount } = setup(t);
  const root = mount("collection-content");
  root.innerHTML = '<div data-collection-scroll="names"><ul class="collection-browse-index"></ul></div><section class="collection-browse-records"><div data-collection-scroll="albums"><div class="collection-album-index" style="display:grid;grid-template-columns:128px 128px;gap:22px"></div></div></section>';
  const names = root.querySelector("ul"), grid = root.querySelector(".collection-album-index");
  names.parentElement.scrollTop = 3600;
  grid.parentElement.scrollTop = 4000;
  let nameReads = 0, coverReads = 0;
  for (let i = 0; i < 2000; i++) {
    const name = document.createElement("li"); name.textContent = "Artist " + i;
    name.getBoundingClientRect = () => { nameReads++; return { top: 106 + i * 36 - 3600, bottom: 142 + i * 36 - 3600, height: 36 }; };
    names.append(name);
    const album = document.createElement("div"); album.dataset.collectionAnchor = "album:" + i; album.innerHTML = '<button data-collection-focus="cover"><img><strong>专辑</strong></button>';
    album.getBoundingClientRect = () => { coverReads++; const top = 106 + Math.floor(i / 2) * 200 - 4000; return { top, bottom: top + 178, height: 178 }; };
    grid.append(album);
  }
  const snapshot = snapshotSurface(root);
  t.after(() => snapshot.layer.remove());
  const copiedNames = snapshot.node.querySelector("ul"), copiedGrid = snapshot.node.querySelector(".collection-album-index");
  assert.equal(nameReads, 2);
  assert.equal(coverReads, 2);
  assert.ok(copiedNames.children.length < 24);
  assert.ok(copiedGrid.children.length < 16);
  assert.equal(copiedNames.style.paddingTop, "3528px");
  assert.equal(copiedGrid.firstElementChild.dataset.collectionAnchor, "album:36");
  assert.equal(copiedGrid.style.paddingTop, "3600px");
  assert.equal(copiedNames.parentElement.scrollTop, 3600);
  assert.equal(copiedGrid.parentElement.scrollTop, 4000);
  assert.equal(snapshot.node.querySelector("[data-collection-focus]"), null);
  assert.equal(names.children.length, 2000);
  assert.equal(grid.children.length, 2000);
});

test("outgoing pixels and the interactive target coexist; cleanup retains one audio", t => {
  const { document, motion, animations, mount } = setup(t);
  document.querySelector('.quickplay-viewport').scrollLeft = 340;
  motion.prepare("quickplay", "collection", resolvePageTransition("quickplay", "collection"), true);
  const departure = document.querySelector('.motion-departure');
  assert.equal(departure.inert, true);
  assert.equal(departure.getAttribute('aria-hidden'), 'true');
  assert.ok(departure.classList.contains('quickplay'), 'content snapshots retain panorama sizing and scoped styles');
  assert.equal(departure.querySelector('[data-collection-focus]'), null);
  assert.equal(departure.querySelector('#pin'), null);
  assert.equal(departure.querySelector('.quickplay-viewport').scrollLeft, 340);
  const current = mount('content-band collection-connected');
  current.innerHTML = '<div class="collection-toolbar">分类和搜索</div><div class="collection-content"><ul class="collection-artist-index"><li>艺术家</li></ul></div>';
  assert.equal(motion.enter(), true);
  const arrivals = animations.filter(a => current.contains(a.node));
  assert.ok(arrivals.length > 0);
  assert.ok(arrivals.every(a => current.querySelector('.collection-content').contains(a.node)));
  assert.ok(arrivals.every(a => a.options.duration === (a.node.matches('li') ? BROWSE_MOTION.reveal : BROWSE_MOTION.duration)));
  assert.equal(document.querySelectorAll('audio').length, 1);
  animations[0].finish();
  assert.equal(document.querySelector('.motion-departure'), null);
  motion.stop();
  assert.ok(animations.every(a => a.cancelled));
});

test("a rapid return picks up the departing page frame instead of disabling or restarting motion", t => {
  const { document, motion, animations, mount } = setup(t);
  motion.prepare("quickplay", "collection", resolvePageTransition("quickplay", "collection"), true);
  const original = document.querySelector('.motion-departure > .quickplay-viewport');
  original.style.transform = 'matrix(1, 0, 0, 1, -18, 0)'; original.style.opacity = '0.6';
  const collection = mount('content-band'); motion.enter();
  collection.style.transform = 'matrix(1, 0, 0, 1, 35, 0)'; collection.style.opacity = '0.8';
  motion.prepare("collection", "quickplay", resolvePageTransition("collection", "quickplay"), true);
  assert.equal(document.querySelectorAll('.motion-departure').length, 1, "rapid input cannot accumulate ghosts");
  const ghost = document.querySelector('.motion-departure');
  assert.equal(ghost.style.left, '48px', "transformed bounds are not translated twice");
  assert.equal(ghost.firstElementChild.style.transform, collection.style.transform);
  const returning = mount('quickplay');
  returning.innerHTML = '<div class="quickplay-ghost">quickplay</div><div class="quickplay-viewport"><div class="quick-group"><button>封面</button></div></div>';
  motion.enter();
  const group = returning.querySelector('.quick-group');
  assert.equal(animations.findLast(a => a.node === group && a.options.duration === BROWSE_MOTION.duration).frames[0].transform, 'translate3d(-18px,0px,0)');
  assert.equal(animations.findLast(a => a.node === group && a.options.duration === BROWSE_MOTION.reveal).frames[0].opacity, '0.6');
  assert.ok(animations.filter(a => returning.contains(a.node)).every(a => group.contains(a.node)), 'the page and panorama depth planes never inherit arrival movement');
  motion.stop(); assert.equal(document.querySelector('.motion-departure'), null);
});

test("lazy content receives its arrival when mounted; reduced motion and disposal create no ghost", t => {
  const { document, host, motion, animations, mount } = setup(t);
  motion.prepare("quickplay", "settings", resolvePageTransition("quickplay", "settings"), true);
  host.replaceChildren(document.createElement('div'));
  assert.equal(motion.enter(), false);
  const settings = mount('content-band settings-page');
  assert.equal(motion.enter(), true);
  assert.ok(animations.some(a => a.node === settings && a.options.duration === NAVIGATION_MOTION.enter));
  motion.prepare("settings", "collection", resolvePageTransition("settings", "collection"), false);
  mount('content-band'); motion.enter();
  assert.equal(document.querySelector('.motion-departure'), null);
  assert.ok(animations.every(a => a.cancelled));
});

test("a long track list snapshots visible rows with two row measurements and keeps its scroll position", t => {
  const { document, host } = setup(t);
  const root = document.createElement('section');
  root.className = 'content-band';
  const area = document.createElement('div');
  area.className = 'collection-track-scroll'; area.dataset.collectionScroll = 'tracks:songs';
  area.scrollTop = 4400;
  let reads = 0;
  for (let index = 0; index < 2000; index++) {
    const row = document.createElement('div'); row.className = 'collection-track-row'; row.textContent = `歌曲 ${index}`;
    row.getBoundingClientRect = () => { reads++; const top = 106 + index * 44 - area.scrollTop; return { top, bottom: top + 44, height: 44, width: 1084 }; };
    area.append(row);
  }
  root.append(area); host.replaceChildren(root);
  const snapshot = snapshotSurface(root);
  const saved = snapshot.node.querySelector('.collection-track-scroll');
  assert.equal(reads, 2, "no scan across every song rectangle");
  assert.ok(saved.querySelectorAll('.collection-track-row').length < 20, "the copied DOM is bounded by the viewport");
  assert.equal(saved.scrollTop, 4400);
  assert.equal(saved.querySelector('.collection-track-row').textContent, '歌曲 98');
  assert.equal(saved.firstElementChild.style.height, '4312px');
  assert.equal(area.children.length, 2000, "the live list is never changed");
  snapshot.layer.remove();
});

test("cold podcast loading keeps chrome visible and reserves one entrance for the real cards", t => {
  const { motion, animations, mount } = setup(t);
  motion.prepare('quickplay', 'podcasts', resolvePageTransition('quickplay', 'podcasts'), true);
  const page = mount('content-band podcast-page');
  page.innerHTML = '<header>播客分区</header><main class="podcast-screen"><section class="podcast-content-section"><div class="podcast-section-title">已关注</div><div class="podcast-loading-state">正在读取</div></section></main>';
  assert.equal(motion.enter(), false, 'a loading placeholder must not consume the real content entrance');
  assert.equal(page.querySelector('.podcast-screen').dataset.browseWaiting, 'true', 'the heading cannot flash at its final position while data is deferred');
  assert.equal(animations.filter(a => page.contains(a.node)).length, 0);
  const section = page.querySelector('.podcast-content-section');
  section.innerHTML = '<div class="podcast-section-title">已关注</div><article class="podcast-library-show" data-podcast-show="one">节目一</article>';
  assert.equal(motion.enter(), true);
  assert.equal(page.querySelector('.podcast-screen').dataset.browseWaiting, undefined);
  assert.equal(animations.filter(a => a.node === section).length, 1, 'the card region owns only movement');
  assert.equal(animations.find(a => a.node === section.lastElementChild).options.duration, BROWSE_MOTION.reveal);
  assert.equal(animations.find(a => a.node === section.firstElementChild).frames[0].opacity, 0, 'the heading reveals with the real cards');
  const count = animations.length;
  section.firstElementChild.textContent = '节目标题更新';
  assert.equal(motion.enter(), true);
  assert.equal(animations.length, count, 'later data changes cannot replay the entry');
  motion.stop();
});

test('abandoning deferred podcast data releases the hidden heading without replay', t => {
  const { motion, mount } = setup(t);
  motion.prepare('quickplay', 'podcasts', resolvePageTransition('quickplay', 'podcasts'), true);
  const page = mount('content-band podcast-page');
  page.innerHTML = '<main class="podcast-screen"><section class="podcast-content-section"><div class="podcast-section-title">已关注</div><div class="podcast-loading-state">正在读取</div></section></main>';
  motion.enter();
  const screen = page.querySelector('main');
  assert.equal(screen.dataset.browseWaiting, 'true');
  motion.stop();
  assert.equal(screen.dataset.browseWaiting, undefined);
});

test('collection playlist returns through podcasts with a stationary divider and one detail animation', t => {
  const { motion, animations, mount } = setup(t);
  const playlist = () => {
    const page = mount('content-band collection-connected');
    page.innerHTML = '<div class="collection-content"><div class="playlist-list">左栏</div><section class="playlist-content"><div class="playlist-detail"><header class="playlist-heading">喜欢的歌曲</header><section class="collection-track-list">歌曲</section></div></section></div>';
    return page;
  };
  playlist();
  motion.prepare('collection', 'podcasts', resolvePageTransition('collection', 'podcasts'), true);
  mount('content-band podcast-page').innerHTML = '<main class="podcast-screen"><section class="podcast-content-section">播客内容</section></main>';
  motion.enter();
  animations.find(a => !a.cancelled && a.node.closest('.motion-departure'))?.finish();
  motion.prepare('podcasts', 'collection', resolvePageTransition('podcasts', 'collection'), true);
  const returned = playlist();
  motion.enter();
  const detail = returned.querySelector('.playlist-detail');
  const current = animations.filter(a => !a.cancelled && returned.contains(a.node));
  assert.equal(current.length, 2);
  assert.ok(current.every(a => a.node === detail), 'neither the divider nor the sidebar nor individual rows move');
  assert.equal(current[0].frames[0].transform, `translate3d(${BROWSE_MOTION.drift}px,0,0)`);
  assert.equal(current[1].frames[0].opacity, 0);
  motion.stop();
});

test("internal browsing takes over the top-level departure without accumulating old pages", t => {
  const { document, motion, animations, mount } = setup(t);
  motion.prepare('quickplay', 'collection', resolvePageTransition('quickplay', 'collection'), true);
  const page = mount('content-band collection-connected');
  page.innerHTML = '<div class="collection-content"><section class="collection-track-list">歌曲</section></div>';
  motion.enter();
  const topDeparture = animations[0];
  assert.equal(document.querySelectorAll('.motion-departure').length, 1);
  prepareBrowseTransition(page, 'songs', 'albums', -1);
  assert.equal(topDeparture.cancelled, true, 'internal navigation releases the previous top-level pixels without settling live data');
  assert.equal(document.querySelectorAll('.motion-departure').length, 1);
  assert.ok(document.querySelector('.motion-departure .collection-track-list'));
  const stop = playBrowseTransition(page, -1);
  stop(); motion.stop();
  assert.equal(document.querySelector('.motion-departure'), null);
});

test("page arrival reveals a coherent text region and real input settles its current frame", t => {
  const { document, motion, animations, mount } = setup(t);
  motion.prepare('quickplay', 'collection', resolvePageTransition('quickplay', 'collection'), true);
  const page = mount('content-band collection-connected');
  page.innerHTML = '<div class="collection-toolbar">歌曲</div><div class="collection-content"><div class="collection-track-head">表头</div><div class="collection-track-scroll" data-collection-scroll="songs"></div></div>';
  const area = page.querySelector('.collection-track-scroll');
  for (let i = 0; i < 80; i++) {
    const row = document.createElement('div'); row.className = 'collection-track-row'; row.dataset.collectionAnchor = `${i}`;
    row.getBoundingClientRect = () => ({ top: 106 + i * 44, bottom: 150 + i * 44, height: 44 });
    area.append(row);
  }
  motion.enter();
  assert.equal(area.style.overflowAnchor, 'none');
  assert.equal(animations.filter(a => a.node.className === 'collection-track-row').length, 0, 'no row has an independent reveal');
  const arrivals = animations.filter(a => a.node === area);
  assert.equal(arrivals.length, 2, 'the text region owns separate alpha and movement');
  assert.ok(arrivals.every(a => a.options.delay === 0));
  area.dispatchEvent(new document.defaultView.Event('scroll'));
  assert.ok(arrivals.every(a => !a.cancelled), 'same-position restoration does not erase the build-in');
  arrivals.forEach(a => { a.node.style.transform = 'matrix(1, 0, 0, 1, 0, 7)'; a.node.style.opacity = '0.5'; });
  const input = new document.defaultView.Event('wheel', { bubbles: true, cancelable: true });
  area.dispatchEvent(input);
  assert.equal(input.defaultPrevented, false);
  assert.ok(arrivals.every(a => a.cancelled));
  const settling = animations.filter(a => !a.cancelled);
  assert.equal(settling.filter(a => a.node === area).length, 1, 'settling samples alpha and translation together once');
  assert.equal(settling.find(a => a.node === area).frames[0].opacity, '0.5');
  assert.equal(settling.filter(a => a.node.className === 'collection-track-row').length, 0);
  area.dispatchEvent(input);
  assert.equal(animations.filter(a => !a.cancelled).length, settling.length, 'continuing input never restarts the settle');
  motion.stop();
  assert.equal(area.style.overflowAnchor, '');
  assert.ok(animations.every(a => a.cancelled));
});

test("snapshot range uses settled row spacing during staggered content motion", t => {
  const { document, host } = setup(t);
  const root = document.createElement('section'); root.className = 'content-band';
  const area = document.createElement('div'); area.className = 'collection-track-scroll'; area.dataset.collectionScroll = 'songs';
  for (let i = 0; i < 2000; i++) {
    const row = document.createElement('div'); row.className = 'collection-track-row'; row.dataset.collectionAnchor = `${i}`;
    const y = i === 0 ? 6 : i === 1 ? 12 : 18;
    row.style.transform = `matrix(1, 0, 0, 1, 0, ${y})`;
    row.getBoundingClientRect = () => ({ top: 106 + i * 44 + y, bottom: 150 + i * 44 + y, height: 44, width: 1084 });
    area.append(row);
  }
  root.append(area); host.replaceChildren(root);
  const snapshot = snapshotSurface(root);
  const frozen = snapshot.node.querySelector('.collection-track-scroll');
  assert.equal(frozen.querySelectorAll('.collection-track-row').length, 16, 'item transforms cannot change the visible range');
  assert.equal(frozen.lastElementChild.style.height, `${(2000 - 16) * 44}px`, 'the frozen list preserves its static scroll extent');
  assert.equal(frozen.firstElementChild.style.transform, 'matrix(1, 0, 0, 1, 0, 6)', 'the actual visible item frame is still retained');
  snapshot.layer.remove();
});

test("a quick page return resumes frozen covers and never hides already settled items", t => {
  const { document, motion, animations, mount } = setup(t);
  const rows = () => {
    const page = mount('content-band collection-connected');
    page.innerHTML = '<div class="collection-content"><div class="collection-album-index" data-collection-scroll="albums"></div></div>';
    const area = page.querySelector('.collection-album-index');
    for (let i = 0; i < 80; i++) {
      const row = document.createElement('div'); row.dataset.collectionAnchor = `${i}`;
      row.getBoundingClientRect = () => ({ top: 106 + i * 44, bottom: 150 + i * 44, height: 44 });
      area.append(row);
    }
    return area;
  };
  motion.prepare('quickplay', 'collection', resolvePageTransition('quickplay', 'collection'), true);
  const area = rows(); motion.enter();
  area.firstElementChild.style.transform = 'matrix(1, 0, 0, 1, 0, 7)';
  area.firstElementChild.style.opacity = '0.5';
  area.children[1].style.opacity = '1';
  motion.prepare('collection', 'quickplay', resolvePageTransition('collection', 'quickplay'), true);
  mount('quickplay'); motion.enter();
  motion.prepare('quickplay', 'collection', resolvePageTransition('quickplay', 'collection'), true);
  const returning = rows(); motion.enter();
  const returned = animations.filter(a => a.node.parentElement === returning && !a.cancelled);
  assert.equal(returned[0].frames[0].opacity, '0.5');
  assert.equal(returned[1].frames[0].opacity, '1', 'fully visible rows stay visible on reversal');
  assert.ok(returned.every(a => a.frames.every(frame => frame.transform === undefined)));
  assert.ok(returned.every(a => a.options.delay === 0));
  returned.forEach(a => a.finish());
  animations.filter(a => !a.cancelled).forEach(a => a.finish());
  assert.equal(returning.style.overflowAnchor, '', 'natural completion restores anchoring');
  motion.stop();
});

test("entering the collection on a playlist scopes page movement to its right pane", t => {
  const { document, motion, animations, mount } = setup(t);
  motion.prepare('quickplay', 'collection', resolvePageTransition('quickplay', 'collection'), true);
  const page = mount('content-band collection-connected');
  page.innerHTML = '<div class="collection-toolbar">分类</div><div class="collection-content"><div class="playlist-browser"><section class="playlist-list"><div class="playlist-create">新建</div><button data-collection-anchor="favorites">喜欢的歌曲</button></section><section class="playlist-content"><header class="playlist-heading">喜欢的歌曲</header><section class="collection-track-list"><div class="collection-track-head">表头</div><div class="collection-track-scroll" data-collection-scroll="songs"></div></section></section></div></div>';
  const right = page.querySelector('.playlist-content'), area = page.querySelector('.collection-track-scroll');
  for (let i = 0; i < 10; i++) {
    const row = document.createElement('div'); row.className = 'collection-track-row'; row.dataset.collectionAnchor = `${i}`;
    row.getBoundingClientRect = () => ({ top: 106 + i * 44, bottom: 150 + i * 44, height: 44 }); area.append(row);
  }
  motion.enter();
  const incoming = animations.filter(a => page.contains(a.node));
  assert.equal(incoming.length, 2);
  assert.ok(incoming.every(a => right.contains(a.node)), 'root, toolbar, sidebar and shared parents all remain still');
  assert.equal(incoming.filter(a => a.node === right).length, 2, 'one shared region owns both movement and alpha');
  assert.equal(incoming.filter(a => a.frames[0].transform !== undefined).length, 1);
  assert.equal(incoming.filter(a => a.frames[0].opacity !== undefined).length, 1);
  assert.match(document.querySelector('.motion-departure').style.clipPath, /^inset\(/, 'old full-width pixels are clipped to the right pane');
  motion.stop();
});

test("settling an unfinished collection entrance never moves the navigation", t => {
  const { document, motion, animations, mount } = setup(t);
  motion.prepare('quickplay', 'collection', resolvePageTransition('quickplay', 'collection'), true);
  const page = mount('content-band collection-connected');
  page.innerHTML = '<div class="collection-toolbar">分类</div><div class="collection-content"><ul class="collection-artist-index"><li>艺术家</li></ul></div>';
  const content = page.querySelector('.collection-content');
  motion.enter();
  const list = content.querySelector('ul');
  list.style.transform = 'matrix(1, 0, 0, 1, 12, 0)'; list.style.opacity = '0.5';
  motion.settle();
  const settling = animations.filter(a => !a.cancelled && page.contains(a.node));
  assert.ok(settling.every(a => content.contains(a.node)));
  const transport = settling.find(a => a.node === list);
  assert.equal(transport.frames[0].transform, list.style.transform, 'the content settles from its visible frame');
  assert.equal(transport.frames[0].opacity, '0.5');
  assert.equal(animations.filter(a => a.node === page || a.node === page.querySelector('.collection-toolbar')).length, 0);
  motion.stop();
  assert.ok(animations.every(a => a.cancelled));
  assert.equal(document.querySelector('.motion-departure'), null);
});

test("a playlist page return combines departing parent and right-pane frames", t => {
  const { document, motion, animations, mount } = setup(t);
  const playlist = () => {
    const root = mount('content-band collection-connected');
    root.innerHTML = '<div class="collection-content"><div class="playlist-list">索引</div><div class="playlist-content">歌曲</div></div>';
    return root;
  };
  playlist();
  motion.prepare('collection', 'quickplay', resolvePageTransition('collection', 'quickplay'), true);
  const old = document.querySelector('.motion-departure > .collection-content');
  old.style.transform = 'matrix(1, 0, 0, 1, -18, 0)'; old.style.opacity = '0.6';
  old.querySelector('.playlist-content').style.transform = 'matrix(1, 0, 0, 1, 24, 2)';
  old.querySelector('.playlist-content').style.opacity = '0.8';
  mount('quickplay'); motion.enter();
  motion.prepare('quickplay', 'collection', resolvePageTransition('quickplay', 'collection'), true);
  const returned = playlist(); motion.enter();
  const pane = returned.querySelector('.playlist-content');
  const arrivals = animations.filter(a => a.node === pane && !a.cancelled);
  assert.equal(arrivals[0].frames[0].transform, 'translate3d(6px,2px,0)', 'the parent departure offset is retained without moving the sidebar');
  assert.equal(arrivals[1].frames[0].opacity, '0.48', 'the visible inherited opacity is retained');
  assert.ok(animations.filter(a => returned.contains(a.node) && !a.cancelled).every(a => pane.contains(a.node)));
  motion.stop();
});
