// The Controller's page: its session, which part of it an address shows, and the **Advanced** sections about
// configuration. `plugin-pages.js` holds the pages about plugins and `policy-ui.js` the other sections.
// Uses bearer sessions stored in sessionStorage (never cookies) and same-origin /api/* routes.
import { createPluginPages } from "./plugin-pages.js";
import { createManagementPages, ownerSections } from "./management-pages.js";
import { createPolicyUi } from "./policy-ui.js";
import { SESSION_KEY, startSignIn } from "./sign-in.js";

const state = {
  session: sessionStorage.getItem(SESSION_KEY) || "",
  data: null,
  // The newest configuration the Controller answered, whole: `data` can keep an older personal part for a draft.
  latest: null,
  personalDraft: [],
  personalDirty: false,
  personalDraftVersion: 0,
  personalDraftResetVersion: 0,
  editingLayer: null,
  busy: false,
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

const policyUi = createPolicyUi({
  $,
  api,
  showToast,
  getUser: () => state.data?.user ?? null,
});

async function pageApi(path, options = {}) {
  const { session } = state;
  const answer = await api(path, { ...options, headers: { "Kiroshi-Api-Version": "1.3" } });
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

const ADVANCED = /^\/controller\/advanced(?:\/([a-z]+))?$/u;
const MANAGEMENT = new Set(["/controller/servers", "/controller/people", "/controller/activity", "/controller/advanced"]);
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
  const requested = ADVANCED.exec(pathname)?.[1];
  if (requested && (!document.getElementById(`tab-${requested}`) || (!owner && ownerSections.has(requested)))) {
    pathname = "/controller/advanced";
    history.replaceState(null, "", pathname);
  }
  const section = ADVANCED.exec(pathname);
  const management = MANAGEMENT.has(pathname);
  const plugins = !management && !section;
  const isFirst = state.shown === null;
  state.shown = pathname;
  clearToast();
  closeDialog();
  $("plugins-view").hidden = !plugins;
  $("management-view").hidden = !management;
  $("workspace-view").hidden = !section?.[1];
  if (!management) managementPages.close();
  if (!plugins) pluginPages.reset();
  for (const link of document.querySelectorAll("#site-nav a")) {
    if (link.pathname === (plugins ? "/controller" : section ? "/controller/advanced" : pathname)) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  if (management || plugins) {
    void (management ? managementPages : pluginPages).open(pathname);
    // The page that opens first leaves the focus where the browser puts it.
    if (!isFirst) $("page-title")?.focus({ preventScroll: true });
    return;
  }
  selectTab(`tab-${section[1]}`);
  if (isFirst) return;
  void policyUi.loadAll();
  $("workspace-heading").focus({ preventScroll: true });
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

function formatSource(source) {
  if (!source) return "—";
  const kindLabel = source.layerKind === "base" ? `Team base · rev ${source.revision}` : `${source.layerName} · personal rev ${source.revision}`;
  return kindLabel;
}

function renderConflictList(listEl, conflicts) {
  listEl.replaceChildren();
  for (const conflict of conflicts) {
    const li = document.createElement("li");
    const parts = [
      `[${conflict.code}]`,
      `Layer "${conflict.layerName}" (${conflict.layerId})`,
      conflict.pluginId ? `plugin "${conflict.pluginId}"` : null,
      conflict.setting ? `setting "${conflict.setting}"` : null,
      conflict.relatedLayerName && conflict.relatedSetting
        ? `vs "${conflict.relatedSetting}" from "${conflict.relatedLayerName}"`
        : null,
    ].filter(Boolean);
    const strong = document.createElement("strong");
    strong.textContent = `${parts.join(" · ")}: `;
    li.append(strong, document.createTextNode(conflict.message));
    listEl.append(li);
  }
}

function selectTab(tabId, moveFocus = false) {
  const tabs = [...document.querySelectorAll("#section-tablist [role='tab']")];
  for (const tab of tabs) {
    const selected = tab.id === tabId;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
    const panel = $(tab.dataset.panel);
    if (panel) panel.hidden = !selected;
    if (selected && moveFocus) tab.focus();
  }
  const activeTab = $(tabId);
  if (activeTab) {
    const title = activeTab.textContent.trim();
    $("workspace-heading").textContent = title;
    document.title = `${title} — Kiroshi`;
  }
}

/** Selects a section because the person did, and keeps it in the address. */
function chooseTab(tab, moveFocus) {
  selectTab(tab.id, moveFocus);
  state.shown = `/controller/advanced/${tab.id.slice("tab-".length)}`;
  history.replaceState(null, "", state.shown);
}

function wireTabs() {
  const tablist = $("section-tablist");
  tablist.addEventListener("click", (event) => {
    const tab = event.target.closest("[role='tab']");
    if (tab) chooseTab(tab, false);
  });
  tablist.addEventListener("keydown", (event) => {
    const tabs = [...tablist.querySelectorAll("[role='tab']:not([hidden])")];
    const current = document.activeElement?.closest?.("[role='tab']");
    if (!current) return;
    const index = tabs.indexOf(current);
    if (index === -1) return;
    let nextIndex = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabs.length - 1;
    if (nextIndex !== null) {
      event.preventDefault();
      chooseTab(tabs[nextIndex], true);
    }
  });
}

/** Shows the **Sign in** button, with why the person has to press it when there is something to say. */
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
  $("workspace-view").hidden = true;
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

function renderEffective() {
  const { effective } = state.data;
  const plugins = Object.values(effective.plugins);
  $("effective-empty").hidden = plugins.length > 0;
  $("effective-table-wrap").hidden = plugins.length === 0;
  const tbody = $("effective-tbody");
  tbody.replaceChildren();

  for (const plugin of plugins) {
    const tr = document.createElement("tr");

    const th = document.createElement("th");
    th.scope = "row";
    const idCode = document.createElement("code");
    idCode.textContent = plugin.pluginId;
    th.append(idCode);
    tr.append(th);

    const enabledTd = document.createElement("td");
    enabledTd.dataset.label = "Enabled & Source";
    const enabledStack = document.createElement("div");
    enabledStack.className = "stack-sm";
    const statusBadge = document.createElement("span");
    statusBadge.className = plugin.enabled ? "badge badge-success" : "badge badge-neutral";
    statusBadge.textContent = plugin.enabled ? "Enabled (true)" : "Disabled (false)";
    const enabledProv = document.createElement("span");
    enabledProv.className = "provenance-chip";
    enabledProv.textContent = formatSource(plugin.provenance.enabled);
    enabledStack.append(statusBadge, enabledProv);
    enabledTd.append(enabledStack);
    tr.append(enabledTd);

    const settingsTd = document.createElement("td");
    settingsTd.dataset.label = "Effective Settings & Provenance";
    const entries = Object.entries(plugin.settings);
    if (entries.length === 0) {
      const dash = document.createElement("span");
      dash.className = "muted";
      dash.textContent = "—";
      settingsTd.append(dash);
    } else {
      const list = document.createElement("div");
      list.className = "settings-dl";
      for (const [key, value] of entries) {
        const row = document.createElement("div");
        row.className = "setting-row";
        const keySpan = document.createElement("span");
        keySpan.className = "setting-key";
        keySpan.textContent = `${key}:`;
        const valSpan = document.createElement("span");
        valSpan.className = "setting-val";
        valSpan.textContent = JSON.stringify(value);
        const provSpan = document.createElement("span");
        provSpan.className = "provenance-chip";
        provSpan.textContent = formatSource(plugin.provenance.settings[key]);
        row.append(keySpan, valSpan, provSpan);
        list.append(row);
      }
      settingsTd.append(list);
    }
    tr.append(settingsTd);

    const grantsTd = document.createElement("td");
    grantsTd.dataset.label = "Grants & Placement";
    const grantsStack = document.createElement("div");
    grantsStack.className = "stack-sm";
    const grantBadge = document.createElement("span");
    grantBadge.className = "badge badge-neutral";
    grantBadge.textContent = plugin.grants.length === 0 ? "Grants: none (enabling grants none)" : `Grants: ${plugin.grants.join(", ")}`;
    const targetBadge = document.createElement("span");
    targetBadge.className = "badge badge-neutral";
    targetBadge.textContent = plugin.assignedTargets.length === 0 ? "Targets: none (managed by policies)" : `Targets: ${plugin.assignedTargets.join(", ")}`;
    grantsStack.append(grantBadge, targetBadge);
    grantsTd.append(grantsStack);
    tr.append(grantsTd);

    tbody.append(tr);
  }
}

function setPersonalDraft(layers, dirty = true) {
  state.personalDraft = layers;
  state.personalDirty = dirty;
  state.personalDraftVersion += 1;
  if (!dirty) state.personalDraftResetVersion += 1;
}

function renderPersonalLayers() {
  const list = $("personal-layers-list");
  list.replaceChildren();
  $("personal-layers-empty").hidden = state.personalDraft.length > 0;
  $("personal-dirty-note").hidden = !state.personalDirty;

  state.personalDraft.forEach((layer, index) => {
    const li = document.createElement("li");
    li.className = "layer-item";
    li.dataset.layerId = layer.id;

    const meta = document.createElement("div");
    meta.className = "layer-meta";
    const titleLine = document.createElement("div");
    titleLine.className = "layer-title-line";
    const order = document.createElement("span");
    order.className = "layer-order";
    order.textContent = `#${index + 1}`;
    const name = document.createElement("strong");
    name.textContent = layer.name;
    const idBadge = document.createElement("code");
    idBadge.textContent = layer.id;
    titleLine.append(order, name, idBadge);

    const pluginIds = Object.keys(layer.plugins ?? {});
    const summary = document.createElement("div");
    summary.className = "muted";
    summary.textContent =
      pluginIds.length === 0
        ? "No plugin declarations"
        : pluginIds
            .map((pid) => {
              const entry = layer.plugins[pid];
              const settingKeys = Object.keys(entry?.settings ?? {});
              const stateText = typeof entry?.enabled === "boolean" ? (entry.enabled ? "enabled" : "disabled") : "missing enabled";
              return `${pid} (${stateText}${settingKeys.length ? `; ${settingKeys.join(", ")}` : ""})`;
            })
            .join(" · ");
    meta.append(titleLine, summary);

    const actions = document.createElement("div");
    actions.className = "action-row";

    const upBtn = document.createElement("button");
    upBtn.type = "button";
    upBtn.className = "btn btn-secondary";
    upBtn.textContent = "Move up";
    upBtn.setAttribute("aria-label", `Move layer ${layer.name} up`);
    upBtn.disabled = index === 0;
    upBtn.addEventListener("click", () => {
      const next = [...state.personalDraft];
      [next[index - 1], next[index]] = [next[index], next[index - 1]];
      setPersonalDraft(next, true);
      renderPersonalLayers();
    });

    const downBtn = document.createElement("button");
    downBtn.type = "button";
    downBtn.className = "btn btn-secondary";
    downBtn.textContent = "Move down";
    downBtn.setAttribute("aria-label", `Move layer ${layer.name} down`);
    downBtn.disabled = index === state.personalDraft.length - 1;
    downBtn.addEventListener("click", () => {
      const next = [...state.personalDraft];
      [next[index + 1], next[index]] = [next[index], next[index + 1]];
      setPersonalDraft(next, true);
      renderPersonalLayers();
    });

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "btn btn-secondary";
    editBtn.textContent = "Edit";
    editBtn.setAttribute("aria-label", `Edit layer ${layer.name}`);
    editBtn.addEventListener("click", () => openPersonalEditor(layer));

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn btn-danger";
    delBtn.textContent = "Remove";
    delBtn.setAttribute("aria-label", `Remove layer ${layer.name}`);
    delBtn.addEventListener("click", () => {
      setPersonalDraft(
        state.personalDraft.filter((candidate) => candidate !== layer),
        true,
      );
      if (state.editingLayer === layer) closePersonalEditor();
      renderPersonalLayers();
    });

    actions.append(upBtn, downBtn, editBtn, delBtn);
    li.append(meta, actions);
    list.append(li);
  });
  syncPersonalEditorHeading();
}

function syncPersonalEditorHeading() {
  const form = $("personal-layer-editor");
  if (!form || form.hidden) return;
  if (state.editingLayer === null) {
    $("personal-editor-heading").textContent = "Add personal layer";
    return;
  }
  const index = state.personalDraft.indexOf(state.editingLayer);
  if (index === -1) {
    closePersonalEditor();
    return;
  }
  $("personal-editor-heading").textContent = `Edit personal layer #${index + 1}`;
}

function openPersonalEditor(layer = null) {
  state.editingLayer = layer;
  const form = $("personal-layer-editor");
  const isNew = layer === null;
  if (isNew) {
    $("personal-layer-id").value = "";
    $("personal-layer-name").value = "";
    $("personal-layer-plugins").value = JSON.stringify(
      {
        "example.notes": {
          enabled: true,
          settings: {},
        },
      },
      null,
      2,
    );
  } else {
    $("personal-layer-id").value = layer.id;
    $("personal-layer-name").value = layer.name;
    $("personal-layer-plugins").value = JSON.stringify(layer.plugins, null, 2);
  }
  form.hidden = false;
  syncPersonalEditorHeading();
  $("personal-layer-id").focus();
}

function closePersonalEditor() {
  state.editingLayer = null;
  $("personal-layer-editor").hidden = true;
}

function renderBaseTab(populateFields = false) {
  const { user, base } = state.data;
  const badge = $("base-owner-badge");
  if (user.owner) {
    badge.className = "badge badge-info";
    badge.textContent = "Service owner controls";
    $("base-readonly-view").hidden = true;
    $("base-owner-form").hidden = false;
    if (populateFields) {
      $("base-expected-rev").value = String(base.latest.revision);
      $("base-summary").value = "";
      $("base-layer-json").value = JSON.stringify(base.latest.layer, null, 2);
      $("base-schemas-json").value = JSON.stringify(base.latest.schemas, null, 2);
    }
  } else {
    badge.className = "badge badge-neutral";
    badge.textContent = "Read-only (Member)";
    $("base-owner-form").hidden = true;
    $("base-readonly-view").hidden = false;
    $("base-ro-rev").textContent = `rev ${base.latest.revision}`;
    $("base-ro-summary").textContent = base.latest.summary || "—";
    $("base-ro-json").textContent = JSON.stringify({ layer: base.latest.layer, schemas: base.latest.schemas }, null, 2);
  }
}

function renderHistory() {
  const { base, session } = state.data;
  const tbody = $("history-tbody");
  tbody.replaceChildren();
  for (const item of base.history) {
    const tr = document.createElement("tr");

    const revTh = document.createElement("th");
    revTh.scope = "row";
    revTh.textContent = `rev ${item.revision}`;
    tr.append(revTh);

    const statusTd = document.createElement("td");
    statusTd.dataset.label = "Status";
    const statusBadge = document.createElement("span");
    if (item.revision === session.activeBaseRevision) {
      statusBadge.className = "badge badge-success";
      statusBadge.textContent = "Active in session";
    } else if (session.rolledBack && item.revision === session.targetBaseRevision) {
      statusBadge.className = "badge badge-error";
      statusBadge.textContent = "Rolled back (conflict)";
    } else {
      statusBadge.className = "badge badge-neutral";
      statusBadge.textContent = "Historical";
    }
    statusTd.append(statusBadge);
    tr.append(statusTd);

    const sumTd = document.createElement("td");
    sumTd.dataset.label = "Summary";
    sumTd.textContent = item.summary || "—";
    tr.append(sumTd);

    const pubTd = document.createElement("td");
    pubTd.dataset.label = "Published by";
    pubTd.textContent = item.publishedBy ? item.publishedBy.name || item.publishedBy.email || item.publishedBy.subject : "—";
    tr.append(pubTd);

    const timeTd = document.createElement("td");
    timeTd.dataset.label = "Published at (UTC)";
    timeTd.textContent = item.publishedAt ?? "—";
    tr.append(timeTd);

    const countTd = document.createElement("td");
    countTd.dataset.label = "Plugins";
    countTd.textContent = String(item.pluginCount);
    tr.append(countTd);

    tbody.append(tr);
  }
}

function renderWorkspace({ populatePersonal = false, populateBase = false, keepPersonalDraft = false } = {}) {
  const { user, session, personal, conflicts } = state.data;
  $("signin-view").hidden = true;
  $("site-nav").hidden = false;
  $("account-bar").hidden = false;
  $("account-name").textContent = user.name || user.email || user.subject;
  for (const link of document.querySelectorAll("#site-nav a")) link.hidden = !user.owner && OWNER_PAGES.has(link.pathname);
  for (const section of ownerSections) $(`tab-${section}`).hidden = !user.owner;
  $("account-role").textContent = user.owner ? "Service owner" : "Member";
  $("account-role").className = user.owner ? "badge badge-info" : "badge badge-neutral";

  $("stat-active-base").textContent = `rev ${session.activeBaseRevision}`;
  $("stat-latest-base").textContent = `rev ${session.latestBaseRevision}`;
  $("stat-personal-rev").textContent = `rev ${personal.revision}`;
  $("stat-conflicts").textContent = String(conflicts.length);

  // Rollback banner: target base revision failed combined validation with personal layers.
  const rollbackBanner = $("rollback-banner");
  const rollbackList = $("rollback-conflicts-list");
  if (session.rolledBack) {
    rollbackBanner.hidden = false;
    $("rollback-text").textContent =
      `Team base revision ${session.targetBaseRevision} conflicts with your personal layers. Your last valid revision (base rev ${session.activeBaseRevision}) remains active until you resolve the conflict(s) below:`;
    renderConflictList(rollbackList, conflicts);
  } else {
    rollbackBanner.hidden = true;
    $("rollback-text").textContent = "";
    rollbackList.replaceChildren();
  }

  if (populatePersonal || !(state.personalDirty || keepPersonalDraft)) {
    setPersonalDraft(structuredClone(personal.layers), false);
    closePersonalEditor();
  }

  renderEffective();
  renderPersonalLayers();
  renderBaseTab(populateBase);
  renderHistory();
}

function closeEvents() {
  clearTimeout(state.eventsTimer);
  const socket = state.events;
  state.events = null;
  socket?.close();
}

/** Follows this user's `configuration`, `availability` and `plugins` events, reconnecting after an interruption. */
function followEvents() {
  closeEvents();
  const session = state.session;
  const url = new URL("/ws", location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url);
  state.events = socket;
  const send = (message) => socket.send(JSON.stringify(message));
  socket.addEventListener("open", () => send({ type: "hello", apiVersion: "1.3", session }));
  socket.addEventListener("message", ({ data }) => {
    if (state.events !== socket) return;
    const message = JSON.parse(data);
    if (message.type === "welcome") {
      send({ type: "subscribe", subscriptionId: "agents", topic: "availability" });
      send({ type: "subscribe", subscriptionId: "plugins", topic: "plugins" });
      send({ type: "subscribe", subscriptionId: "configuration", topic: "configuration" });
      if (state.shown !== "/controller/servers" && state.shown !== "/controller/activity") void managementPages.readAgents();
    }
    // Agents that ask to enroll, connect, leave or install a plugin announce themselves as availability events.
    else if (message.subscriptionId === "agents") {
      if (!$("workspace-view").hidden) policyUi.refreshAgents().catch(() => {});
      if (state.shown !== "/controller/servers" && state.shown !== "/controller/activity") void managementPages.readAgents();
      refreshShownPage();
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
/** Whether the next answer also refills the editors: asked for by a read that a newer one replaced. */
let populatePersonalNext = false;
let populateBaseNext = false;

/** Drops every read still running, such as when the session ends. */
function dropLoads() {
  loadCount += 1;
  latestLoad = Promise.resolve(false);
  populatePersonalNext = false;
  populateBaseNext = false;
}

/** Reads the configuration and shows it. Resolves to whether the page has a configuration to show. */
function loadConfiguration(populateEditors = false) {
  const populatePersonal = typeof populateEditors === "boolean" ? populateEditors : Boolean(populateEditors.populatePersonal);
  const populateBase = typeof populateEditors === "boolean" ? populateEditors : Boolean(populateEditors.populateBase);
  loadCount += 1;
  populatePersonalNext ||= populatePersonal;
  populateBaseNext ||= populateBase;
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
    if (state.data === null) await signIn();
    else renderSignedOut("Your session ended. Sign in again.");
    return false;
  }
  if (!res.ok) {
    showToast(res.body?.error?.message || "Failed to load configuration.", true);
    return false;
  }
  const populatePersonal = populatePersonalNext;
  const populateBase = populateBaseNext;
  populatePersonalNext = false;
  populateBaseNext = false;
  // A personal draft in progress keeps the revision it started from, so saving it reports the conflict
  // instead of overwriting a change made elsewhere.
  const editing = !populatePersonal && state.data !== null && (state.personalDirty || !$("personal-layer-editor").hidden);
  state.latest = res.body;
  state.data = editing ? { ...res.body, personal: state.data.personal } : res.body;
  renderWorkspace({ populatePersonal, populateBase, keepPersonalDraft: editing });
  if (state.events === null) followEvents();
  if (state.shown === null) showPage();
  else if (!state.latest.user.owner && (OWNER_PAGES.has(state.shown) || ownerSections.has(ADVANCED.exec(state.shown)?.[1]))) showPage();
  else refreshShownPage();
  if (populatePersonal) await policyUi.loadAll();
  return true;
}

/**
 * Shows a save's answer, unless a read already showed its revision or a later one, then reads again
 * for a change that neither holds. Revisions only ever rise.
 */
function showSaved(configuration, { populateBase = false, keepPersonalDraft = false, personalBase = null } = {}) {
  const { latest } = state;
  const isNewer = latest === null || configuration.personal.revision > latest.personal.revision || configuration.base.latest.revision > latest.base.latest.revision;
  if (isNewer) state.latest = configuration;
  if (keepPersonalDraft) {
    const currentPersonal = state.data?.personal ?? null;
    const nextPersonal =
      personalBase && (currentPersonal === null || personalBase.revision > currentPersonal.revision)
        ? personalBase
        : (currentPersonal ?? state.latest.personal);
    state.data = { ...state.latest, personal: nextPersonal };
  } else {
    state.data = state.latest;
  }
  renderWorkspace({ populateBase, keepPersonalDraft });
  reloadConfiguration();
}

/** Ends a personal draft without saving it: the page shows the newest configuration, which the draft held back. */
function dropPersonalDraft() {
  state.personalDirty = false;
  state.data = state.latest;
  renderWorkspace();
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
    state.data = null;
    state.latest = null;
    setPersonalDraft([], false);
    closePersonalEditor();
    policyUi.reset();
    sessionStorage.removeItem(SESSION_KEY);
    renderSignedOut();
    showToast("Signed out of Kiroshi.");
    $("signin-heading").focus();
  }
}

function wireEvents() {
  wireNavigation();
  wireTabs();
  policyUi.wire();
  $("toast-dismiss").addEventListener("click", clearToast);
  $("start-signin-btn").addEventListener("click", signIn);
  $("sign-out-btn").addEventListener("click", signOut);
  $("goto-personal-btn").addEventListener("click", () => chooseTab($("tab-personal"), true));
  $("refresh-btn").addEventListener("click", async () => {
    const ok = await loadConfiguration(true);
    if (ok) showToast("Reloaded latest configuration.");
  });

  // Personal layers controls
  $("personal-add-layer-btn").addEventListener("click", () => openPersonalEditor(null));
  $("personal-editor-cancel").addEventListener("click", () => {
    closePersonalEditor();
    if (!state.personalDirty) dropPersonalDraft();
  });
  $("personal-load-example-btn").addEventListener("click", () => {
    setPersonalDraft(structuredClone(state.data.examples.personalLayers), true);
    closePersonalEditor();
    $("personal-error-box").hidden = true;
    renderPersonalLayers();
    showToast("Loaded synthetic personal layers into draft. Choose Save personal layers to apply.");
  });
  $("personal-reset-btn").addEventListener("click", () => {
    $("personal-error-box").hidden = true;
    dropPersonalDraft();
    showToast("Discarded unsaved personal draft.");
  });

  $("personal-layer-editor").addEventListener("submit", (event) => {
    event.preventDefault();
    const id = $("personal-layer-id").value.trim();
    const name = $("personal-layer-name").value.trim();
    let plugins;
    try {
      plugins = JSON.parse($("personal-layer-plugins").value);
    } catch {
      $("personal-error-box").hidden = false;
      $("personal-error-title").textContent = "Invalid JSON in plugin declarations";
      $("personal-error-message").textContent = "Fix the JSON syntax in Plugin declarations before applying the layer.";
      $("personal-error-conflicts").replaceChildren();
      $("personal-layer-plugins").focus();
      return;
    }
    const layer = { id, name, plugins };
    if (state.editingLayer === null) {
      setPersonalDraft([...state.personalDraft, layer], true);
    } else {
      const targetIndex = state.personalDraft.indexOf(state.editingLayer);
      if (targetIndex === -1) {
        closePersonalEditor();
        renderPersonalLayers();
        return;
      }
      const next = [...state.personalDraft];
      next[targetIndex] = layer;
      setPersonalDraft(next, true);
    }
    $("personal-error-box").hidden = true;
    closePersonalEditor();
    renderPersonalLayers();
  });

  $("personal-preview-btn").addEventListener("click", async () => {
    const res = await api("configuration/preview", {
      method: "POST",
      body: { kind: "personal", layers: state.personalDraft },
    });
    if (!res.ok) {
      showToast(res.body?.error?.message || "Validation preview failed.", true);
      return;
    }
    if (res.body.valid) {
      $("personal-error-box").hidden = true;
      showToast("Personal layer draft is valid with the latest base revision.");
    } else {
      $("personal-error-box").hidden = false;
      $("personal-error-title").textContent = "Draft has validation conflicts";
      $("personal-error-message").textContent = "Resolve the conflicts below before saving.";
      renderConflictList($("personal-error-conflicts"), res.body.conflicts);
    }
  });

  $("personal-save-btn").addEventListener("click", async () => {
    const btn = $("personal-save-btn");
    if (btn.disabled) return;
    btn.disabled = true;
    const { session } = state;
    const sentDraftVersion = state.personalDraftVersion;
    const sentResetVersion = state.personalDraftResetVersion;
    try {
      const res = await api("configuration/personal", {
        method: "PUT",
        body: {
          expectedRevision: state.data.personal.revision,
          layers: state.personalDraft,
        },
      });
      if (state.session !== session) return;
      if (!res.ok) {
        const err = res.body?.error ?? {};
        $("personal-error-box").hidden = false;
        $("personal-error-title").textContent =
          err.code === "revision_conflict" ? "Personal revision conflict" : "Personal layer update rejected (last valid revision kept)";
        $("personal-error-message").textContent =
          err.keptRevision !== undefined
            ? `${err.message} Kept personal revision ${err.keptRevision}.`
            : err.message || "Update failed.";
        renderConflictList($("personal-error-conflicts"), err.conflicts ?? []);
        showToast("Personal layers were not saved; last valid revision kept.", true);
        return;
      }
      $("personal-error-box").hidden = true;
      const draftChanged = state.personalDirty && state.personalDraftVersion !== sentDraftVersion;
      const editorOpen = !$("personal-layer-editor").hidden;
      const keepPersonalDraft = draftChanged || editorOpen;
      const canRebasePersonal = state.personalDraftResetVersion === sentResetVersion;
      state.personalDirty = draftChanged;
      showSaved(res.body.configuration, {
        keepPersonalDraft,
        personalBase: canRebasePersonal ? res.body.configuration.personal : null,
      });
      const savedRev = res.body.configuration.personal.revision;
      if (draftChanged) {
        showToast(`Saved earlier personal layers (rev ${savedRev}). Newer draft edits are still unsaved.`);
      } else if (editorOpen) {
        showToast(`Saved personal layers (rev ${savedRev}). Unapplied edits in the open layer editor were kept.`);
      } else {
        showToast(`Saved personal layers (rev ${savedRev}). Changes applied immediately.`);
      }
    } finally {
      btn.disabled = false;
    }
  });

  // Owner Team Base controls
  $("base-load-v1-btn").addEventListener("click", () => {
    const ex = state.data.examples;
    $("base-summary").value = ex.baseV1.summary;
    $("base-layer-json").value = JSON.stringify(ex.baseV1.layer, null, 2);
    $("base-schemas-json").value = JSON.stringify(ex.schemas, null, 2);
    $("base-error-box").hidden = true;
    showToast("Loaded synthetic Team Base v1 into editor.");
  });

  $("base-load-v2-btn").addEventListener("click", () => {
    const ex = state.data.examples;
    $("base-summary").value = ex.baseV2Tightened.summary;
    $("base-layer-json").value = JSON.stringify(ex.baseV2Tightened.layer, null, 2);
    $("base-schemas-json").value = JSON.stringify(ex.schemas, null, 2);
    $("base-error-box").hidden = true;
    showToast("Loaded synthetic Tightened Base v2 into editor.");
  });

  $("base-reload-latest-btn").addEventListener("click", async () => {
    $("base-error-box").hidden = true;
    if (await loadConfiguration({ populateBase: true })) {
      showToast(`Reloaded latest base revision (rev ${state.data.base.latest.revision}).`);
    }
  });

  const parseBaseForm = () => {
    const expectedRevision = Number($("base-expected-rev").value);
    const summary = $("base-summary").value.trim();
    const layer = JSON.parse($("base-layer-json").value);
    const schemasText = $("base-schemas-json").value.trim();
    const schemas = schemasText ? JSON.parse(schemasText) : undefined;
    return { expectedRevision, summary, layer, ...(schemas !== undefined ? { schemas } : {}) };
  };

  $("base-preview-btn").addEventListener("click", async () => {
    let parsed;
    try {
      parsed = parseBaseForm();
    } catch {
      $("base-error-box").hidden = false;
      $("base-error-title").textContent = "Invalid JSON in base editor";
      $("base-error-message").textContent = "Check the Base layer JSON and Schemas JSON syntax.";
      $("base-error-conflicts").replaceChildren();
      return;
    }
    const res = await api("configuration/preview", {
      method: "POST",
      body: { kind: "base", layer: parsed.layer, schemas: parsed.schemas },
    });
    if (!res.ok) {
      showToast(res.body?.error?.message || "Base preview failed.", true);
      return;
    }
    if (res.body.valid) {
      $("base-error-box").hidden = true;
      showToast("Base configuration draft is valid.");
    } else {
      $("base-error-box").hidden = false;
      $("base-error-title").textContent = "Base draft has validation errors";
      $("base-error-message").textContent = "Fix the errors below before publishing.";
      $("base-reload-latest-btn").hidden = true;
      renderConflictList($("base-error-conflicts"), res.body.conflicts);
    }
  });

  $("base-owner-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const btn = $("base-publish-btn");
    if (btn.disabled) return;
    let parsed;
    try {
      parsed = parseBaseForm();
    } catch {
      $("base-error-box").hidden = false;
      $("base-error-title").textContent = "Invalid JSON in base editor";
      $("base-error-message").textContent = "Check the Base layer JSON and Schemas JSON syntax before publishing.";
      $("base-error-conflicts").replaceChildren();
      $("base-layer-json").focus();
      return;
    }
    btn.disabled = true;
    const { session } = state;
    const sentBaseForm = {
      expectedRevision: $("base-expected-rev").value,
      summary: $("base-summary").value,
      layerJson: $("base-layer-json").value,
      schemasJson: $("base-schemas-json").value,
    };
    try {
      const res = await api("configuration/base", { method: "POST", body: parsed });
      if (state.session !== session) return;
      if (!res.ok) {
        const err = res.body?.error ?? {};
        $("base-error-box").hidden = false;
        $("base-error-title").textContent =
          err.code === "revision_conflict"
            ? "Base revision conflict"
            : "Base publication rejected (last valid revision kept)";
        $("base-error-message").textContent =
          err.keptRevision !== undefined
            ? `${err.message} Kept base revision ${err.keptRevision}.`
            : err.message || "Base publication failed.";
        $("base-reload-latest-btn").hidden = err.code !== "revision_conflict";
        renderConflictList($("base-error-conflicts"), err.conflicts ?? []);
        showToast("Base publication rejected; last valid revision kept.", true);
        return;
      }
      $("base-error-box").hidden = true;
      const baseChanged =
        $("base-expected-rev").value !== sentBaseForm.expectedRevision ||
        $("base-summary").value !== sentBaseForm.summary ||
        $("base-layer-json").value !== sentBaseForm.layerJson ||
        $("base-schemas-json").value !== sentBaseForm.schemasJson;
      const keepPersonalDraft = state.personalDirty || !$("personal-layer-editor").hidden;
      showSaved(res.body.configuration, {
        populateBase: !baseChanged,
        keepPersonalDraft,
      });
      if (baseChanged && $("base-expected-rev").value === sentBaseForm.expectedRevision) {
        $("base-expected-rev").value = String(res.body.published.revision);
      }
      if (baseChanged) {
        showToast(`Published team base revision ${res.body.published.revision}. Newer edits in the Team Base editor were kept.`);
      } else {
        showToast(`Published team base revision ${res.body.published.revision}. It applies to everyone now.`);
      }
    } finally {
      btn.disabled = false;
    }
  });
}

async function init() {
  wireEvents();
  if (!state.session) await signIn();
  else if (!(await loadConfiguration(true).catch(() => false)) && state.session) renderSignedOut();
}

void init();
