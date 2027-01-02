// The Controller's Servers, People and Activity pages.
import { applyChange, menu } from "./placement.js";
import { historyDetails } from "./team-settings.js";
import { ask, box, h, heading, icon, tone } from "./dom.js";
import { attemptWords, serverUpdates, updateTitle } from "./server-updates.js";
import { ago, counted, listed, nameOf, placeName, placeState } from "./words.js";

const personName = (user) => user.name || user.email || user.subject;
const clock = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const time = (at, text = clock.format(new Date(at))) => h("time", { datetime: at, title: clock.format(new Date(at)) }, text);
const muted = (text) => h("p", { class: "muted" }, text);
const mark = (symbol) => h("span", { class: "mark", "aria-hidden": true }, icon(symbol));
const empty = (title, text) => h("div", { class: "panel empty" }, h("h2", {}, title), h("p", {}, text));
const list = (items) => h("ul", { class: "list" }, items);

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
  "agent.revoke": "Removed",
  "agent.retry": "Allowed another request from",
  "agent.identity": "Approved a new identity for",
  "agent.tags": "Changed the groups of",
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
    ? h("section", { class: "panel" }, h("h2", {}, "No servers yet"), steps)
    : h("details", { class: "panel expands" }, h("summary", {}, "How to add a server", icon("next")), steps);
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
  const remove = (agentId, revision) => request(`controller/remove-server/${agentId}`, { method: "POST", body: { revision } });
  const retry = () => h("button", { type: "button", class: "btn", id: "management-retry", onclick: () => void refresh() }, "Try again");
  const rows = (...content) => h("div", { class: "stack" }, content);
  const pluginDetails = (plugins) => new Map(plugins.map((plugin) => [plugin.pluginId, plugin]));

  async function readAgents() {
    const read = ++agentsRead;
    const answer = await request("v1/agents", { headers: { "Kiroshi-Api-Version": "1.7" } });
    if (read === agentsRead) showWaiting(answer.ok && isOwner() ? answer.body.agents.filter(({ state }) => state === "pending").length : 0);
    return answer;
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
    const trusted = plugins.filter(({ reach }) => reach?.kind === "account");
    const whose = trusted.length < plugins.length ? `The code of ${listed(trusted.map(nameOf))} runs` : trusted.length === 1 ? "Its code runs" : "Their code runs";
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
            h("li", {}, nameOf(plugin), " ", plugin.version)))
          : h("p", {}, "No plugin code will run here after approval."),
        trusted.length > 0 && h("p", {}, `${whose} with Kiroshi's own rights.`),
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

  function reject(agent, revision) {
    ask({
      title: `Reject ${agent.name}?`,
      content: [h("p", {}, "This server cannot join. You can let it ask again from Servers.")],
      label: "Reject server",
      danger: true,
      async act() {
        const answer = await remove(agent.agentId, revision);
        if (answer.status === 409) return "The request changed. Close this and review it again.";
        if (!answer.ok) return "Kiroshi could not reject the request. Try again.";
        await refresh();
        showToast(`Rejected ${agent.name}.`);
      },
    });
  }

  /** Starts or stops updates. The page reads again either way, because another owner can have been faster. */
  async function change(path, body = {}) {
    const answer = await request(path, { method: "POST", body, headers: { "Kiroshi-Api-Version": "1.7" } });
    await refresh();
    if (!answer.ok) showToast(answer.body?.error?.message ?? "Kiroshi did not answer. Try again.", true);
  }

  function servers(answer, installed, { sessions }, { requests }) {
    const { agents, revision } = answer;
    const openServers = new Set([...page.querySelectorAll(".server-details[open] > summary")].map(({ id }) => id));
    const updates = serverUpdates(answer, {
      isOwner: isOwner(),
      start: (agentId) => void change(agentId ? `controller/agents/${agentId}/update` : "controller/update-servers"),
      stop: () => void change("controller/update-servers/cancel"),
    });
    const again = (agent) => ask({
      title: `Let ${agent.name} ask again?`,
      content: [h("p", {}, "The Agent tries once a minute. You still need to compare its fingerprint and approve it.")],
      label: "Allow another request",
      async act() {
        const answer = await request(`controller/rejected/${agent.agentId}`, { method: "POST" });
        if (!answer.ok) return answer.body?.error?.message ?? "Could not reopen the request. Try again.";
        await refresh();
      },
    });
    const groups = (agent) => {
      const input = h("input", { id: "groups", type: "text", value: agent.tags.join(", "), placeholder: "build, desktop" });
      ask({ title: `Groups of ${agent.name}`, content: [
        h("label", { for: "groups" }, "Group names, separated by commas"), input,
        h("p", { class: "muted" }, "A plugin can run on every server in a group.")],
        label: "Save groups",
        act() {
          const tags = [...new Set(input.value.split(",").map((name) => name.trim()).filter(Boolean))];
          if (tags.some((tag) => tag.length > 48 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(tag))) return "Start with a lowercase letter. Use lowercase letters, numbers and single hyphens, up to 48 characters.";
          return applyChange({ kind: "agent.tags", agentId: agent.agentId, tags }, request, installed, refresh);
        },
      });
    };
    const forget = (agent, assigned) => ask({
      title: `Remove ${agent.name}?`, danger: true,
      content: [h("p", {}, assigned.length ? `${listed(assigned.map(nameOf))} will stop there.` : "No plugins run there."),
        h("p", {}, "This ends its pairings. To come back, the server needs a new Kiroshi Agent identity.")],
      label: `Remove ${agent.name}`,
      async act() {
        const answer = await remove(agent.agentId, installed.revision);
        if (answer.status === 409) return "The plugins or server changed. Close this and review them again.";
        if (!answer.ok) return "Kiroshi could not remove the server. Try again.";
        await refresh();
        showToast(`Removed ${agent.name}.`);
      },
    });
    const markRevoked = ({ sessionId, environmentId }) => ask({
      title: "Already revoked on the server?",
      content: [h("p", {}, "This only records that you revoked this session in T3 Code."), h("code", {}, sessionId)],
      label: "Mark as revoked",
      async act() {
        const res = await request("v1/sessions/mark-revoked", { method: "POST", body: { sessionId, environmentId } });
        if (!res.ok) return "Could not mark this session as revoked. Try again.";
        await refresh();
      },
    });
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
      h("button", { type: "button", class: "btn", id: `reject-${agent.agentId}`, "aria-label": `Reject ${agent.name}`, onclick: () => reject(agent, revision) }, "Reject"),
      ));
    });
    const serverRow = (agent) => {
      const assigned = installed.plugins.filter(({ assignedTargets }) => assignedTargets.some(({ target }) => target.kind === "agent" && target.agentId === agent.agentId));
      const idle = !assigned.length && agent.reason === "server_unconfirmed";
      const state = idle ? { tone: "neutral", label: "Ready for plugins" } : agent.ready ? { tone: "success", label: "Connected" } : placeState({ reason: agent.reason });
      const description = assigned.length ? listed(assigned.map(nameOf).sort((a, b) => a.localeCompare(b))) : idle ? null : "No plugins run here";
      const detail = !idle && agent.reason === "server_unconfirmed" ? "It connects by itself when somebody who uses a plugin here opens T3 Code with this server." : state.detail;
      const actions = isOwner() && menu(`more-${agent.agentId}`, `More for ${agent.name}`, [
        ...[updates.actionFor(agent)].filter(Boolean), ["Groups…", () => groups(agent)], ["Remove…", () => forget(agent, assigned)],
      ]);
      const update = updates.rowOf(agent);
      const shown = update.label ? update : state;
      return h("li", { class: "item item-server" }, mark("server"), h("div", {},
        h("details", { class: "server-details", open: openServers.has(`server-${agent.agentId}`) }, h("summary", { id: `server-${agent.agentId}` }, h("strong", {}, agent.name)),
          h("code", {}, agent.fingerprint),
          agent.runtime && muted(`${agent.runtime.platform}/${agent.runtime.arch} · Kiroshi ${agent.runtime.kiroshi} · Node ${agent.runtime.node}`)),
        description && h("p", {}, description), update.notes.map(muted), detail && !(agent.reason === "agent_disconnected" && update.notes.length) && muted(detail),
        agent.ownSession === false && assigned.some(({ uses }) => uses.includes("agent.tools")) && muted(["No tools for coding agents here. Run the Kiroshi Agent where T3 Code runs, under the same account. ",
          h("a", { href: "https://wyrd.foo/docs/kiroshi/agent-tools#on-the-server", target: "_blank", rel: "noopener noreferrer" }, "How to enable tools")])),
        h("div", { class: "actions" }, agent.tags.length > 0 && h("span", { class: "muted" }, listed(agent.tags)), idle && !update.label ? h("span", { class: "muted" }, state.label) : tone(shown.tone, shown.label), actions), icon("next"));
    };
    const rejected = requests.length > 0 && h("section", { class: "stack" }, h("h2", {}, "Rejected requests"),
      list(requests.map((agent) => h("li", { class: "item" }, mark("server"), h("div", {}, h("strong", {}, agent.name), muted(agent.fingerprint)),
        agent.waiting ? muted("Waiting for the Agent to ask again") :
          h("button", { class: "btn", type: "button", id: `again-${agent.agentId}`, onclick: () => again(agent) }, "Allow it to ask again")))));
    const ended = sessions.length > 0 && h("details", { class: "panel expands" }, h("summary", {}, "Ended sessions", icon("next")),
      sessions.map((session) => h("div", { class: "rule" }, h("strong", {}, session.environmentId), h("p", {}, h("code", {}, session.sessionId)),
        muted(session.state === "deleted" ? "Local copy deleted" : "Local deletion unconfirmed"),
        session.tokenExpiry && muted(["Last known expiry ", time(session.tokenExpiry)]),
        h("button", { type: "button", class: "btn", onclick: () => markRevoked(session) }, "Mark revoked on server"))));
    const firstServer = approved.length === 0 && pending.length === 0 && !requests.length;
    return rows(pendingBoxes, updates.notice, updates.bar, approved.length > 0 && list(approved.map(serverRow)), rejected, ended,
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
    const team = new Map(configuration().base.history.filter(({ publishedBy, publishedAt }) => publishedBy && publishedAt)
      .map(({ publishedBy, publishedAt, summary, revision }) => [revision, { kind: "team.settings", owner: publishedBy, at: publishedAt, summary, publication: revision }]));
    const events = history.map((event) => {
      // An addition publishes its defaults in the same change. Show the comparison with the addition.
      if (event.kind !== "plugin.add") return event;
      const publication = event.result?.baseRevision;
      if (!team.get(publication)?.summary?.startsWith(`Added ${event.pluginId} ${event.version},`)) return event;
      team.delete(publication);
      return { ...event, publication };
    });
    /** A change names a plugin by its ID. */
    const named = (summary) => summary.replace(/(?<![\w.-])[a-z0-9]+(?:[.-][a-z0-9]+)*(?![\w-])/gu, (word) => (plugins.has(word) ? nameOf(plugins.get(word)) : word));
    const openRows = new Set([...page.querySelectorAll(".activity-row details[open]")].map(({ dataset }) => dataset.entry));
    const row = (entry) => {
      const { change, owner, at, person, kind, exposure, summary, revision, rollout } = entry;
      const id = entry.pluginId ?? change?.pluginId;
      const target = change?.target;
      const targetName = (place) => place.kind === "agent" ? (agents.get(place.agentId) ?? placeName(place)) : placeName(place);
      const subject = person ? personName(person) : id ? nameOf(plugins.get(id) ?? { pluginId: id }) :
        change?.agentId ? (agents.get(change.agentId) ?? change.agentId) : target ? targetName(target) : "";
      const label = kind === "person.sign-out" ? `Signed ${subject} out everywhere` :
        rollout ? updateTitle(rollout) :
        kind === "plugin.place" ? `Changed where ${subject} runs` : [actionLabels[kind] ?? "Made a change", subject].filter(Boolean).join(" ");
      const byVersion = Map.groupBy(exposure ?? [], ({ pluginId, version }) => `${pluginId}@${version}`);
      const body = byVersion.size > 0 && Array.from(byVersion.values(), (places) => {
        const { pluginId, version } = places[0];
        const plugin = plugins.get(pluginId);
        return h("p", {}, h("strong", {}, plugin ? nameOf(plugin) : pluginId, " ", version), " on ", listed(places.map(({ target }) => targetName(target))));
      });
      const stores = kind === "reach.confirm" && change.stores.map((store) => store === "agent" ? "T3 Code sign-ins kept on the server" : "Sign-ins, settings and plugin data kept by the Controller");
      const line = h("span", { class: "activity-line" },
        h("span", {}, h("strong", {}, label), owner && h("span", { class: "activity-owner" }, personName(owner))),
        at && h("span", { class: "muted" }, time(at)));
      const entryKey = JSON.stringify([kind, at, revision, id, change?.agentId, person?.userId]);
      const earlier = entry.publication && historyDetails(entry.publication, configuration, installed, request, showToast);
      const updated = rollout && h("ul", { class: "plain" }, rollout.agents.map(({ name, phase, reason }) => h("li", {}, h("strong", {}, name), ": ", attemptWords(phase, reason))));
      return h("li", { class: "item activity-row" }, updated || body || stores || summary || earlier
        ? h("details", { class: "expands", "data-entry": entryKey, open: openRows.has(entryKey), ontoggle: ({ currentTarget }) => { if (earlier && currentTarget.open) void earlier.load(); } },
          h("summary", { id: `activity-${encodeURIComponent(entryKey)}` }, line, icon("next")),
          h("div", { class: "activity-details" }, summary && muted(named(summary)), updated, body, earlier && earlier.content, stores && muted(listed(stores))))
        : h("div", { class: "activity-static" }, line));
    };
    const entries = [...events, ...team.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    return entries.length ? list(entries.map(row)) : empty("Nothing yet", "Changes owners make to plugins, people and servers show up here.");
  }

  const pages = {
    "/controller/servers": {
      title: "Servers",
      subtitle: "T3 Code servers that plugins can run on.",
      read: () => Promise.all([readAgents(), request("plugins"), request("v1/sessions"), isOwner() ? request("controller/rejected") : { ok: true, body: { requests: [] } }]),
      draw: (data) => servers(...data),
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
    const data = results.every(({ ok }) => ok) ? results.map(({ body }) => body) : null;
    // The initial subscriptions repeat the Servers read. Leave a menu or details open when nothing changed.
    if (current.path === "/controller/servers") {
      const snapshot = JSON.stringify([isOwner(), data]);
      if (current.snapshot === snapshot) return;
      current.snapshot = snapshot;
    }
    draw(current, data);
  }

  return {
    open(path) {
      shown = { path, ...pages[path] };
      pendingReview = null;
      draw(shown);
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
