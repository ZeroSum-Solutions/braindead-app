// Zero Sum booking widget (P-14/P-16): turns [data-zs-booking="KEY"] into a themed same-origin iframe.
(() => {
  "use strict";
  const script = document.currentScript;
  if (!script || !script.src) return;
  const origin = new URL(script.src).origin, KEY = /^zsb1_[A-Za-z0-9_-]{64}$/;
  const installed = (window.__zsBookingEmbed = window.__zsBookingEmbed || {});
  if (installed[origin]) return;
  installed[origin] = true;
  const frames = new Map(), mountedKey = new WeakMap();
  const THEME = ["bg", "surface", "text", "muted", "accent", "accent-text", "border", "link", "error", "radius", "font"];
  function mount(el) {
    for (const [f, host] of frames) if (host === el && f.isConnected && el.contains(f)) return;
    const key = mountedKey.get(el) || el.getAttribute("data-zs-booking") || "";
    if (!KEY.test(key)) return;
    mountedKey.set(el, key);
    el.setAttribute("data-zs-booking-mounted", "1");
    const q = new URLSearchParams({ embed: "1", channel: "widget" });
    const style = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
    if (style) for (const n of THEME) { const v = style.getPropertyValue(`--zs-booking-${n}`).trim(); if (v && v.length <= 200) q.set(n, v); }
    if (el.getAttribute("data-zs-header") === "hidden") q.set("header", "0");
    const asked = parseInt(el.getAttribute("data-zs-min-height") || "", 10);
    const frame = document.createElement("iframe");
    frame.src = `${origin}/book/${key}?${q}`;
    frame.title = el.getAttribute("data-zs-title") || "Book an appointment";
    Object.assign(frame.style, { width: "100%", minHeight: `${Number.isFinite(asked) ? Math.min(Math.max(asked, 160), 480) : 480}px`, border: "0", display: "block" });
    el.replaceChildren(frame);
    frames.set(frame, el);
  }
  window.addEventListener("message", ({ origin: o, source, data: d }) => {
    if (o !== origin || !d || d.type !== "zs-booking:height" || typeof d.height !== "number" || !Number.isFinite(d.height)) return;
    for (const f of frames.keys()) if (f.contentWindow === source) f.style.height = `${Math.min(Math.max(Math.round(d.height), 160), 4000)}px`;
  });
  const scan = () => {
    for (const f of [...frames.keys()]) if (!f.isConnected) frames.delete(f);
    document.querySelectorAll("[data-zs-booking]").forEach(mount);
  };
  const watch = () => {
    scan();
    if (typeof MutationObserver === "function")
      new MutationObserver(scan).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-zs-booking"] });
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", watch); else watch();
})();
