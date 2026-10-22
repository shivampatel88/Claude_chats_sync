// Frozen glass: the popup refracts the tab it was opened over.
//
// One capture per popup open (activeTab grant from the toolbar click). The
// snapshot is cropped to the region the popup covers and shrunk straight to a
// 36x52 canvas; the full-size image is released immediately. CSS blurs the
// canvas once on the compositor, so there is no ongoing CPU or memory cost.
//
// Loaded in <head> so the cached theme lands before first paint.
(() => {
  const root = document.documentElement;
  const CACHE_KEY = "cct-glass-theme";
  const SAMPLE_W = 36;
  const SAMPLE_H = 52;
  const POPUP_H = 600;

  const DARK_BASE = [14, 16, 23];
  const LIGHT_BASE = [246, 247, 250];

  function applyTheme(theme) {
    root.dataset.glass = theme.mode;
    root.style.setProperty("--frost-rgb", theme.frost);
    root.style.setProperty("--frost-alpha", String(theme.alpha));
    root.style.setProperty("--env-glow", theme.glow);
  }

  function fallbackTheme() {
    const light = window.matchMedia("(prefers-color-scheme: light)").matches;
    return light
      ? { mode: "light", frost: LIGHT_BASE.join(" "), alpha: 0.72, glow: "#8aa2ff" }
      : { mode: "dark", frost: DARK_BASE.join(" "), alpha: 0.62, glow: "#5b6bd6" };
  }

  try {
    const cached = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
    applyTheme(cached || fallbackTheme());
  } catch {
    applyTheme(fallbackTheme());
  }

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
  const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const toHex = (rgb) => "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("");

  // Reads the tiny canvas once and solves the frost so text contrast holds
  // against the brightest (dark glass) or darkest (light glass) region.
  function deriveTheme(pixels) {
    const lumas = [];
    let sum = 0;
    let tint = [0, 0, 0];
    let tintWeight = 0;
    let mean = [0, 0, 0];

    for (let i = 0; i < pixels.length; i += 4) {
      const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
      const y = luma(r, g, b);
      lumas.push(y);
      sum += y;
      mean[0] += r; mean[1] += g; mean[2] += b;
      // Weight by chroma squared so a page's accent colour wins over its grey chrome.
      const chroma = Math.max(r, g, b) - Math.min(r, g, b);
      const w = chroma * chroma;
      tint[0] += r * w; tint[1] += g * w; tint[2] += b * w;
      tintWeight += w;
    }

    const count = lumas.length;
    mean = mean.map((v) => v / count);
    tint = tintWeight > count * 64 ? tint.map((v) => v / tintWeight) : mean;
    lumas.sort((a, b) => a - b);

    const light = sum / count > 160;
    if (light) {
      const darkest = lumas[Math.floor(count * 0.1)];
      const base = luma(...LIGHT_BASE);
      const alpha = clamp((222 - darkest) / Math.max(1, base - darkest), 0.5, 0.9);
      return {
        mode: "light",
        frost: mix(LIGHT_BASE, tint, 0.1).join(" "),
        alpha: +alpha.toFixed(3),
        glow: toHex(mix(tint, [255, 255, 255], 0.15)),
      };
    }

    const brightest = lumas[Math.floor(count * 0.9)];
    const base = luma(...DARK_BASE);
    const alpha = clamp((brightest - 42) / Math.max(1, brightest - base), 0.5, 0.9);
    return {
      mode: "dark",
      frost: mix(DARK_BASE, tint, 0.16).join(" "),
      alpha: +alpha.toFixed(3),
      glow: toHex(mix(tint, [255, 255, 255], 0.1)),
    };
  }

  function domReady() {
    return document.readyState === "loading"
      ? new Promise((resolve) => document.addEventListener("DOMContentLoaded", resolve, { once: true }))
      : Promise.resolve();
  }

  async function refract() {
    const dataUrl = await chrome.tabs.captureVisibleTab({ format: "jpeg", quality: 30 });
    const full = await createImageBitmap(await (await fetch(dataUrl)).blob());

    await domReady();
    const canvas = document.getElementById("glassCanvas");
    if (!canvas) {
      full.close();
      return;
    }

    // The popup hangs from the top-right of the window; crop that region of the page.
    const dpr = window.devicePixelRatio || 1;
    const popupW = document.body.offsetWidth || 416;
    const cropW = Math.min(full.width, Math.round(popupW * dpr));
    const cropH = Math.min(full.height, Math.round(POPUP_H * dpr));
    const small = await createImageBitmap(full, full.width - cropW, 0, cropW, cropH, {
      resizeWidth: SAMPLE_W,
      resizeHeight: SAMPLE_H,
      resizeQuality: "medium",
    });
    full.close();

    canvas.width = SAMPLE_W;
    canvas.height = SAMPLE_H;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(small, 0, 0);
    small.close();

    const theme = deriveTheme(ctx.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data);
    applyTheme(theme);
    root.dataset.glassSource = "tab";
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(theme));
    } catch {}
  }

  // chrome://, the Web Store and PDF viewers refuse capture; the ambient backdrop covers them.
  refract().catch(() => {
    root.dataset.glassSource = "ambient";
    applyTheme(fallbackTheme());
  });
})();
