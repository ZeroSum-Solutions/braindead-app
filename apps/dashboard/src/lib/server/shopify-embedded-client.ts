/**
 * Plain-JS client run inside the Shopify admin iframe (connections.md C-21). Takes globals as params
 * for test isolation; uses textContent only and sends fresh App Bridge session tokens as Bearer.
 */
export const EMBEDDED_CLIENT_PARAMS = ["document", "window", "fetch", "shopify"] as const;

export const EMBEDDED_CLIENT_SOURCE = String.raw`
"use strict";
var root = document.getElementById("app"), API = "/api/shopify/", TITLE = "ZS Business Connections";
var screen = 0, planNode = null, acting = 0, stopOrders = null;
function el(tag, text, attrs) {
  var node = document.createElement(tag); if (text) node.textContent = text;
  if (attrs) for (var k in attrs) node.setAttribute(k, attrs[k]); return node;
}
function p(text, cls, attrs) {
  var a = cls ? { class: cls } : {}; if (attrs) for (var k in attrs) a[k] = attrs[k]; return el("p", text, a);
}
function add(parent, kids) { kids.forEach(function (k) { if (k) parent.appendChild(k); }); return parent; }
function box(cls, kids) { return add(el("div", null, { class: cls }), kids); }
function show() {
  screen += 1; planNode = null; if (stopOrders) { stopOrders(); stopOrders = null; }
  root.replaceChildren.apply(root, Array.prototype.slice.call(arguments));
  var h = root.querySelector ? root.querySelector("h1") : null; if (h && h.focus) h.focus();
}
function btn(label, onClick, kind) {
  var node = el("button", label, { type: "button", class: kind === "secondary" ? "btn secondary" : "btn" });
  node.addEventListener("click", onClick); return node;
}
var note = function (text, tone) { return p(text, "note " + (tone || "info"), { role: tone === "error" ? "alert" : "status" }); };
var statusP = function () { return p(null, "note info", { role: "status" }); };
var title = function (text) { return el("h1", text, { tabindex: "-1" }); };
var reload = function () { window.location.reload(); };
var msg = function (map, key) { return map[key] || SHOP_TROUBLE.unavailable; };
function shellParts() {
  return {
    status: statusP(), orders: el("section", null, { class: "orders-slot" }),
    plan: el("div", null, { class: "plan", "data-testid": "plan-state" }),
  };
}

function send(op, body, signal) {
  return Promise.resolve(shopify.idToken()).then(function (token) {
    var init = {
      method: "POST", headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(body || {}), credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer"
    };
    if (signal) init.signal = signal;
    return fetch(API + op, init);
  });
}
function retryAfterMs(res) {
  var v = res.headers && res.headers.get ? res.headers.get("retry-after") : null;
  return v && /^\d{1,6}$/.test(v) ? Number(v) * 1000 : 0;
}
// Retry once on 401 with a fresh App Bridge session token.
function call(op, body, signal) {
  return send(op, body, signal).then(function (r) { return r.status === 401 ? send(op, body, signal) : r; })
    .then(function (r) {
      if (r.status === 401) return { outcome: "invalid_token" };
      if (r.status === 429) return { outcome: "unavailable", retryAfterMs: retryAfterMs(r) };
      return r.ok ? r.json() : { outcome: "unavailable" };
    }).catch(function () { return { outcome: "unavailable" }; });
}
var SHOP_TROUBLE = {
  invalid_token: "Your Shopify session expired. Reload this page to continue.",
  unavailable: "ZS Hub is not reachable right now. Try again in a minute.",
  busy: "Another change is in progress. Try again in a few seconds.",
  not_supported: "This store cannot use the app yet."
};
var CREATE_TROUBLE = {
  not_owner: "Only the store owner can create a hub. Ask the owner to open this app.",
  email_has_hub: "The owner's email already has a ZS Hub. Choose I already have a hub, and link this store with a code.",
  store_in_use: "This store is already linked to another hub.",
  not_installed: "The app is not fully installed on this store yet. Reload this page.",
  invalid_token: SHOP_TROUBLE.invalid_token, unavailable: SHOP_TROUBLE.unavailable
};
var REDEEM_TROUBLE = {
  invalid_code: "That code is not right, or it expired. Check it in your hub and try again.",
  not_owner: "Only the store owner can link this store.",
  already_linked: "This store is already linked.",
  not_installed: CREATE_TROUBLE.not_installed,
  invalid_token: SHOP_TROUBLE.invalid_token, unavailable: SHOP_TROUBLE.unavailable
};
var SIGN_IN_TROUBLE = {
  not_owner: "Only the store owner can open the hub from here. Ask the owner, or sign in to the hub directly.",
  invalid_token: SHOP_TROUBLE.invalid_token,
  not_available: "Open ZS Hub works only when the hub owner's email is the store owner's email. Sign in to the hub directly.",
  unavailable: SHOP_TROUBLE.unavailable
};
function trouble(outcome) {
  var retry = outcome === "invalid_token" ? btn("Reload", reload) : btn("Try again", start);
  show(title(TITLE), note(msg(SHOP_TROUBLE, outcome), "error"), retry);
}
function shopBlock(shop) { return box("shop", [p(shop.name, "shop-name"), p(shop.domain, "shop-domain")]); }
function openHub(status) {
  acting += 1; var tab = window.open("", "_blank");
  if (tab) { try { tab.opener = null; } catch (e) {} }
  status.textContent = "Opening your hub...";
  call("sign-in").then(function (res) {
    acting -= 1;
    if (res.outcome === "ok") {
      if (tab) { tab.location.href = res.url; status.textContent = "Your hub opened in a new tab."; }
      else status.replaceChildren(el("a", "Continue to ZS Hub", {
        href: res.url, target: "_blank", rel: "noopener noreferrer", class: "btn"
      }));
      return;
    }
    if (tab) tab.close(); status.textContent = msg(SIGN_IN_TROUBLE, res.outcome);
  });
}

// ---- C-29: plan state & welcome polling ----------------------------------------------------------
var PLAN_PREFIX = "https://admin.shopify.com/store/", WELCOME_POLL_MS = 30000, WELCOME_WINDOW_MS = 600000, ORDERS_DEADLINE_MS = 15000;
var nowMs = function () { return (window.Date || Date).now(); };
var welcome = /(^|[?&])plan=welcome(&|$)/.test((window.location && window.location.search) || "");
var welcomeDeadline = nowMs() + WELCOME_WINDOW_MS, welcomeTimer = null, reading = false, lastOpen = null;
if (welcome) window.setTimeout(endWelcome, WELCOME_WINDOW_MS);
function confirmingPlan() { return welcome && nowMs() < welcomeDeadline; }
function noteLink(open) { if (open.link.state !== "linked") welcome = false; }
function stopPolling() { if (welcomeTimer !== null) window.clearTimeout(welcomeTimer); welcomeTimer = null; }
function stopWelcome() { welcome = false; stopPolling(); }
function endWelcome() {
  stopWelcome();
  if (planNode && lastOpen && typeof planNode.planKey === "string" && planNode.planKey.indexOf("confirming|") === 0)
    setPlan(planNode, lastOpen);
}
function schedulePlan(waitMs) {
  stopPolling(); if (confirmingPlan() && planNode) welcomeTimer = window.setTimeout(refreshPlan, Math.max(WELCOME_POLL_MS, waitMs || 0));
}
function planLink(open, label, kind) {
  var url = open.planUrl; if (typeof url !== "string" || url.indexOf(PLAN_PREFIX) !== 0) return null;
  return el("a", label, { href: url, target: "_top", class: kind === "secondary" ? "btn secondary" : "btn", "data-testid": "plan-link" });
}
function setPlan(node, open) {
  var plan = open.plan || { state: "none" }, nodes, state, link;
  if (plan.state === "active" || plan.state === "trial") {
    state = "plan"; link = planLink(open, "Change plan", "secondary");
    nodes = [p(plan.state === "trial" ? "Plan: " + plan.name + " (free trial)" : "Plan: " + plan.name, "plan-name")];
  } else if (confirmingPlan()) {
    state = "confirming";
    nodes = [p("Confirming your plan...", "badge neutral", { "data-testid": "plan-confirming" }),
      p("Shopify has your choice. It can take a few minutes to show here.", "help")];
  } else { state = "none"; link = planLink(open, "Choose a plan"); nodes = [p("No plan yet", "badge warn")]; }
  if (link) nodes.push(box("actions", [link]));
  var key = state + "|" + (plan.name || "") + "|" + (open.planUrl || "");
  if (node.planKey !== key) { node.planKey = key; node.replaceChildren.apply(node, nodes); }
  return state;
}
function setPlanNote(node, text, action) {
  node.planKey = null; node.replaceChildren.apply(node, action ? [p(text, "help"), action] : [p(text, "help")]);
}
function refreshPlan() {
  welcomeTimer = null; var node = planNode; if (!node || !confirmingPlan() || reading) return;
  if (acting > 0 || document.visibilityState === "hidden") return schedulePlan();
  reading = true;
  call("open").then(function (open) {
    reading = false; if (node !== planNode) return;
    if (open.outcome === "ok") {
      if (open.link.state !== "linked") { noteLink(open); stopPolling(); acting === 0 ? showOpen(open) : node.replaceChildren(); return; }
      lastOpen = open; if (setPlan(node, open) === "confirming") schedulePlan(); return;
    }
    if (open.outcome === "invalid_token") {
      stopWelcome(); acting === 0 ? trouble("invalid_token") : setPlanNote(node, SHOP_TROUBLE.invalid_token, btn("Reload", reload)); return;
    }
    schedulePlan(open.retryAfterMs);
  });
}
function showOpen(open) { noteLink(open); open.link.state === "linked" ? renderLinked(open) : renderChoice(open); }

// ---- C-30: read-only recent orders ---------------------------------------------------------------
function orderStatus(v) {
  if (typeof v !== "string" || !v) return "-";
  var t = v.replace(/_/g, " "); return t.charAt(0).toUpperCase() + t.slice(1);
}
function orderDate(v) { return typeof v === "string" ? v.slice(0, 10) : "-"; }
function money(total) {
  if (!total) return "-";
  try {
    var amt = String(total.amount), dot = amt.indexOf("."), dec = dot === -1 ? 0 : amt.length - dot - 1;
    var usual = new Intl.NumberFormat("en-US", { style: "currency", currency: total.currency }).resolvedOptions().maximumFractionDigits;
    return new Intl.NumberFormat("en-US", {
      style: "currency", currency: total.currency,
      minimumFractionDigits: Math.min(usual, 6), maximumFractionDigits: Math.max(usual, Math.min(dec, 6))
    }).format(amt);
  } catch (e) { return String(total.amount) + " " + String(total.currency); }
}
function ordersBlock(res) {
  var block = box("orders", [el("h2", "Recent orders")]); block.setAttribute("data-testid", "recent-orders");
  if (res.outcome !== "ok" || !res.orders || !res.summary) return add(block, [note("Orders are not available right now.", "info")]);
  if (res.orders.length === 0) return add(block, [p("No orders in the last 60 days", "help", { "data-testid": "orders-empty" })]);
  var n = res.summary.count, tot = res.summary.total ? money(res.summary.total) : "in more than one currency";
  var summary = n + (n === 1 ? " order" : " orders") + " in the last 60 days, total " + tot;
  block.appendChild(p(summary, "orders-summary", { "data-testid": "orders-summary" }));
  var wrap = el("div", null, { class: "table-wrap", tabindex: "0", role: "region", "aria-label": "Recent orders" });
  var table = el("table", null, { class: "orders-table" });
  var head = add(el("tr"), ["Order", "Date", "Payment", "Fulfillment", "Total"].map(function (l) {
    return el("th", l, { scope: "col" });
  }));
  var body = add(el("tbody"), res.orders.map(function (o) {
    return add(el("tr"), [el("th", String(o.name), { scope: "row" }), el("td", orderDate(o.createdAt)),
      el("td", orderStatus(o.displayFinancialStatus)), el("td", orderStatus(o.displayFulfillmentStatus)),
      el("td", money(o.total), { class: "num" })]);
  }));
  table.appendChild(el("thead")).appendChild(head); table.appendChild(body);
  return add(block, [add(wrap, [table])]);
}
function loadOrders(slot) {
  if (stopOrders) stopOrders();
  var gen = screen, done = false, ctrl = typeof AbortController === "function" ? new AbortController() : null;
  var timer = window.setTimeout(function () { settle({ outcome: "unavailable" }); }, ORDERS_DEADLINE_MS);
  function stop() { done = true; window.clearTimeout(timer); if (ctrl) ctrl.abort(); }
  function settle(res) {
    if (done) return; stop(); if (stopOrders === stop) stopOrders = null;
    if (gen === screen) slot.replaceChildren(ordersBlock(res));
  }
  stopOrders = stop; slot.replaceChildren(p("Loading recent orders...", "help", { role: "status" }));
  call("orders", null, ctrl ? ctrl.signal : undefined).then(settle);
}
function renderLinked(open) {
  var s = shellParts(), renew = open.link.connection === "reauthorize"; lastOpen = open;
  var copy = renew ? "Shopify access for " + open.link.businessName + " needs to be renewed. Open your hub to reconnect."
    : "This store is connected to " + open.link.businessName +
      ". Your agents there can read this store's orders. Nothing in your store is changed.";
  show(title(TITLE), shopBlock(open.shop), s.plan,
    p(renew ? "Reconnect needed" : "Connected", "badge " + (renew ? "warn" : "ok"), { "data-testid": "link-state" }),
    p(copy), btn("Open ZS Hub", function () { openHub(s.status); }), s.status, s.orders);
  planNode = s.plan; if (setPlan(s.plan, open) === "confirming") schedulePlan(); loadOrders(s.orders);
}
function loadCreatedPlan(node, orders) {
  call("open").then(function (open) {
    if (node !== planNode) return;
    if (open.outcome === "ok" && open.link.state === "linked") { lastOpen = open; setPlan(node, open); loadOrders(orders); return; }
    if (open.outcome === "ok") { acting === 0 ? showOpen(open) : node.replaceChildren(); return; }
    if (open.outcome === "invalid_token") { setPlanNote(node, SHOP_TROUBLE.invalid_token, btn("Reload", reload)); return; }
    setPlanNote(node, "Your plan could not be loaded just now.", btn("Try again", function () {
      setPlanNote(node, "Checking your plan..."); loadCreatedPlan(node, orders);
    }, "secondary"));
  });
}
function renderCreated(res) {
  var s = shellParts();
  show(title("Your hub is ready"),
    note("We made a ZS Hub called " + res.businessName + " for " + res.ownerEmail + ". Open it to sign in with that address.", "info"),
    btn("Open ZS Hub", function () { openHub(s.status); }), s.status, s.plan, s.orders);
  planNode = s.plan; loadCreatedPlan(s.plan, s.orders);
}
function createHub(status, buttons) {
  var gen = screen; buttons.forEach(function (b) { b.disabled = true; }); status.textContent = "Creating your hub...";
  call("create-hub").then(function (res) {
    if (gen !== screen) return;
    if (res.outcome === "created" || res.outcome === "relinked") return renderCreated(res);
    if (res.outcome === "already_linked") return start();
    buttons.forEach(function (b) { b.disabled = false; }); status.textContent = msg(CREATE_TROUBLE, res.outcome);
  });
}
function renderCode(open) {
  var input = el("input", null, { id: "claim-code", type: "text", inputmode: "text", autocomplete: "off",
    autocapitalize: "characters", spellcheck: "false", maxlength: "16", "aria-describedby": "claim-help" });
  var status = statusP();
  var submit = btn("Link this store", function () {
    var gen = screen; submit.disabled = true; status.textContent = "Checking the code...";
    call("redeem-claim", { code: input.value }).then(function (res) {
      if (gen !== screen) return; submit.disabled = false;
      if (res.outcome === "redeemed") {
        show(title("Almost done"), note("The code worked for " + res.businessName +
          ". Now go back to your hub, open Account, then Connections, and choose Confirm link.", "info")); return;
      }
      if (res.outcome === "locked") {
        var mins = Math.max(1, Math.ceil((res.retryAfterSeconds || 60) / 60));
        status.textContent = "Too many wrong codes. Try again in " + mins + (mins === 1 ? " minute." : " minutes."); return;
      }
      status.textContent = msg(REDEEM_TROUBLE, res.outcome);
    });
  });
  show(title("Link to your hub"),
    p("In your ZS Hub, open Account, then Connections, and choose Link a Shopify store. Enter the code it shows here."),
    el("label", "Code from your hub", { for: "claim-code" }), input,
    p("Ten letters and numbers. It works once and expires in 15 minutes.", "help", { id: "claim-help" }),
    box("actions", [submit, btn("Back", function () { renderChoice(open); }, "secondary")]), status);
}
function renderChoice(open) {
  var status = statusP();
  var make = btn("Create my ZS Hub", function () { createHub(status, [make, have]); });
  var have = btn("I already have a hub", function () { renderCode(open); }, "secondary");
  show(title(TITLE), shopBlock(open.shop), p("Not linked to a ZS Hub yet", "badge neutral", { "data-testid": "link-state" }),
    p("ZS Hub lets your agents read this store's orders. It asks Shopify for read-only access to orders " +
      "and cannot change anything in your store."),
    p("New here? We make a hub for the store owner's email. Already have one? Link this store with a code."),
    box("actions", [make, have]), status);
}
function start() {
  if (window.top === window.self) {
    show(title(TITLE), note("Open this app from your Shopify admin: choose Apps, then ZS Business Connections.", "info")); return;
  }
  show(title(TITLE), note("Connecting to your store...", "info"));
  var gen = screen;
  call("open").then(function (open) { if (gen === screen) open.outcome === "ok" ? showOpen(open) : trouble(open.outcome); });
}
start();
`;
