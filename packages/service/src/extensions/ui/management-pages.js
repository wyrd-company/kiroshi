// The Controller's Servers, People, Activity and Advanced pages.
import { ask, box, h, heading, icon, readable, tone } from "./dom.js";
import { ago, codeCanRead, counted, listed, nameOf, placeName, placeState } from "./words.js";

const personName = (user) => user.name || user.email || user.subject;
const clock = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const time = (at, text = clock.format(new Date(at))) => h("time", { datetime: at, title: clock.format(new Date(at)) }, text);
const muted = (text) => h("p", { class: "muted" }, text);
const mark = (symbol) => h("span", { class: "mark", "aria-hidden": true }, icon(symbol));
const empty = (title, text) => h("div", { class: "panel empty" }, h("h2", {}, title), h("p", {}, text));
const list = (items) => h("ul", { class: "list" }, items);

const advanced = [
  ["base", "Team settings as a file", "Review the settings that apply to everyone."],
  ["agents", "Groups of servers", "Tag servers and manage their connections, including ended sessions."],
  ["personal", "My layers", "Keep several sets of your own settings and choose their order."],
  ["effective", "Why a setting has its value", "See where each of your settings comes from."],
  ["history", "Team settings history", "See previous versions of the team settings."],
  ["plugins", "Plugin packages", "Install or upgrade a plugin from a package."],
  ["policies", "Policies & Bindings", "Choose which plugins run on each group of servers."],
  ["assignment", "Where plugins are assigned", "See what runs on each server and why."],
];
export const ownerSections = new Set(["plugins", "policies"]);

const actionLabels = {
  "plugin.add": "Added",
  "plugin.update": "Updated",
  "plugin.trust": "Trusted",
  "plugin.pin": "Changed the version of",
  "plugin.revoke_trust": "Stopped trusting",
  "plugin.remove": "Removed",
  "placement.confirm": "Allowed",
  "agent.approve": "Approved",
  "agent.reject": "Rejected",
  "agent.revoke": "Revoked access for",
  "agent.identity": "Approved a new identity for",
  "agent.tags": "Changed the tags for",
  "policy.put": "Changed a group of plugins",
  "policy.delete": "Removed a group of plugins",
  "binding.create": "Assigned plugins to a place",
  "binding.remove": "Removed a plugin assignment",
  "reach.confirm": "Allowed code to read data",
  "team.settings": "Changed team settings",
};

const replacementWarning = (name) => `This replaces ${name} and ends its existing pairings.`;
const fingerprintHelp = () => h("p", {}, "To print the fingerprint again, run ", h("code", {}, "kiroshi fingerprint"), " on the server. Add ", h("code", {}, "--state <dir>"), " if the Agent was started with it.");

function serverSetup(firstServer) {
  const steps = [
    h("p", {}, "Start a Kiroshi Agent beside the T3 Code server. Use that server’s local URL if it differs from the one below."),
    h("div", { class: "code-box" }, h("code", {}, `kiroshi agent --agent-controller ${location.origin} --agent-server http://127.0.0.1:3773`)),
    fingerprintHelp(),
  ];
  return firstServer
    ? h("section", { class: "panel server-setup" }, h("h2", {}, "No servers yet"), steps)
    : h("details", { class: "panel server-setup" }, h("summary", {}, "How to add a server"), steps);
}

export function createManagementPages({ page, api, configuration, showToast, showWaiting }) {
  let shown = null;
  let refreshNumber = 0;
  let agentsRead = 0;
  let pendingReview = null;

  const isOwner = () => configuration().user.owner;
  const request = async (path, options) => {
    try {
      return await api(path, options);
    } catch {
      return { ok: false };
    }
  };
  const change = (change) => request("v1/changes", { method: "POST", body: { change } });
  const retry = () => h("button", { type: "button", class: "btn", id: "management-retry", onclick: () => void refresh() }, "Try again");
  const rows = (...content) => h("div", { class: "stack" }, content);
  const pluginDetails = (plugins) => new Map(plugins.map((plugin) => [plugin.pluginId, plugin]));

  async function readAgents() {
    const read = ++agentsRead;
    const answer = await request("v1/agents", { headers: { "Kiroshi-Api-Version": "1.6" } });
    if (read === agentsRead) showWaiting(answer.ok && isOwner() ? answer.body.agents.filter(({ state }) => state === "pending").length : 0);
    return answer;
  }

  function describeExposure(entry, plugins, target, location = "") {
    const plugin = plugins.get(entry.pluginId);
    return h("li", {}, h("strong", {}, plugin ? nameOf(plugin) : entry.pluginId, " ", entry.version),
      location && h("p", {}, location),
      readable(codeCanRead({ hasFrontend: plugin?.version === entry.version && plugin.hasFrontend }, [{ target, reach: entry.reach }]),
        "Its code can read only what the plugin declares."));
  }

  async function review(agent) {
    const current = shown;
    const endpoint = `controller/agent-approval/${agent.agentId}`;
    pendingReview = agent.agentId;
    const triggerId = `approve-${agent.agentId}`;
    const button = document.getElementById(triggerId);
    button.setAttribute("aria-disabled", "true");
    button.textContent = "Opening review…";
    const answer = await request(endpoint);
    if (shown !== current) return;
    pendingReview = null;
    const opener = document.getElementById(triggerId);
    if (opener) {
      opener.removeAttribute("aria-disabled");
      opener.textContent = `Approve ${agent.name}`;
    }
    if (!answer.ok) return showToast("Kiroshi could not open the approval. Try again.", true);
    const { revision, fingerprint, replaces, exposure, plugins } = answer.body;
    const target = { kind: "agent", label: agent.name };
    ask({
      title: `Approve ${agent.name}?`,
      startAtTitle: true,
      content: [
        h("p", {}, "Compare this fingerprint with the one shown where the server runs."),
        h("p", {}, h("code", {}, fingerprint)),
        replaces && h("p", {}, replacementWarning(replaces)),
        fingerprintHelp(),
        h("h3", {}, "What will run here"),
        plugins.length
          ? h("ul", { class: "plain exposure-list" }, plugins.map((plugin) =>
            h("li", {}, h("strong", {}, nameOf(plugin), " ", plugin.version),
              readable(codeCanRead(plugin, [{ target, reach: plugin.reach }]), "Its code can read only what the plugin declares."))))
          : h("p", {}, "No plugin code will run here after approval."),
      ].filter(Boolean),
      label: "Approve server",
      async act() {
        const saved = await request(endpoint, { method: "POST", body: { revision, exposure } });
        await refresh();
        if (!saved.ok) {
          return saved.status === 409 ? "The request changed. Close this and review it again." : "Kiroshi could not approve the server. Try again.";
        }
        if (shown === current) showToast(`Approved ${agent.name}.`);
      },
    });
  }

  function reject(agent) {
    ask({
      title: `Reject ${agent.name}?`,
      content: [h("p", {}, "The request will be removed. To ask again, the server needs a new Kiroshi Agent identity.")],
      label: "Reject server",
      danger: true,
      async act() {
        const answer = await change({ kind: "agent.revoke", agentId: agent.agentId });
        if (!answer.ok) return "Kiroshi could not reject the request. Try again.";
        await refresh();
        showToast(`Rejected ${agent.name}.`);
      },
    });
  }

  function servers(agents, installed) {
    const pending = agents.filter(({ state }) => state === "pending");
    const approved = agents.filter(({ state }) => state === "approved").sort((a, b) => a.name.localeCompare(b.name));
    const pendingBoxes = pending.map((agent) => {
      const replaces = approved.find(({ server }) => server.environmentId === agent.server.environmentId);
      return box("warning", "A server asks to join", [
        h("p", {}, agent.name, ". Compare this fingerprint with the one it shows: ", h("code", {}, agent.fingerprint)),
        replaces && h("span", { class: "replacement-warning" }, replacementWarning(replaces.name)),
      ], h("div", { class: "actions" },
      h("button", { type: "button", class: "btn btn-primary", id: `approve-${agent.agentId}`,
        "aria-disabled": pendingReview === agent.agentId ? "true" : undefined,
        onclick: () => { if (pendingReview === null) void review(agent); } }, pendingReview === agent.agentId ? "Opening review…" : `Approve ${agent.name}`),
      h("button", { type: "button", class: "btn", id: `reject-${agent.agentId}`, "aria-label": `Reject ${agent.name}`, onclick: () => reject(agent) }, "Reject"),
      ));
    });
    const serverRow = (agent) => {
      const assigned = installed.filter(({ assignedTargets }) => assignedTargets.some(({ target }) => target.kind === "agent" && target.agentId === agent.agentId));
      const state = agent.ready ? { tone: "success", label: "Connected" } : placeState({ reason: agent.reason });
      const description = assigned.length ? listed(assigned.map(nameOf).sort((a, b) => a.localeCompare(b))) : "No plugins run here";
      const detail = agent.reason === "server_unconfirmed" ? "It connects by itself when somebody who uses a plugin here opens T3 Code with this server." : state.detail;
      return h("li", { class: "item" }, mark("server"), h("div", {}, h("h2", {}, agent.name), h("p", {}, description), detail && muted(detail),
        agent.ownSession === false && muted(["No tools for coding agents here. Run the Kiroshi Agent where T3 Code runs, under the same account. ",
          h("a", { href: "https://wyrd.foo/docs/kiroshi/agent-tools#on-the-server", target: "_blank", rel: "noopener noreferrer" }, "How to enable tools")])),
        h("div", { class: "item-end" }, tone(state.tone, state.label)));
    };
    const firstServer = approved.length === 0 && pending.length === 0;
    return rows(pendingBoxes, approved.length > 0 && list(approved.map(serverRow)),
      isOwner() ? serverSetup(firstServer) : firstServer && empty("No servers yet", "T3 Code servers that Kiroshi is connected to for you appear here."));
  }

  function signOut(user) {
    const name = personName(user);
    ask({
      title: `Sign ${name} out everywhere?`,
      content: [
        h("p", {}, `${name} has to sign in again on every computer. This stops their running Kiroshi work. Their scheduled jobs run again when they are next due.`),
        h("p", {}, "They can sign in again until you remove them at your sign-in service."),
      ],
      label: "Sign out everywhere",
      danger: true,
      async act() {
        const answer = await request(`people/${encodeURIComponent(user.userId)}/sign-out`, { method: "POST" });
        if (!answer.ok) return "Kiroshi did not confirm the sign-out. Try again.";
        await refresh();
        showToast(`Signed ${name} out everywhere.`);
      },
    });
  }

  function people(entries) {
    const self = configuration().user.userId;
    const row = ({ user, signedIn, lastSeenAt }) => {
      const you = self === user.userId;
      const name = personName(user);
      const details = [user.email !== name && user.email, user.owner && "owner"].filter(Boolean);
      return h("li", { class: "item" }, mark("person"),
        h("div", {}, h("h2", {}, name, you ? " (you)" : ""), details.length > 0 && h("p", {}, details.join(", "))),
        h("div", { class: "item-end person-state" },
          lastSeenAt ? muted(["Last here: ", time(lastSeenAt, you ? "now" : ago(lastSeenAt))]) : muted("Has not been here since Kiroshi was upgraded."),
          !signedIn && tone("neutral", "Signed out", "info"),
          !you && h("button", { type: "button", class: "btn", id: `sign-out-${user.userId}`, "aria-label": `Sign ${name} out everywhere`, onclick: () => signOut(user) }, "Sign out everywhere")),
      );
    };
    return list([...entries].sort((a, b) => personName(a.user).localeCompare(personName(b.user))).map(row));
  }

  function activity(history, agentRecords, installed) {
    const plugins = pluginDetails(installed);
    const agents = new Map(agentRecords.map(({ agentId, name }) => [agentId, name]));
    const added = new Set(history.filter(({ kind }) => kind === "plugin.add").map(({ result }) => result.baseRevision));
    const team = configuration().base.history.filter(({ publishedBy, publishedAt, revision }) => publishedBy && publishedAt && !added.has(revision))
      .map(({ publishedBy, publishedAt, summary }) => ({ kind: "team.settings", owner: publishedBy, at: publishedAt, summary }));
    const openRows = new Set([...page.querySelectorAll(".activity-row details[open]")].map(({ dataset }) => dataset.entry));
    const row = (entry) => {
      const { change, owner, at, person, kind, exposure, summary, revision } = entry;
      const id = entry.pluginId ?? change?.pluginId;
      const target = change?.target;
      const targetName = (place) => place.kind === "agent" ? (agents.get(place.agentId) ?? placeName(place)) : placeName(place);
      const subject = person ? personName(person) : id ? nameOf(plugins.get(id) ?? { pluginId: id }) :
        change?.agentId ? (agents.get(change.agentId) ?? change.agentId) : target ? targetName(target) : "";
      const label = kind === "person.sign-out" ? `Signed ${subject} out everywhere` :
        kind === "plugin.place" ? `Changed where ${subject} runs` : [actionLabels[kind] ?? "Made a change", subject].filter(Boolean).join(" ");
      const body = exposure?.length > 0 && h("ul", { class: "plain exposure-list" }, exposure.map((item) =>
        describeExposure(item, plugins, { ...item.target, label: targetName(item.target) }, targetName(item.target))));
      const stores = kind === "reach.confirm" && change.stores.map((store) => store === "agent" ? "T3 Code sign-ins kept on the server" : "Sign-ins, settings and plugin data kept by the Controller");
      const line = h("span", { class: "activity-line" },
        h("span", {}, h("strong", {}, label), owner && h("span", { class: "activity-owner" }, personName(owner))),
        at && h("span", { class: "muted" }, time(at)));
      const entryKey = JSON.stringify([kind, at, revision, id, change?.agentId, person?.userId]);
      return h("li", { class: "item activity-row" }, body || stores || summary
        ? h("details", { "data-entry": entryKey, open: openRows.has(entryKey) },
          h("summary", { id: `activity-${encodeURIComponent(entryKey)}` }, line),
          h("div", { class: "activity-details" }, summary && muted(summary), stores && muted(listed(stores)), body))
        : h("div", { class: "activity-static" }, line));
    };
    const entries = [...history, ...team].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    return entries.length ? list(entries.map(row)) : empty("Nothing yet", "Changes owners make to plugins, people and servers show up here.");
  }

  const pages = {
    "/controller/servers": {
      title: "Servers",
      subtitle: "T3 Code servers that plugins can run on.",
      read: () => Promise.all([readAgents(), request("plugins")]),
      draw: ([agents, plugins]) => servers(agents.agents, plugins.plugins),
    },
    "/controller/people": {
      title: "People",
      subtitle: "Everyone who has signed in to this Kiroshi.",
      read: () => Promise.all([request("people")]),
      draw: ([answer]) => people(answer.people),
    },
    "/controller/activity": {
      title: "Activity",
      subtitle: "What owners changed, newest first.",
      read: () => Promise.all([request("controller/history"), readAgents(), request("plugins")]),
      draw: ([history, agents, plugins]) => activity(history.history, agents.agents, plugins.plugins),
    },
    "/controller/advanced": {
      title: "Advanced",
      subtitle: "You do not need these to add, set up or update a plugin.",
      draw: () => list(advanced.filter(([section]) => isOwner() || !ownerSections.has(section)).map(([section, title, text]) =>
        h("li", { class: "item item-detail" },
          h("div", {}, h("h2", {}, h("a", { href: `/controller/advanced/${section}` }, title)), h("p", {}, text)),
          h("div", { class: "item-end" }, h("a", { class: "btn", href: `/controller/advanced/${section}`, "aria-label": `Open ${title}` }, "Open"))))),
    },
  };

  function draw(current, data) {
    const { title, subtitle } = current;
    const focused = page.contains(document.activeElement) && document.activeElement.id;
    document.title = `${title} — Kiroshi`;
    page.replaceChildren(heading(title, h("p", {}, subtitle)),
      data === null ? box("error", `Could not load ${title.toLowerCase()}`, "Try again to see the latest information.", retry()) :
        data === undefined ? h("p", { role: "status", class: "muted" }, `Loading ${title.toLowerCase()}…`) : current.draw(data));
    if (focused) (document.getElementById(focused) ?? page.querySelector("h1")).focus({ preventScroll: true });
  }

  async function refresh() {
    const current = shown;
    if (!current?.read) return;
    const read = ++refreshNumber;
    const results = await current.read();
    if (shown !== current || read !== refreshNumber) return;
    draw(current, results.every(({ ok }) => ok) ? results.map(({ body }) => body) : null);
  }

  return {
    open(path) {
      shown = { ...pages[path] };
      pendingReview = null;
      draw(shown, shown.read ? undefined : []);
      return refresh();
    },
    close() {
      shown = null;
      refreshNumber += 1;
      page.replaceChildren();
    },
    reset() {
      this.close();
      agentsRead += 1;
      showWaiting(0);
    },
    refresh,
    readAgents,
  };
}
