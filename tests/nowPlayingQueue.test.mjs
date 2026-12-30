import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { build } from "esbuild";
import { occurrenceRows, fixtureEntryId } from "./helpers/queueOccurrenceFixture.mjs";

await build({ entryPoints: ["src/components/NowPlayingQueue.tsx"], outfile: ".tmp/now-playing-queue.mjs",
  bundle: true, packages: "external", format: "esm", platform: "browser", logLevel: "silent" });
const { NowPlayingQueue } = await import("../.tmp/now-playing-queue.mjs");
const h = React.createElement;
const tracks = Array.from({ length: 10000 }, (_, index) => ({ id: `track-${index}`, title: `歌曲 ${index}`, artist: "艺术家" }));

function environment(t) {
  const dom = new JSDOM('<body><button id="before">前一个</button><div id="root"></div><button id="after">后一个</button></body>',
    { url: "http://localhost/", pretendToBeVisual: true });
  for (const key of ["window", "document", "HTMLElement", "Element", "Node", "KeyboardEvent"]) globalThis[key] = dom.window[key];
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const observers = new Set();
  globalThis.ResizeObserver = class { constructor(callback) { this.callback = callback; }
    observe() { observers.add(this); } disconnect() { observers.delete(this); } };
  Object.defineProperty(window.HTMLElement.prototype, "clientHeight", { configurable: true, get() { return this.classList.contains("now-panel-tracks") ? 280 : 0; } });
  window.HTMLElement.prototype.getBoundingClientRect = function () { return { width: 250, height: this.matches(".now-panel-upcoming button") ? 54 : 280, top: 0, left: 0, right: 250, bottom: 280 }; };
  window.HTMLElement.prototype.scrollIntoView = function () {};
  const root = createRoot(document.getElementById("root")), plays = [];
  t.after(async () => { await act(async () => root.unmount());dom.window.close(); });
  const buttonAt = index => document.querySelector(`[aria-posinset="${index + 1}"] button`);
  const scroll = async top => act(async () => {
    const area = document.querySelector(".now-panel-tracks");area.scrollTop = top;area.dispatchEvent(new window.Event("scroll"));
  });
  // JSDOM has no native Tab or focus-induced scrolling. Follow the actual
  // mounted DOM order and emulate only the browser default when not cancelled.
  async function browserTab(shiftKey = false) {
    const event = new window.KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true, shiftKey });
    await act(async () => document.activeElement.dispatchEvent(event));
    if (!event.defaultPrevented) {
      const all = [...document.querySelectorAll("button")];
      const next = all[all.indexOf(document.activeElement) + (shiftKey ? -1 : 1)];
      if (next) {
        await act(async () => next.focus());
        const row = next.parentElement.closest('[aria-posinset]');
        if (row) {
          const index = Number(row.getAttribute("aria-posinset")) - 1;
          const area = document.querySelector(".now-panel-tracks");
          const top = index * 56, bottom = top + 54;
          if (top < area.scrollTop) await scroll(top);
          else if (bottom > area.scrollTop + 280) await scroll(bottom - 280);
        }
      }
    }
    return event;
  }
  return { root, plays, get observed() { return observers.size; },
    async render(items = tracks, activeEntryId = items.length ? fixtureEntryId(items[0].id) : null) {
      const entries = occurrenceRows(items.map(item => item.id)), byId = new Map(items.map(item => [item.id, item]));
      await act(async () => root.render(h(React.StrictMode, null, h(NowPlayingQueue, {
        entries, tracks: byId, activeEntryId, open: true, onPlay: entry => plays.push(entry),
      }))));
    },
    scroll,
    async focus(index) { await act(async () => buttonAt(index).focus()); },
    tab: browserTab,
    async resize() { await act(async () => { for (const observer of observers) observer.callback([]); }); },
  };
}

const buttons = () => [...document.querySelectorAll(".now-panel-upcoming button")];
const indexOf = button => Number(button.parentElement.getAttribute("aria-posinset")) - 1;
const buttonAt = index => document.querySelector(`[aria-posinset="${index + 1}"] button`);

test("large now-playing queues keep DOM bounded, full scroll geometry and exact source clicks", async t => {
  const env = environment(t);await env.render();
  assert.ok(buttons().length < 20);
  assert.equal(indexOf(buttons()[0]), 0);
  const totalHeight = () => Number.parseFloat(document.querySelector(".now-panel-upcoming").style.height);
  assert.equal(totalHeight(), tracks.length * 56 - 2);
  assert.equal(buttons()[0].parentElement.style.top, "0px");
  await env.scroll(560000 - 280);
  const last = buttons().at(-1);
  assert.equal(indexOf(last), 9999);
  assert.equal(last.parentElement.getAttribute("aria-posinset"), "10000");
  assert.equal(last.parentElement.getAttribute("aria-setsize"), "10000");
  assert.equal(last.parentElement.style.top, "559944px");
  assert.ok(buttons().length < 20);assert.equal(totalHeight(), tracks.length * 56 - 2);
  await act(async () => last.click());
  assert.deepEqual(env.plays[0], {entryId: fixtureEntryId(tracks[9999].id), trackId: tracks[9999].id});
  assert.equal(tracks[0].id, "track-0");assert.equal(tracks.at(-1).id, "track-9999");
});

test("native Tab order crosses virtual boundaries and mouse scrolling retains the focused queue owner", async t => {
  const env = environment(t);await env.render();await env.focus(0);
  for (let index = 1; index <= 30; index++) {
    assert.equal((await env.tab()).defaultPrevented, false);
    assert.equal(indexOf(document.activeElement), index);
  }
  await env.scroll(560000 - 280);
  assert.equal(indexOf(document.activeElement), 30);
  assert.ok(buttons().length < 22);
  assert.equal((await env.tab()).defaultPrevented, false);
  assert.equal(indexOf(document.activeElement), 31);
  assert.equal((await env.tab(true)).defaultPrevented, false);
  assert.equal(indexOf(document.activeElement), 30);
  await env.scroll(0);await env.focus(0);
  assert.equal((await env.tab(true)).defaultPrevented, false, "first row must allow focus to leave backwards");
  assert.equal(document.activeElement.id, "before");
  await env.scroll(560000 - 280);await env.focus(9999);
  assert.equal((await env.tab()).defaultPrevented, false, "last row must allow focus to leave forwards");
  assert.equal(document.activeElement.id, "after");
  assert.equal(buttonAt(30), null);
});

test("small queues retain duplicate occurrences, a unique current marker and cleanup across queue replacements", async t => {
  const env = environment(t);const items = [tracks[0], tracks[0], tracks[2]];await env.render(items);
  assert.equal(document.querySelectorAll(".now-panel-current").length, 1);
  assert.equal(buttonAt(0).getAttribute("aria-current"), "true");
  assert.notEqual(buttonAt(0).parentElement.dataset.queueEntryId, buttonAt(1).parentElement.dataset.queueEntryId);
  await act(async () => buttonAt(1).click());
  assert.deepEqual(env.plays[0], {entryId: fixtureEntryId(tracks[0].id, 2), trackId: tracks[0].id});
  assert.equal(env.observed, 0);
  await env.render();assert.equal(env.observed, 1);await env.resize();
  await env.render([]);assert.equal(env.observed, 0);
  assert.match(document.querySelector(".now-panel-empty").textContent, /暂无播放/);
  assert.equal(buttons().length, 0);
});

test("a remote current-occurrence change reveals its row without stealing keyboard focus", async t => {
  const env = environment(t);await env.render();await env.focus(0);
  const owner = document.activeElement;
  await env.render(tracks, fixtureEntryId(tracks[9999].id));
  assert.equal(buttonAt(9999).getAttribute("aria-current"), "true");
  assert.equal(document.activeElement, owner);
  assert.ok(buttons().length < 22);
  assert.ok(document.querySelector(".now-panel-tracks").scrollTop > 550000);
});
