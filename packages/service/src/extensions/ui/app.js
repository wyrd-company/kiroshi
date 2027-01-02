// Session, navigation and live updates for the Controller pages.
// Uses bearer sessions stored in sessionStorage (never cookies) and same-origin /api/* routes.
import { createPluginPages } from "./plugin-pages.js";
import { createManagementPages } from "./management-pages.js";
import { SESSION_KEY, startSignIn } from "./sign-in.js";

const state = {
  session: sessionStorage.getItem(SESSION_KEY) || "",
  latest: null,
  /** The path whose page shows, or null when none does. */
  shown: null,
  events: null,
  eventsTimer: null,
};

const $ = (id) => document.getElementById(id);

function announce(text) {
  const node = $("live-announcer");
  node.textContent = "";
  setTimeout(() => {
    node.textContent = text;
  }, 50);
}

let toastTimer = null;
function showToast(message, isError = false) {
  clearTimeout(toastTimer);
  const box = $("toast-region");
  const text = $("toast-message");
  text.textContent = message;
  box.classList.toggle("toast-error", isError);
  box.hidden = false;
  announce(message);
  if (!isError) {
    toastTimer = setTimeout(() => {
      box.hidden = true;
    }, 5000);
  }
}

function clearToast() {
  clearTimeout(toastTimer);
  $("toast-region").hidden = true;
}

async function api(path, { method = "GET", body, auth = true, headers: extraHeaders = {} } = {}) {
  const headers = { ...extraHeaders };
  if (auth && state.session) headers.Authorization = `Bearer ${state.session}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`/api/${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, ok: response.ok, body: payload };
}

async function pageApi(path, options = {}) {
  const { session } = state;
  const answer = await api(path, { ...options, headers: { "Kiroshi-Api-Version": "1.3", ...options.headers } });
  if (state.session !== session) return { ok: false };
  if (answer.status === 401) reloadConfiguration();
  return answer;
}

const pluginPages = createPluginPages({
  page: $("plugins-view"),
  api: pageApi,
  configuration: () => state.latest,
  navigate,
  showToast,
});

const refreshPluginProgress = (options) => {
  if (!document.hidden && !$("plugins-view").hidden) pluginPages.refreshProgress(options);
};
window.addEventListener("focus", () => refreshPluginProgress());
document.addEventListener("visibilitychange", () => refreshPluginProgress());
window.setInterval(() => refreshPluginProgress({ quiet: true }), 30_000);

const MANAGEMENT = new Set(["/controller/servers", "/controller/people", "/controller/activity"]);
const OWNER_PAGES = new Set(["/controller/people", "/controller/activity"]);
const managementPages = createManagementPages({
  page: $("management-view"),
  api: pageApi,
  configuration: () => state.latest,
  showToast,
  showWaiting(count) {
    $("servers-waiting").hidden = count === 0;
    $("servers-waiting").textContent = String(count);
    $("servers-waiting-label").textContent = count > 0 ? `${count} ${count === 1 ? "server waits" : "servers wait"} for approval` : "";
  },
});

/** A question on the page that is left behind needs no answer. */
const closeDialog = () => document.querySelector("dialog[open]")?.close();

/** Goes to another address of this page. `state` stays with that entry of the history. */
function navigate(address, { state: entry = null } = {}) {
  history.pushState(entry, "", address);
  showPage();
  window.scrollTo(0, 0);
}

/** Shows what the address names, and puts the focus on its heading. */
function showPage() {
  let { pathname } = location;
  const owner = state.latest.user.owner;
  if (!owner && OWNER_PAGES.has(pathname)) {
    pathname = "/controller";
    history.replaceState(null, "", pathname);
  }
  const management = MANAGEMENT.has(pathname);
  const plugins = !management;
  const isFirst = state.shown === null;
  state.shown = pathname;
  clearToast();
  closeDialog();
  $("plugins-view").hidden = !plugins;
  $("management-view").hidden = !management;
  if (!management) managementPages.close();
  if (!plugins) pluginPages.reset();
  for (const link of document.querySelectorAll("#site-nav a")) {
    if (link.pathname === (plugins ? "/controller" : pathname)) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  void (management ? managementPages : pluginPages).open(pathname);
  if (!isFirst) $("page-title")?.focus({ preventScroll: true });
}

function wireNavigation() {
  document.addEventListener("click", (event) => {
    const link = event.target.closest?.('a[href^="/controller"]');
    if (!link || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(link.href);
  });
  window.addEventListener("popstate", () => {
    // Following a link within a page also ends here.
    if (state.shown !== null && state.shown !== location.pathname) showPage();
  });
}

function renderSignedOut(problem = "") {
  closeEvents();
  state.shown = null;
  closeDialog();
  pluginPages.reset();
  managementPages.reset();
  $("site-nav").hidden = true;
  $("account-bar").hidden = true;
  $("plugins-view").hidden = true;
  $("management-view").hidden = true;
  $("signin-view").hidden = false;
  $("signin-progress").hidden = true;
  $("start-signin-btn").hidden = false;
  $("signin-error").textContent = problem;
  $("signin-error").hidden = problem === "";
  document.title = "Sign in — Kiroshi";
}

/** Sends the tab to the identity provider, or shows why it cannot go there. */
async function signIn() {
  renderSignedOut();
  $("signin-progress").hidden = false;
  $("start-signin-btn").hidden = true;
  const problem = await startSignIn();
  if (problem !== null) renderSignedOut(problem);
}

function renderWorkspace({ user }) {
  $("signin-view").hidden = true;
  $("site-nav").hidden = false;
  $("account-bar").hidden = false;
  $("account-name").textContent = user.name || user.email || user.subject;
  for (const link of document.querySelectorAll("#site-nav a")) link.hidden = !user.owner && OWNER_PAGES.has(link.pathname);
}

function closeEvents() {
  clearTimeout(state.eventsTimer);
  const socket = state.events;
  state.events = null;
  socket?.close();
}

/** Follows this user's `configuration`, `availability`, `plugins` and, for an owner, `servers` events, reconnecting after an interruption. */
function followEvents() {
  closeEvents();
  const session = state.session;
  const url = new URL("/ws", location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url);
  state.events = socket;
  const send = (message) => socket.send(JSON.stringify(message));
  socket.addEventListener("open", () => send({ type: "hello", apiVersion: "1.7", session }));
  socket.addEventListener("message", ({ data }) => {
    if (state.events !== socket) return;
    const message = JSON.parse(data);
    if (message.type === "welcome") {
      send({ type: "subscribe", subscriptionId: "agents", topic: "availability" });
      send({ type: "subscribe", subscriptionId: "plugins", topic: "plugins" });
      // Only service owners hear of server updates.
      if (state.latest.user.owner) send({ type: "subscribe", subscriptionId: "servers", topic: "servers" });
      send({ type: "subscribe", subscriptionId: "configuration", topic: "configuration" });
      if (state.shown !== "/controller/servers" && state.shown !== "/controller/activity") void managementPages.readAgents();
    }
    // Agents that ask to enroll, connect, leave or install a plugin announce themselves as availability events.
    else if (message.subscriptionId === "agents") {
      if (state.shown !== "/controller/servers" && state.shown !== "/controller/activity") void managementPages.readAgents();
      refreshShownPage();
    }
    else if (message.subscriptionId === "servers") {
      if (state.shown === "/controller/servers" || state.shown === "/controller/activity") refreshShownPage();
    }
    // Such as a newer version that the Controller found.
    else if (message.subscriptionId === "plugins") refreshShownPage();
    // A change can land before the subscription starts, so each start reads again too. An error means the
    // session ended: the read answers 401, which signs this page out.
    else if (message.type === "event" || message.type === "subscribed" || message.type === "error") reloadConfiguration();
  });
  socket.addEventListener("close", () => {
    if (state.events !== socket || !state.session) return;
    // The page says when the Controller does not answer, and reads again once it does.
    refreshShownPage();
    state.eventsTimer = setTimeout(followEvents, 5000);
  });
}

function refreshShownPage() {
  if (!$("plugins-view").hidden) void pluginPages.refresh();
  if (!$("management-view").hidden) void managementPages.refresh();
}

/** The newest read of the configuration. Only its answer is used; an older read resolves to the same result. */
let latestLoad = Promise.resolve(false);
let loadCount = 0;
/** Drops every read still running, such as when the session ends. */
function dropLoads() {
  loadCount += 1;
  latestLoad = Promise.resolve(false);
}

function loadConfiguration() {
  loadCount += 1;
  latestLoad = readConfiguration(loadCount);
  return latestLoad;
}

/** Reads after a change. A read that fails is repeated once the event socket reconnects. */
function reloadConfiguration() {
  loadConfiguration().catch(() => {});
}

async function readConfiguration(count) {
  let res;
  try {
    res = await api("configuration");
  } catch (error) {
    if (count === loadCount) throw error;
  }
  if (count !== loadCount) return latestLoad;
  if (res.status === 401) {
    dropLoads();
    state.session = "";
    sessionStorage.removeItem(SESSION_KEY);
    // A page that was just opened signs in by itself. One in use stays where it is until the person asks.
    if (state.latest === null) await signIn();
    else renderSignedOut("Your session ended. Sign in again.");
    return false;
  }
  if (!res.ok) {
    showToast(res.body?.error?.message || "Failed to load configuration.", true);
    return false;
  }
  state.latest = res.body;
  renderWorkspace(state.latest);
  if (state.events === null) followEvents();
  if (state.shown === null) showPage();
  else if (!state.latest.user.owner && OWNER_PAGES.has(state.shown)) showPage();
  else refreshShownPage();
  return true;
}

async function signOut() {
  const btn = $("sign-out-btn");
  btn.disabled = true;
  try {
    if (state.session) {
      await api("auth/sign-out", { method: "POST" });
    }
  } finally {
    btn.disabled = false;
    dropLoads();
    state.session = "";
    state.latest = null;
    sessionStorage.removeItem(SESSION_KEY);
    renderSignedOut();
    showToast("Signed out of Kiroshi.");
    $("signin-heading").focus();
  }
}

function wireEvents() {
  wireNavigation();
  $("toast-dismiss").addEventListener("click", clearToast);
  $("start-signin-btn").addEventListener("click", signIn);
  $("sign-out-btn").addEventListener("click", signOut);
}

async function init() {
  wireEvents();
  if (!state.session) await signIn();
  else if (!(await loadConfiguration().catch(() => false)) && state.session) renderSignedOut();
}

void init();
