// Only evaluated by the isolated QA host. Never request a frame to count it.
async ({ nonce }) => {
  const api = window.__TAURI_INTERNALS__;
  const emit = result => api.invoke("plugin:event|emit", { event: "zone-qa", payload: { nonce, result } });
  try {
    if (!window.__zoneProfile) {
      const totals = { raf: 0, frames: 0, gaps: 0, gl: 0, disposable: 0, lost: 0, draws: 0, uploads: 0, pixels: 0 };
      const raf = window.requestAnimationFrame.bind(window);
      let last = -Infinity;
      window.requestAnimationFrame = callback => raf(time => {
        totals.raf++;
        if (last !== time) {
          totals.frames++;
          if (last > 0 && time - last > 25 && time - last < 250) totals.gaps++;
          last = time;
        }
        callback(time);
      });
      const contexts = new WeakSet();
      const get = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function(...args) {
        const result = get.apply(this, args);
        if (result && args[0]?.includes("webgl") && !contexts.has(result)) {
          contexts.add(result);
          totals.gl++;
          if (result.getSupportedExtensions()?.includes("WEBGL_lose_context")) totals.disposable++;
          this.addEventListener("webglcontextlost", () => { totals.lost++; });
          this.addEventListener("webglcontextrestored", () => { totals.gl++; });
        }
        return result;
      };
      for (const type of [window.WebGLRenderingContext,window.WebGL2RenderingContext]) {
        if (!type) continue;
        const proto = type.prototype;
        for (const method of ["drawArrays","drawElements","texImage2D","texSubImage2D"]) {
          const original = proto[method];
          if (!Object.hasOwn(proto,method)) continue;
          proto[method] = function(...args) {
            if (method.startsWith("draw")) totals.draws++;
            else {
              const source = args[args.length-1];
              totals.uploads++;
              totals.pixels += args.length >= 9
                ? args[method==="texImage2D" ? 3 : 4] * args[method==="texImage2D" ? 4 : 5]
                : (source?.width || 0) * (source?.height || 0);
            }
            return original.apply(this,args);
          };
        }
      }
      window.__zoneProfile = totals;
    }
    const canvases = [...document.querySelectorAll("canvas")].map(c=>[c.className,c.width,c.height]);
    const page = document.querySelector(".workspace")?.dataset.page;
    await emit({at:Date.now(),page,hidden:document.hidden,visible:document.documentElement.dataset.zoneWindowVisible,
      width:innerWidth,height:innerHeight,dpi:devicePixelRatio,reduced:matchMedia("(prefers-reduced-motion: reduce)").matches,
      nodes:document.getElementsByTagName("*").length,images:document.images.length,
      loaded:[...document.images].filter(i=>i.complete && i.naturalWidth).length,
      animations:document.getAnimations().filter(a=>a.playState==="running").length,
      canvases,totals:window.__zoneProfile,heap:performance.memory?.usedJSHeapSize,
      pageFlags:document.querySelector(".now-playing-stage")?.className});
  } catch (error) {
    await emit({error:String(error)});
  }
}
