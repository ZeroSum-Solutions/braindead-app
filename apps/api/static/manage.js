// Zero Sum booking link page (BS-10). Talks only to /public/v1/manage; renders text via textContent.
(() => {
  "use strict";
  const root = document.getElementById("booker");
  const match = /^\/manage\/(zsm1_[A-Za-z0-9_-]{70})\/?$/.exec(location.pathname);
  let token = match ? match[1] : null, slotsFetch = 0;
  const visitorZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const RANGE_DAYS = 14, OFFLINE = "We could not reach the booking service. Check your connection and try again.";
  const state = { view: null, step: "view", slots: [], day: null, slot: null, notice: "", dead: "", attempt: null, submitting: false, outcome: "" };
  const formats = new Map(), dtf = (o, loc) => new Intl.DateTimeFormat(loc, o);
  function formatsFor(zoneId) {
    if (formats.has(zoneId)) return formats.get(zoneId);
    const city = zoneId.includes("/") ? zoneId.split("/").pop().replace(/_/g, " ") : zoneId;
    let g = "";
    try { const p = dtf({ timeZone: zoneId, timeZoneName: "longGeneric" }).formatToParts(new Date()).find((i) => i.type === "timeZoneName"); g = p ? p.value : ""; } catch {}
    const name = !g ? city : (/^(Etc|US|Canada)\//i.test(zoneId) || !zoneId.includes("/")) ? g : /^(GMT|UTC)/.test(g) ? city : `${g} (${city})`;
    let set;
    try {
      set = {
        name, dayKey: dtf({ timeZone: zoneId, year: "numeric", month: "2-digit", day: "2-digit" }, "en-CA"),
        dayLabel: dtf({ timeZone: zoneId, weekday: "short", month: "short", day: "numeric" }),
        longDay: dtf({ timeZone: zoneId, weekday: "long", month: "long", day: "numeric" }),
        timeLabel: dtf({ timeZone: zoneId, hour: "numeric", minute: "2-digit" }),
        offsetLabel: dtf({ timeZone: zoneId, hour: "numeric", minute: "2-digit", timeZoneName: "short" }),
      };
    } catch { set = zoneId === visitorZone ? null : formatsFor(visitorZone); }
    formats.set(zoneId, set);
    return set;
  }
  const fmt = () => formatsFor((state.view && state.view.timeZone) || visitorZone);
  const zoneLine = () => `Times are in ${fmt().name}${state.view ? `, local time for ${state.view.businessName}` : ""}.`;
  const clock = (f, d) => {
    const lbl = f.timeLabel.format(d), h = 3600000;
    return f.timeLabel.format(new Date(d - h)) === lbl || f.timeLabel.format(new Date(+d + h)) === lbl ? f.offsetLabel.format(d) : lbl;
  };
  const visitorTime = (iso) => {
    const at = new Date(iso), ours = fmt(), theirs = formatsFor(visitorZone);
    if (ours === theirs) return null;
    const sameDay = ours.dayKey.format(at) === theirs.dayKey.format(at);
    return sameDay && ours.timeLabel.format(at) === theirs.timeLabel.format(at) ? null
      : `${sameDay ? "" : `${theirs.dayLabel.format(at)}, `}${clock(theirs, at)} your time`;
  };
  const reasonOf = (r) => r.body && r.body.error && r.body.error.details && r.body.error.details.reason;
  function el(tag, attrs, ...children) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v !== false && v != null)
      k.startsWith("on") ? n.addEventListener(k.slice(2), v) : n.setAttribute(k, v === true ? "" : String(v));
    for (const c of children.flat()) if (c !== false && c != null) n.append(typeof c === "string" ? document.createTextNode(c) : c);
    return n;
  }
  const locked = () => state.submitting || Boolean(state.attempt);
  const setStep = (step, patch) => { Object.assign(state, { notice: "", step }, patch); render(); };
  const btn = (cls, fn, ch) => el("button", { type: "button", class: cls, disabled: locked(), onclick: (e) => { if (!locked()) fn(e); } }, ch);
  const actBtn = (cls, onclick, ch, disabled = state.submitting) => el("button", { type: "button", class: cls, disabled, onclick }, ch);
  const head = (text, tag = "h2") => el(tag, { tabindex: "-1", "data-focus": true }, text);
  const noticeLine = () => state.notice ? el("p", { class: "booker-error", role: "alert" }, state.notice) : null;
  const when = (v, withZone = true) => {
    const s = new Date(v.startsAt), e = new Date(v.endsAt), f = fmt(), y = visitorTime(v.startsAt);
    return el("div", { class: "booker-summary" }, el("strong", {}, f.longDay.format(s)),
      el("div", {}, `${clock(f, s)} – ${clock(f, e)}${withZone ? "" : ` ${f.name}`}`),
      y && el("div", { class: "booker-hint" }, y), withZone && el("div", { class: "booker-hint" }, zoneLine()));
  };
  const header = (v) => [head("Your appointment", "h1"),
    el("p", { class: "booker-sub" }, v.serviceName ? `${v.businessName} · ${v.serviceName}` : v.businessName)];
  const slotsByDay = () => {
    const days = new Map();
    for (const s of state.slots) { const k = fmt().dayKey.format(new Date(s.startsAt)); (days.get(k) || days.set(k, []).get(k)).push(s); }
    return days;
  };
  async function call(method, path, headers, body) {
    try {
      const res = await fetch(path, {
        method, credentials: "omit", referrerPolicy: "no-referrer",
        headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(headers || {}) },
        ...(body === undefined ? {} : { body }),
      });
      return { status: res.status, body: await res.json().catch(() => null), retryAfter: res.headers.get("Retry-After") };
    } catch { return { status: 0, body: null, retryAfter: null }; }
  }
  function render() {
    const v = state.dead ? [head(state.dead === "expired" ? "This link has expired" : "This link is not available", "h1"),
      el("p", { class: "booker-status" }, state.dead === "expired"
        ? "The appointment has started, so it can no longer be changed here. Please contact the business directly."
        : "Please check the link in your email, or contact the business directly.")]
      : !state.view ? (!state.notice ? el("p", { class: "booker-status" }, "Loading…") : [
        el("p", { class: "booker-error", role: "alert" }, state.notice),
        actBtn("booker-primary", async () => { state.notice = ""; render(); await loadView(); render(); }, "Try again", false)])
      : state.attempt && state.attempt.uncertain ? [
        head(`We could not confirm your ${state.attempt.kind === "cancel" ? "cancellation" : "change"}`),
        el("p", { class: "booker-error", role: "alert" }, `${state.notice} It may already have gone through. Trying again will not do it twice.`),
        actBtn("booker-primary", send, state.submitting ? "Checking…" : "Try again")]
      : viewFor(state.step);
    root.replaceChildren(...(Array.isArray(v) ? v : [v]).filter(Boolean));
    const focus = root.querySelector("[data-focus]");
    if (focus) focus.focus({ preventScroll: true });
  }
  function viewFor(step) {
    const v = state.view, f = fmt();
    if (v.state === "cancelled") return [...header(v), el("div", { class: "booker-done" }, el("h2", {}, "This appointment is cancelled")), when(v)];
    if (v.state === "started") return [...header(v), el("p", { class: "booker-status" }, "This appointment has started and can no longer be changed here."), when(v)];
    if (v.state === "moved") {
      const n = v.movedTo, d = new Date(n.startsAt);
      return [...header(v), el("h2", {}, "This appointment was moved"),
        el("p", { class: "booker-status" }, `It is now on ${f.longDay.format(d)}, ${clock(f, d)} ${f.name}.`),
        el("a", { class: "booker-link", href: `/manage/${n.token}` }, "See the new appointment")];
    }
    if (step === "done") return [el("div", { class: "booker-done" }, head(state.outcome), when(v)),
      v.canChange && el("button", { type: "button", class: "booker-link", onclick: () => setStep("view", { outcome: "" }) }, "Change it again")];
    if (step === "cancel") return [head("Cancel this appointment?"), when(v), noticeLine(),
      actBtn("booker-primary", () => begin("cancel", {}), state.submitting ? "Cancelling…" : "Yes, cancel it"), btn("booker-link", () => setStep("view"), "No, keep it")];
    if (step === "date") {
      const days = slotsByDay();
      return [head("Pick a day"), noticeLine(), !days.size ? el("p", { class: "booker-status" }, `No times are free in the next ${RANGE_DAYS} days.`)
        : el("div", { class: "booker-grid" }, [...days].map(([k, s]) => btn("booker-choice", () => setStep("time", { day: k }),
          [f.dayLabel.format(new Date(s[0].startsAt)), el("small", {}, `${s.length} ${s.length === 1 ? "time" : "times"}`)]))),
      el("p", { class: "booker-hint" }, zoneLine()), btn("booker-link", () => setStep("view"), "Back")];
    }
    if (step === "time") {
      const slots = slotsByDay().get(state.day) || [];
      return [head(slots[0] ? f.longDay.format(new Date(slots[0].startsAt)) : "Pick a time"), noticeLine(),
        !slots.length ? el("p", { class: "booker-status" }, "No times are left on this day.")
          : el("div", { class: "booker-grid" }, slots.map((s) => {
            const t = clock(f, new Date(s.startsAt)), y = visitorTime(s.startsAt);
            return btn("booker-choice", () => setStep("confirm", { slot: s }),
              y ? [el("span", { "aria-hidden": "true" }, t), el("small", { "aria-hidden": "true" }, y), el("span", { class: "booker-sr" }, `${t} ${f.name}, ${y}`)] : [t]);
          })),
        slots.length > 0 && el("p", { class: "booker-hint" }, zoneLine()), btn("booker-link", () => setStep("date"), "Back to days")];
    }
    if (step === "confirm") {
      const s = state.slot;
      if (!s || !state.slots.some((o) => o.startsAt === s.startsAt))
        return [head("That time is no longer available"), el("p", { class: "booker-status" }, "Someone else booked it first. Please pick another time."),
          btn("booker-primary", () => setStep("date", { slot: null }), "See free times")];
      return [head("Move your appointment to"), when(s, false), noticeLine(),
        actBtn("booker-primary", () => begin("reschedule", { startsAt: s.startsAt }), state.submitting ? "Moving…" : "Move my appointment"), btn("booker-link", () => setStep("time"), "Choose another time")];
    }
    return [...header(v), when(v), noticeLine(), el("div", { class: "booker-grid" },
      btn("booker-choice", () => { state.notice = ""; state.step = "date"; loadSlots(); }, "Pick another time"),
      btn("booker-choice", () => setStep("cancel"), "Cancel appointment"))];
  }
  async function loadView() {
    const res = await call("GET", `/public/v1/manage/${token}`);
    if (res.status === 200 && res.body && typeof res.body.state === "string") { state.view = res.body; return true; }
    if (res.status === 409 && reasonOf(res) === "link_expired") state.dead = "expired";
    else if (res.status === 404) state.dead = "missing";
    else state.notice = res.status === 0 ? OFFLINE : res.status === 429 ? "Too many requests. Please try again shortly."
      : `The booking service did not answer properly. Please try again${state.view ? "" : " in a moment"}.`;
    return false;
  }
  async function loadSlots() {
    if (locked()) return;
    const from = new Date(), to = new Date(+from + RANGE_DAYS * 86400000), id = ++slotsFetch;
    render();
    const res = await call("GET", `/public/v1/manage/${token}/slots?${new URLSearchParams({ from: from.toISOString(), to: to.toISOString() })}`);
    if (id !== slotsFetch || locked()) return;
    if (res.status === 200 && res.body) state.slots = res.body.slots;
    else if (res.status === 409 && reasonOf(res) === "link_expired") state.dead = "expired";
    else if (res.status === 409) { await loadView(); state.step = "view"; }
    else state.notice = res.status === 429 ? "Too many requests. Please try again shortly." : res.status === 0 ? OFFLINE : "Free times could not be loaded. Please try again.";
    render();
  }
  const begin = (kind, body) => {
    if (!state.submitting && !state.attempt) state.attempt = { kind, key: crypto.randomUUID(), json: JSON.stringify(body), uncertain: false };
    return send();
  };
  async function send() {
    const attempt = state.attempt;
    if (state.submitting || !attempt) return;
    state.submitting = true; render();
    const res = await call("POST", `/public/v1/manage/${token}/${attempt.kind}`, { "Idempotency-Key": attempt.key }, attempt.json);
    state.submitting = false;
    const reason = reasonOf(res);
    if (res.status === 200 && res.body) {
      if (attempt.kind === "cancel") return setStep("done", { attempt: null, view: res.body, outcome: "Your appointment is cancelled" });
      token = res.body.token;
      if (typeof history !== "undefined" && history.replaceState) history.replaceState(null, "", `/manage/${token}`);
      return setStep("done", { attempt: null, view: res.body.view, outcome: "Your appointment is moved" });
    }
    if (res.status === 429) {
      if (!attempt.uncertain) state.attempt = null;
      const m = Math.max(1, Math.ceil(Number(res.retryAfter || 60) / 60));
      state.notice = `Too many attempts. Please try again in ${m} ${m === 1 ? "minute" : "minutes"}.`; return render();
    }
    if (res.status === 0 || res.status >= 500 || !res.body || typeof res.body !== "object") {
      attempt.uncertain = true; state.notice = res.status === 0 ? "We could not reach the booking service." : "The booking service did not answer properly.";
      return render();
    }
    state.attempt = null;
    if (res.status === 409 && reason === "link_expired") state.dead = "expired";
    else if (res.status === 409 && reason === "slot_unavailable") {
      state.notice = "That time was just taken. Please pick another time."; state.slot = null; state.step = "date"; return loadSlots();
    } else if (res.status === 409 && (reason === "too_late" || reason === "not_changeable" || reason === "same_time")) {
      await loadView(); state.step = "view";
      if (reason === "same_time") state.notice = "That is the time you already have. Please pick another.";
      else if (!state.dead && state.view && state.view.state === "confirmed") state.notice = "This appointment can no longer be changed.";
    } else if (res.status === 404) state.dead = "missing";
    else state.notice = "That did not work. Please try again.";
    render();
  }
  (async () => { if (!token) state.dead = "missing"; else await loadView(); render(); })();
})();
