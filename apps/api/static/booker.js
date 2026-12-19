// Zero Sum hosted booker (P-14/P-16). Talks only to /public/v1; renders text via textContent.
(() => {
  "use strict";
  const root = document.getElementById("booker");
  const match = /^\/book\/(zsb1_[A-Za-z0-9_-]{64})\/?$/.exec(location.pathname);
  const params = new URLSearchParams(location.search);
  const embedded = params.get("embed") === "1" && window.parent !== window;
  const channel = params.get("channel") === "widget" ? "widget" : "booking_page";
  const visitorZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const RANGE_DAYS = 14, REFRESH_MS = 180000, MIN_CONTRAST = 4.5;
  const OFFLINE = "We could not reach the booking service. Check your connection and try again.";
  const COLOR = /^(#[0-9a-f]{3}|#[0-9a-f]{4}|#[0-9a-f]{6}|#[0-9a-f]{8}|(rgba?|hsla?)\([0-9.%deg\s,/+-]{1,60}\)|[a-z]{3,24})$/i;
  const NOT_COLOR = /^(inherit|initial|unset|revert|revert-layer|transparent|currentcolor|none)$/i;
  const RADIUS = /^(0|(\d{1,2}(\.\d{1,2})?)(px|rem|em))$/;
  const FAMILY = /^("[A-Za-z0-9 _-]{1,40}"|'[A-Za-z0-9 _-]{1,40}'|-?[A-Za-z][A-Za-z0-9 _-]{0,39})$/;
  const NOT_FAMILY = /^(inherit|initial|unset|revert|revert-layer|default|none|caption|icon|menu|message-box|small-caption|status-bar)$/i;
  const hex = (css) => ({ css, c: { r: parseInt(css.slice(1, 3), 16), g: parseInt(css.slice(3, 5), 16), b: parseInt(css.slice(5, 7), 16) } });
  const DEF = {
    bg: hex("#ffffff"), surface: hex("#ffffff"), text: hex("#1d232a"), muted: hex("#5b6672"),
    accent: hex("#24577a"), accentText: hex("#ffffff"), error: hex("#a3271f"),
  };
  const LIGHT_MUTED = hex("#a1a1aa"), LIGHT_ERROR = hex("#ff8a80"), INKS = [hex("#000000"), hex("#ffffff")];
  const lum = ({ r, g, b }) => [r, g, b].map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; })
    .reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
  const contrast = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
  const mix = (a, b, s) => ({ r: a.r * s + b.r * (1 - s), g: a.g * s + b.g * (1 - s), b: a.b * s + b.b * (1 - s) });

  function resolveColour(value) {
    if (!value || value.length > 200 || !COLOR.test(value) || NOT_COLOR.test(value)) return null;
    if (typeof CSS === "undefined" || !CSS.supports("color", value)) return null;
    const probe = document.createElement("span");
    probe.style.color = value;
    (document.body || document.documentElement).append(probe);
    const computed = getComputedStyle(probe).color;
    probe.remove();
    const m = /^rgba?\(([^)]*)\)$/.exec(computed || "");
    const n = m && m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    if (!n || n.length < 3 || n.some((x) => !Number.isFinite(x)) || (n.length > 3 && n[3] < 1)) return null;
    return { css: value, c: { r: n[0], g: n[1], b: n[2] } };
  }
  function applyTheme() {
    const col = (k) => resolveColour((params.get(k) || "").trim());
    const bgIn = col("bg"), surfIn = col("surface"), accent = col("accent") || DEF.accent;
    let bg = bgIn || surfIn || DEF.bg, surface = surfIn || bgIn || DEF.surface;
    const grounds = () => [bg.c, surface.c, mix(accent.c, surface.c, 0.08)];
    const reads = (fg, on) => fg && on.every((g) => contrast(fg.c, g) >= MIN_CONTRAST);
    const anyInk = () => INKS.some((ink) => reads(ink, grounds()));
    if (!anyInk()) surface = bg;
    if (!anyInk()) { bg = DEF.bg; surface = DEF.surface; }
    const pick = (cs, on = grounds()) => cs.find((c) => reads(c, on))
      || INKS.slice().sort((x, y) => Math.min(...on.map((g) => contrast(y.c, g))) - Math.min(...on.map((g) => contrast(x.c, g))))[0];
    const text = pick([col("text"), DEF.text, ...INKS]), out = {};
    for (const [k, v, fb] of [
      ["--zs-bg", bg, DEF.bg], ["--zs-surface", surface, DEF.surface], ["--zs-ink", text, DEF.text],
      ["--zs-muted", pick([col("muted"), DEF.muted, LIGHT_MUTED, text]), DEF.muted], ["--zs-accent", accent, DEF.accent],
      ["--zs-accent-ink", pick([col("accent-text"), DEF.accentText, ...INKS], [accent.c]), DEF.accentText],
      ["--zs-danger", pick([col("error"), DEF.error, LIGHT_ERROR, text]), DEF.error],
      ["--zs-link", pick([col("link"), accent, DEF.accent, text]), accent],
    ]) if (v !== fb) out[k] = v.css;
    const border = col("border"), rad = (params.get("radius") || "").trim(), font = (params.get("font") || "").trim();
    if (border) out["--zs-line"] = border.css;
    if (rad && RADIUS.test(rad) && parseFloat(rad) <= (rad.endsWith("px") ? 48 : 3)) out["--zs-radius"] = rad;
    if (font && font.length <= 200 && (typeof CSS === "undefined" || CSS.supports("font-family", font))
      && font.split(",").every((p) => FAMILY.test(p.trim()) && !NOT_FAMILY.test(p.trim()))) out["--zs-font"] = font;
    if (bg !== DEF.bg || surface !== DEF.surface) Object.assign(out, { "--zs-field-bg": surface.css, "--zs-field-ink": text.css });
    if (accent !== DEF.accent) out["--zs-check"] = accent.css;
    if (lum(bg.c) < 0.18) out["color-scheme"] = "dark";
    for (const [k, v] of Object.entries(out)) document.documentElement.style.setProperty(k, v);
    if (embedded && params.get("header") === "0") document.documentElement.setAttribute("data-header", "hidden");
  }

  const emptyForm = () => ({ name: "", email: "", phone: "", notes: "", consentEmail: false, consentSms: false, website: "" });
  const state = {
    page: null, resourceId: null, slots: [], day: null, slot: null, step: "date",
    notice: "", errors: {}, form: emptyForm(), attempt: null, submitting: false, result: null,
  };
  const formats = new Map(), dtf = (o, loc) => new Intl.DateTimeFormat(loc, o);
  function formatsFor(zoneId) {
    if (formats.has(zoneId)) return formats.get(zoneId);
    const city = zoneId.includes("/") ? zoneId.split("/").pop().replace(/_/g, " ") : zoneId;
    let generic = "";
    try { const p = dtf({ timeZone: zoneId, timeZoneName: "longGeneric" }).formatToParts(new Date()).find((i) => i.type === "timeZoneName"); generic = p ? p.value : ""; }
    catch { generic = ""; }
    const name = !generic ? city : (/^(Etc|US|Canada)\//i.test(zoneId) || !zoneId.includes("/")) ? generic : /^(GMT|UTC)/.test(generic) ? city : `${generic} (${city})`;
    let set;
    try {
      set = {
        zone: zoneId, name,
        dayKey: dtf({ timeZone: zoneId, year: "numeric", month: "2-digit", day: "2-digit" }, "en-CA"),
        dayLabel: dtf({ timeZone: zoneId, weekday: "short", month: "short", day: "numeric" }),
        longDay: dtf({ timeZone: zoneId, weekday: "long", month: "long", day: "numeric" }),
        timeLabel: dtf({ timeZone: zoneId, hour: "numeric", minute: "2-digit" }),
        offsetLabel: dtf({ timeZone: zoneId, hour: "numeric", minute: "2-digit", timeZoneName: "short" }),
      };
    } catch { set = zoneId === visitorZone ? null : formatsFor(visitorZone); }
    formats.set(zoneId, set);
    return set;
  }
  const clock = (f, d) => {
    const lbl = f.timeLabel.format(d), h = 3600000;
    return f.timeLabel.format(new Date(d - h)) === lbl || f.timeLabel.format(new Date(+d + h)) === lbl ? f.offsetLabel.format(d) : lbl;
  };
  const biz = () => formatsFor(((state.page && state.page.resources.find((i) => i.id === state.resourceId)) || {}).timeZone || visitorZone);
  const visitorTime = (iso) => {
    const at = new Date(iso), ours = biz(), theirs = formatsFor(visitorZone);
    if (ours.zone === theirs.zone) return null;
    const sameDay = ours.dayKey.format(at) === theirs.dayKey.format(at);
    return sameDay && ours.timeLabel.format(at) === theirs.timeLabel.format(at) ? null
      : `${sameDay ? "" : `${theirs.dayLabel.format(at)}, `}${clock(theirs, at)} your time`;
  };
  const rangeLine = (s, e) => `${clock(biz(), new Date(s))} – ${clock(biz(), new Date(e))} ${biz().name}`;
  function el(tag, attrs, ...children) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v !== false && v != null)
      k.startsWith("on") ? n.addEventListener(k.slice(2), v) : (k === "value" || k === "checked" ? (n[k] = v) : n.setAttribute(k, v === true ? "" : String(v)));
    for (const c of children.flat()) if (c !== false && c != null) n.append(typeof c === "string" ? document.createTextNode(c) : c);
    return n;
  }
  const locked = () => state.submitting || Boolean(state.attempt);
  const setStep = (step, patch) => { Object.assign(state, { notice: "", step }, patch); render(); };
  const btn = (cls, fn, ch, extra = {}) =>
    el("button", { type: "button", class: cls, disabled: locked(), onclick: (e) => { if (!locked()) fn(e); }, ...extra }, ch);
  const head = (text, tag = "h2", active = true) => el(tag, { tabindex: "-1", "data-focus": active ? true : null }, text);
  const noticeLine = () => (state.notice ? el("p", { class: "booker-error", role: "alert" }, state.notice) : null);
  const yoursLine = (iso) => { const y = visitorTime(iso); return y ? el("div", { class: "booker-hint" }, y[0].toUpperCase() + y.slice(1)) : null; };
  const slotSummary = (s) => el("div", { class: "booker-summary" },
    el("strong", {}, biz().longDay.format(new Date(s.startsAt))), el("div", {}, rangeLine(s.startsAt, s.endsAt)), yoursLine(s.startsAt));
  const zoneHint = (slots) => el("p", { class: "booker-hint" },
    `Times are in ${biz().name},${state.page.businessName ? ` local time for ${state.page.businessName}` : " the business's local time"}.`
    + `${slots && slots.some((s) => visitorTime(s.startsAt) !== null) ? " Your time is shown under each one." : ""}`);
  const slotsByDay = () => {
    const days = new Map();
    for (const s of state.slots) { const k = biz().dayKey.format(new Date(s.startsAt)); (days.get(k) || days.set(k, []).get(k)).push(s); }
    return days;
  };
  const stillAvailable = () => state.slot && state.slots.some((s) => s.startsAt === state.slot.startsAt);
  const retryMins = (r) => { const m = Math.max(1, Math.ceil(Number(r || 60) / 60)); return `Too many attempts. Please try again in ${m} ${m === 1 ? "minute" : "minutes"}.`; };
  const reasonOf = (res) => res.body && res.body.error && res.body.error.details && res.body.error.details.reason;

  let acted = false, shownView = null, slotsFetch = 0;
  const focusId = (n) => (n.id ? `#${n.id}` : `${n.tagName}|${n.textContent}`);
  const postHeight = () => { if (embedded) window.parent.postMessage({ type: "zs-booking:height", height: Math.ceil(document.body.getBoundingClientRect().height) }, "*"); };
  async function req(method, path, headers, body) {
    try {
      const res = await fetch(path, {
        method, credentials: "omit",
        headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(headers || {}) },
        ...(body === undefined ? {} : { body }),
      });
      return { status: res.status, body: await res.json().catch(() => null), retryAfter: res.headers.get("Retry-After") };
    } catch { return { status: 0, body: null, retryAfter: null }; }
  }
  function render() {
    const view = !state.page ? el("p", { class: "booker-status" }, state.notice || "Loading…")
      : state.attempt && state.attempt.uncertain ? unconfirmedView() : viewFor(state.step);
    const active = typeof root.contains === "function" && root.contains(document.activeElement) ? document.activeElement : null;
    const held = active ? focusId(active) : null;
    root.replaceChildren(...(Array.isArray(view) ? view : [view]).filter((n) => n !== null && n !== undefined && n !== false));
    const key = !state.page ? "status" : state.attempt && state.attempt.uncertain ? "unconfirmed"
      : state.step === "details" && !stillAvailable() ? "details:gone" : state.step === "time" ? `time:${state.day}` : state.step;
    const moved = key !== shownView, heading = root.querySelector("[data-focus]");
    shownView = key;
    if (moved) { if (heading && acted) heading.focus({ preventScroll: true }); }
    else if (held) {
      const same = [...root.querySelectorAll("button, input, textarea, [tabindex]")].find((n) => focusId(n) === held);
      if (same) same.focus({ preventScroll: true }); else if (heading) heading.focus({ preventScroll: true });
    }
    postHeight();
  }

  const FIELD_MESSAGES = {
    name: "Please enter your name.", email: "Please enter a valid email address.",
    phone: "Please enter a full phone number with area code, or start with + and your country code.", notes: "Notes can be at most 1000 characters.",
  };
  const NANP_ZONE = /^(America\/(New_York|Detroit|Chicago|Denver|Boise|Phoenix|Los_Angeles|Anchorage|Juneau|Sitka|Metlakatla|Yakutat|Nome|Adak|Menominee|Indiana\/.+|Kentucky\/.+|North_Dakota\/.+|Indianapolis|Louisville|Toronto|Vancouver|Edmonton|Winnipeg|Regina|Halifax|St_Johns|Moncton|Glace_Bay|Goose_Bay|Swift_Current|Whitehorse|Dawson|Dawson_Creek|Fort_Nelson|Creston|Cambridge_Bay|Iqaluit|Rankin_Inlet|Resolute|Inuvik|Atikokan|Coral_Harbour|Blanc-Sablon|Montreal|Nipigon|Thunder_Bay|Rainy_River|Pangnirtung|Yellowknife|Shiprock|Fort_Wayne|Knox_IN|Atka|Puerto_Rico|St_Thomas|Virgin)|Pacific\/(Honolulu|Johnston|Guam|Saipan)|Navajo|US\/.+|Canada\/.+)$/i;
  const northAmerican = () => NANP_ZONE.test(biz().zone) && NANP_ZONE.test(visitorZone);
  function normalizedPhone() {
    const p = state.form.phone.replace(/[\s().-]/g, "");
    if (!p) return null;
    if (!p.startsWith("+") && northAmerican()) return /^[2-9][0-9]{9}$/.test(p) ? `+1${p}` : /^1[2-9][0-9]{9}$/.test(p) ? `+${p}` : p;
    return p;
  }
  function field(name, label, attrs, hint) {
    const err = state.errors[name], desc = [hint && `booker-${name}-hint`, err && `booker-${name}-error`].filter(Boolean).join(" ") || null;
    return el("div", { class: "booker-field" }, el("label", { for: `booker-${name}` }, label),
      el(attrs.multiline ? "textarea" : "input", {
        id: `booker-${name}`, name, value: state.form[name], "aria-invalid": err ? "true" : null, "aria-describedby": desc,
        oninput: (e) => { state.form[name] = e.target.value; }, ...attrs, multiline: null,
      }),
      hint && el("span", { class: "booker-hint", id: `booker-${name}-hint` }, hint),
      err && el("span", { class: "booker-error", id: `booker-${name}-error` }, err));
  }
  const timeBtn = (f, s, onclick) => {
    const t = clock(f, new Date(s.startsAt)), y = visitorTime(s.startsAt);
    return btn("booker-choice", onclick, y ? [el("span", { "aria-hidden": "true" }, t),
      el("small", { "aria-hidden": "true" }, y), el("span", { class: "booker-sr" }, `${t} ${f.name}, ${y}`)] : [t]);
  };
  const statusView = (title, msg, cta, fn) => [head(title), el("p", { class: "booker-status" }, msg), btn("booker-primary", fn, cta)];
  const dayGrid = (days, f) => !days.size ? el("p", { class: "booker-status" }, `No times are free in the next ${RANGE_DAYS} days.`)
    : el("div", { class: "booker-grid" }, [...days].map(([k, s]) => btn("booker-choice", () => setStep("time", { day: k }),
      [f.dayLabel.format(new Date(s[0].startsAt)), el("small", {}, `${s.length} ${s.length === 1 ? "time" : "times"}`)])));
  function dateView() {
    const days = slotsByDay(), page = state.page, res = page.resources;
    return [head(page.title, "h1", state.step === "date"), el("p", { class: "booker-sub" }, page.businessName),
      page.description && el("p", { class: "booker-sub booker-desc" }, page.description),
      res.length > 1 && el("div", {}, el("h2", {}, "Choose a service"), el("div", { class: "booker-grid" },
        res.map((r) => btn("booker-choice", () => { Object.assign(state, { resourceId: r.id, slots: [], day: null, slot: null }); loadSlots(); },
          [r.name || "Appointment", el("small", {}, `${r.slotLengthMinutes} min`)], { "aria-pressed": String(r.id === state.resourceId) })))),
      el("h2", {}, "Pick a day"), noticeLine(), dayGrid(days, biz()), days.size > 0 && zoneHint()];
  }
  function timeView() {
    const slots = slotsByDay().get(state.day) || [], f = biz();
    return [head(slots[0] ? f.longDay.format(new Date(slots[0].startsAt)) : "Pick a time"), noticeLine(),
      !slots.length ? el("p", { class: "booker-status" }, "No times are left on this day.")
        : el("div", { class: "booker-grid" }, slots.map((s) => timeBtn(f, s, () => setStep("details", { slot: s, errors: {} })))),
      slots.length > 0 && zoneHint(slots), btn("booker-link", () => setStep("date"), "Back to days")];
  }
  function unconfirmedView() {
    const { fields, slot } = state.attempt, upd = [fields.consent.email && "email", fields.consent.sms && "text"].filter(Boolean);
    return [head("We could not confirm your booking"), slotSummary(slot),
      el("p", { class: "booker-error", role: "alert" }, `${state.notice} Your booking may already have gone through. Trying again will not book you twice.`),
      el("div", { class: "booker-summary" }, el("strong", {}, "Details as submitted"),
        [`Name: ${fields.name}`, `Email: ${fields.email}`, fields.phone && `Phone: ${fields.phone}`,
          fields.notes && `Notes: ${fields.notes}`, `Updates: ${upd.length ? upd.join(" and ") : "none"}`].filter(Boolean).map((t) => el("div", {}, t))),
      el("button", { type: "button", class: "booker-primary", disabled: state.submitting, onclick: send }, state.submitting ? "Checking…" : "Try again")];
  }
  function detailsView() {
    if (!stillAvailable()) return statusView("That time is no longer available",
      "Someone else booked it first. Please pick another time.", "See free times", () => setStep("date", { slot: null }));
    const check = (name, label) => el("label", { class: "booker-check" },
      el("input", { type: "checkbox", name, checked: state.form[name], onchange: (e) => { state.form[name] = e.target.checked; } }), label);
    const hint = northAmerican() ? "For example (555) 555-0123. Outside the US or Canada, start with + and your country code." : "Start with + and your country code.";
    return [head("Your details"), slotSummary(state.slot), noticeLine(),
      el("form", { novalidate: true, onsubmit: submit },
        field("name", "Name", { autocomplete: "name", required: true, maxlength: "200" }),
        field("email", "Email", { type: "email", autocomplete: "email", required: true, maxlength: "254" }),
        field("phone", "Phone (optional)", { type: "tel", autocomplete: "tel", maxlength: "20" }, hint),
        field("notes", "Notes (optional)", { multiline: true, rows: "3", maxlength: "1000" }),
        el("fieldset", { class: "booker-consent" }, el("legend", {}, "Updates"),
          el("p", {}, state.page.disclosure.text), check("consentEmail", "Email me updates"), check("consentSms", "Text me updates")),
        el("div", { class: "booker-trap", "aria-hidden": "true" }, el("label", { for: "booker-website" }, "Leave this empty"),
          el("input", { id: "booker-website", name: "website", tabindex: "-1", autocomplete: "off", value: state.form.website, oninput: (e) => { state.form.website = e.target.value; } })),
        el("button", { type: "submit", class: "booker-primary", disabled: state.submitting }, state.submitting ? "Booking…" : "Confirm booking")),
      btn("booker-link", () => setStep("time"), "Choose another time")];
  }
  const doneView = () => [
    el("div", { class: "booker-done" }, head("You're booked"),
      el("p", {}, `${biz().longDay.format(new Date(state.result.startsAt))}, ${rangeLine(state.result.startsAt, state.result.endsAt)}`),
      yoursLine(state.result.startsAt), el("p", { class: "booker-hint" }, `Reference ${state.result.requestId.slice(0, 8)}`)),
    el("button", { type: "button", class: "booker-link", onclick: () => {
      Object.assign(state, { form: emptyForm(), slot: null, result: null, errors: {}, notice: "", step: "date" }); loadSlots();
    } }, "Book another time"),
  ];
  const viewFor = (s) => ({ done: doneView, details: detailsView, time: timeView }[s] || dateView)();

  async function submit(event) {
    event.preventDefault();
    if (state.submitting) return;
    if (!state.attempt) {
      const err = {}, phone = normalizedPhone();
      if (!state.form.name.trim()) err.name = FIELD_MESSAGES.name;
      if (!/^\S+@\S+\.\S+$/.test(state.form.email.trim())) err.email = FIELD_MESSAGES.email;
      if (phone !== null && !/^\+[1-9][0-9]{1,14}$/.test(phone)) err.phone = FIELD_MESSAGES.phone;
      state.errors = err; state.notice = "";
      if (Object.keys(err).length) { render(); return; }
      const fields = {
        resourceId: state.resourceId, startsAt: state.slot.startsAt, name: state.form.name.trim(),
        email: state.form.email.trim(), phone, notes: state.form.notes.trim() || null,
        consent: { email: state.form.consentEmail, sms: state.form.consentSms },
        disclosureVersion: state.page.disclosure.version, channel, website: state.form.website,
      };
      state.attempt = { key: crypto.randomUUID(), json: JSON.stringify(fields), fields, slot: state.slot, uncertain: false };
    }
    await send();
  }
  async function send() {
    const attempt = state.attempt;
    if (state.submitting || !attempt) return;
    state.submitting = true; render();
    const res = await req("POST", `/public/v1/pages/${match[1]}/requests`, { "Idempotency-Key": attempt.key }, attempt.json);
    state.submitting = false;
    const reason = reasonOf(res);
    if (res.status === 201 && res.body) return setStep("done", { result: res.body, attempt: null });
    if (res.status === 429) { if (!attempt.uncertain) state.attempt = null; state.notice = retryMins(res.retryAfter); return render(); }
    if (res.status === 0 || res.status >= 500 || !res.body || typeof res.body !== "object") {
      attempt.uncertain = true; state.notice = res.status === 0 ? "We could not reach the booking service." : "The booking service did not answer properly.";
      return render();
    }
    state.attempt = null;
    if (res.status === 409 && reason === "disclosure_changed") {
      state.notice = "The updates notice changed. Please read it again and confirm."; await loadPage(); state.step = "details";
    } else if (res.status === 409 && (reason === "slot_unavailable" || reason === "overlap")) { await loadSlots(false); state.step = "details"; }
    else if (res.status === 400) {
      state.errors = {};
      for (const i of (res.body.error && res.body.error.details && res.body.error.details.issues) || []) {
        const n = String(i.path || "").split(".")[0]; if (FIELD_MESSAGES[n]) state.errors[n] = FIELD_MESSAGES[n];
      }
      if (!Object.keys(state.errors).length) state.notice = "Something in the form is not right. Please check it and try again.";
    } else if (res.status === 404) { state.page = null; state.notice = "This booking page is not available."; }
    else state.notice = "Booking failed. Please try again.";
    render();
  }
  async function loadPage() {
    const { status, body } = await req("GET", `/public/v1/pages/${match[1]}`);
    if (status === 0 && state.page) { state.notice = OFFLINE; return false; }
    if (status !== 200 || !body || !Array.isArray(body.resources)) {
      state.page = null; state.notice = status === 429 ? "Too many requests. Please try again shortly." : "This booking page is not available.";
      return false;
    }
    state.page = body;
    if (!body.resources.some((r) => r.id === state.resourceId)) state.resourceId = body.resources[0] ? body.resources[0].id : null;
    return true;
  }
  async function loadSlots(rerender = true) {
    if (locked()) return false;
    if (!state.resourceId) { state.slots = []; if (rerender) render(); return true; }
    const from = new Date(), to = new Date(+from + RANGE_DAYS * 86400000);
    const id = ++slotsFetch, q = new URLSearchParams({ resourceId: state.resourceId, from: from.toISOString(), to: to.toISOString() });
    const { status, body } = await req("GET", `/public/v1/pages/${match[1]}/slots?${q}`);
    if (id !== slotsFetch || locked()) return false;
    if (status === 200 && body) state.slots = body.slots;
    else if (status === 429) state.notice = "Too many requests. Please try again shortly.";
    else if (status === 0) state.notice = OFFLINE;
    if (rerender) render();
    return true;
  }
  (async () => {
    applyTheme();
    for (const ev of ["pointerdown", "keydown", "click"]) document.addEventListener(ev, () => { acted = true; }, true);
    if (!match) { state.notice = "This booking page is not available."; return render(); }
    if (await loadPage()) await loadSlots(false);
    render();
    const refresh = async () => {
      if (!state.page || state.step === "done" || locked() || !(await loadSlots(false)) || state.step === "done") return;
      if (state.step !== "details" || !stillAvailable()) render();
    };
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") refresh(); });
    window.addEventListener("focus", refresh);
    setInterval(refresh, REFRESH_MS);
    if (embedded && "ResizeObserver" in window) new ResizeObserver(postHeight).observe(document.body);
  })();
})();
