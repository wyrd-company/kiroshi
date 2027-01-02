// The pages about plugins: the installed ones, the list of published ones, adding one, and a page for each.
// Every page reads what it shows from the Controller and draws it again when that changed.
import { ask, box, choice, h, heading, icon, readable, tone } from "./dom.js";
import { ADD, back, by, byStaged, codeWords, HOME, listedAddress, mark, newId, pluginAddress, pluginHeading } from "./pieces.js";
import { packageActions } from "./packages.js";
import { sharedRules } from "./placement.js";
import { teamMenu } from "./team-settings.js";
import { createChecks } from "./plugin-checks.js";
import { createPeople, USES, useChoices } from "./plugin-people.js";
import { createSettings } from "./plugin-settings.js";
import { createSources } from "./plugin-sources.js";
import { createUpdatePage, RAISE } from "./update-page.js";
import {
  closed,
  codeCanRead,
  codeRuns,
  countedInstall,
  counted,
  descriptionOf,
  exposureOf,
  listed,
  nameOf,
  organizationOf,
  originOf,
  placeKind,
  placeName,
  placeState,
  pluginState,
  publisherOf,
  siteOf,
  sourceName,
  sourceOf,
  targetKey,
  useLines,
  whyNot,
  whyUnread,
} from "./words.js";

function usesList(plugin) {
  const lines = useLines(plugin);
  if (!lines.length) return h("p", { class: "muted" }, "No extra access.");
  return h("ul", { class: "uses" }, lines.map((text) => h("li", {}, icon("added"), h("span", {}, text))));
}

const usesPanel = (plugin) => h("section", { class: "panel plugin-uses" }, h("h2", {}, "What it uses"), usesList(plugin));

/**
 * Where a plugin runs: everywhere it can, or the places chosen. Answers the form's part and what is chosen,
 * and calls `changed` when that changes.
 */
function placesChoice({ places, placeKinds, start, changed, servers = [] }) {
  let everywhere = start === "everywhere";
  const available = places.filter(({ state }) => state === "available");
  const initial = everywhere ? available.map(({ target }) => target) : start;
  const chosen = new Set(initial.filter(({ kind }) => kind !== "tag").map(targetKey));
  const groups = new Set(initial.filter(({ kind }) => kind === "tag").map(({ tag }) => tag));
  const members = (tag) => servers.filter(({ tags }) => tags.includes(tag));
  const inGroup = (target) => [...groups].some((tag) => members(tag).some(({ agentId }) => agentId === target.agentId));
  const selected = ({ target }) => everywhere || chosen.has(targetKey(target)) || inGroup(target);
  const later = placeKinds.includes("server");
  const names = available.map(({ target }) => placeName(target));
  const reaches = [...(names.length > 0 ? [listed(names)] : []), ...(later ? [names.length > 0 ? "and servers you add later" : "Servers you add later"] : [])].join(", ");
  const updateMembers = [];
  const nested = h(
    "div",
    { class: "nested" },
    later && [...new Set([...groups, ...servers.flatMap(({ tags }) => tags)])].sort().map((tag) =>
      choice("checkbox", { id: `group-${tag}`, checked: groups.has(tag), onchange({ currentTarget }) {
        if (currentTarget.checked) groups.add(tag);
        else groups.delete(tag);
        for (const update of updateMembers) update();
        changed();
      } }, `Every server in “${tag}”`, listed(members(tag).map(({ name }) => name)) || "When a server joins this group")),
    places.map((place) => {
      const { target, byPolicy } = place;
      const key = targetKey(target);
      const why = whyNot(place);
      const attributes = {
        id: `place-${key}`,
        disabled: why !== undefined || byPolicy,
        checked: why === undefined && (byPolicy || chosen.has(key)),
        onchange({ currentTarget }) {
          if (currentTarget.checked) chosen.add(key);
          else chosen.delete(key);
          changed();
        },
      };
      const detail = h("span");
      const item = choice("checkbox", attributes, placeName(target), detail);
      const update = () => {
        const input = item.querySelector("input");
        const grouped = inGroup(target);
        input.disabled = !!(why || byPolicy || grouped);
        input.checked = !why && !!(byPolicy || chosen.has(key) || grouped);
        detail.textContent = why ?? (byPolicy ? "A shared rule also runs it here" : grouped ? "Included in the group" : placeKind(target));
      };
      updateMembers.push(update);
      update();
      return item;
    }),
  );
  nested.hidden = everywhere;
  const pick = (all) => () => {
    everywhere = all;
    nested.hidden = all;
    changed();
  };
  return {
    element: h(
      "fieldset",
      {},
      h("legend", {}, "Where it runs"),
      choice("radio", { id: "places-everywhere", name: "places", checked: everywhere, onchange: pick(true) }, "Everywhere it can run", reaches || whyNot(places[0])),
      choice("radio", { id: "places-chosen", name: "places", checked: !everywhere, onchange: pick(false) }, "Only where I choose", ""),
      nested,
    ),
    /** The places as the Controller takes them. */
    value: () => everywhere ? "everywhere" : [
      ...[...groups].map((tag) => ({ kind: "tag", tag })),
      ...available.filter(({ target }) => chosen.has(targetKey(target))).map(({ target }) => target.kind === "controller" ? { kind: "controller" } : { kind: "agent", agentId: target.agentId }),
    ],
    exposure: () => exposureOf(places, selected),
    none: () => everywhere ? available.length === 0 && !later : groups.size === 0 && !available.some((place) => place.byPolicy || selected(place)),
  };
}

// ---- Pages ---------------------------------------------------------------------------------------

/**
 * - `page` is the element the pages fill.
 * - `api` sends a request to the Controller and `configuration` gives the newest configuration it answered.
 * - `navigate` goes to another address of the page.
 */
export function createPluginPages({ page, api, configuration, navigate, showToast }) {
  /** What the Controller says of the installed plugins, or null before the first answer. */
  let installed = null;
  /** The page shown: how it draws itself, how it reads what it shows, and what it does when another page opens. */
  let shown = { draw() {}, async read() {} };

  /** A request, with an answer also when the Controller cannot be reached. */
  async function request(path, options = {}) {
    try {
      return await api(path, { ...options, headers: { "Kiroshi-Api-Version": "1.7" } });
    } catch {
      return { ok: false, body: null };
    }
  }

  const packages = packageActions({ request, installed: () => installed, navigate, refresh });
  const change = (body) => request("v1/changes", { method: "POST", body });
  const errorOf = (answer) => answer.body?.error ?? { reason: "unreachable" };
  const isOwner = () => configuration().user.owner;

  /** Fills an element. What had the focus keeps it when it is still there. */
  function put(element, ...content) {
    const focused = document.activeElement?.id;
    element.replaceChildren(...content.flat(Infinity).filter(Boolean));
    if (focused) document.getElementById(focused)?.focus({ preventScroll: true });
  }

  function fill(title, ...content) {
    document.title = `${title} — Kiroshi`;
    put(page, content);
  }

  const unreachable = (again = refresh) => box("error", "Kiroshi does not answer", "What you see may be out of date, and changes cannot be saved.", h("button", { type: "button", id: "retry", class: "btn", onclick: () => void again() }, "Try again"));

  /** Shows a page at once with what is known, then reads and shows it again. */
  async function open(next) {
    shown.leave?.();
    shown = next;
    next.draw();
    await refresh();
  }

  async function refresh() {
    const current = shown;
    await current.read();
    if (shown === current) current.draw();
  }

  /** Whether the last read of the installed plugins failed. */
  let lost = false;
  let reads = 0;
  let latestRead;
  function readInstalled() {
    latestRead = loadInstalled();
    return latestRead;
  }

  async function loadInstalled() {
    const read = (reads += 1);
    const [plugins, policies] = await Promise.all([request("plugins"), isOwner() ? request("v1/policies") : { ok: true, body: { policies: [], bindings: [] } }]);
    // A later read knows more, whatever order the answers arrive in.
    if (read !== reads) return latestRead;
    lost = !plugins.ok || !policies.ok;
    if (!lost) installed = { ...plugins.body, ...policies.body };
  }

  /** Whether an installed plugin is the listed package, and none of the same name from another source. A folder or another registry can hold the same package. */
  const isListedAs = ({ packageName, source }, listing) => packageName === listing.packageName && (sourceOf(source) ?? listing.source) === listing.source;
  const installedPlugin = (pluginId) => installed?.plugins.find((plugin) => plugin.pluginId === pluginId);
  /** Where an owner runs a plugin: everywhere it can, or the places chosen. */
  function placesOf(pluginId) {
    const policy = installed.policies.find(({ managedFor }) => managedFor === pluginId);
    const selectors = installed.bindings.filter((binding) => policy && binding.policy === policy.name).map(({ selector }) => selector);
    return selectors.some(({ kind }) => kind === "everywhere") ? "everywhere" : selectors;
  }
  const updateAddress = (pluginId) => `${pluginAddress(pluginId)}/update`;
  const peopleOf = ({ people: { using, total } }) => `${using} of ${counted(total, "person uses", "people use")} it`;

  // ---- The installed plugins ----

  function drawHome() {
    const owner = isOwner();
    const add = () => h("a", { class: "btn btn-primary", href: ADD }, icon("add"), "Add plugin");
    const plugins = [...(installed?.plugins ?? [])].sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
    const row = (plugin) => {
      const { tone: kind, label, detail } = pluginState(plugin);
      const publisher = publisherOf({ ...plugin, owner: plugin.source?.owner });
      const name = nameOf(plugin);
      const about = h("div", {}, h("h2", {}, owner ? h("a", { href: pluginAddress(plugin.pluginId), id: `open-${plugin.pluginId}` }, name) : name), h("p", {}, owner ? `${plugin.version}${publisher ? `, by ${publisher}` : ""}` : descriptionOf(plugin)));
      if (!owner) return h("li", { class: "item" }, mark(plugin), about, h("div", { class: "item-end muted" }, plugin.version));
      return h(
        "li",
        { class: "item item-installed" },
        mark(plugin),
        about,
        h("div", {}, USES[plugin.use][0], h("span", { class: "muted" }, peopleOf(plugin))),
        h("div", {}, tone(kind, label), detail && h("span", { class: "muted" }, detail)),
        plugin.update
          ? h("a", { class: "btn", href: updateAddress(plugin.pluginId) }, h("span", {}, "Update ", h("span", { class: "visually-hidden" }, `${name} `), `to ${plugin.update.version}`))
          : plugin.incompatibleUpdate && h("span", { class: "muted item-update-note" }, `${plugin.incompatibleUpdate.version} needs a newer Kiroshi`),
        icon("next"),
      );
    };
    const content = () => {
      if (installed === null) return lost ? [] : h("p", { class: "muted", role: "status" }, "Loading the plugins…");
      if (plugins.length > 0) return h("ul", { class: "list" }, plugins.map(row));
      const what = "A plugin adds something to T3 Code for everyone who signs in here, such as a panel, an action or a tool for agents.";
      return h("div", { class: "panel empty" }, h("h2", {}, "No plugins yet"), h("p", {}, owner ? what : `${what} A service owner adds them.`), owner && add());
    };
    fill(
      "Plugins",
      h("div", { class: "page-head" }, h("div", {}, h("h1", { id: "page-title", tabindex: "-1" }, "Plugins"), !owner && h("p", {}, "Service owners manage the plugins here. Your own settings are in T3 Code, under Settings, Plugins.")), h("div", { class: "actions" }, owner && plugins.length > 0 && add(), teamMenu({ configuration, plugins, request, showToast }))),
      h(
        "div",
        { class: "stack" },
        lost && unreachable(),
        content(),
      ),
    );
  }

  // ---- The published plugins ----

  function listPage() {
    let catalog = null;
    let query = new URLSearchParams(location.search).get("search") ?? "";
    const status = h("p", { class: "visually-hidden", role: "status" });
    const results = h("div", { class: "stack" });
    const search = h("input", {
      type: "search",
      id: "search",
      "aria-label": "Search plugins",
      placeholder: "Search by name or what it does",
      autocomplete: "off",
      spellcheck: "false",
      value: query,
      oninput({ currentTarget }) {
        query = currentTarget.value;
        history.replaceState(history.state, "", query ? `?${new URLSearchParams({ search: query })}` : location.pathname);
        drawResults();
      },
    });

    const row = (plugin) => {
      const name = nameOf(plugin);
      const added = installed.plugins.some((other) => other.pluginId === plugin.pluginId && isListedAs(other, plugin));
      return h(
        "li",
        { class: "item item-catalog" },
        mark(plugin),
        h("div", {},
          h("h2", {}, added ? name : h("a", { id: `view-${plugin.source}-${plugin.packageName}`, href: listedAddress(plugin) }, name)),
          plugin.description && h("p", {}, plugin.description),
          h("p", {}, `${plugin.version} by ${publisherOf(plugin)}`),
          !plugin.repository && h("p", { class: "by" }, h("span", { class: "tone-warning" }, icon("warning"), "Nothing proves where its code comes from")),
        ),
        usesList(plugin),
        added ? tone("neutral", "Added", "added") : icon("next"),
      );
    };

    /** The package that the words name in full, when the source that has it can be asked, whatever the others do. */
    function named() {
      const words = query.trim();
      if (words.length > 214 || !/^(?:@[a-z0-9._~'!()*-]+\/[a-z0-9_~'!()*-]|[a-z0-9~'!()*-])[a-z0-9._~'!()*-]*$/i.test(words)) return null;
      const source = sources.sourceOf(words);
      if (catalog.sources.find((one) => one.source === source)?.state !== "listed") return null;
      return { source, packageName: organizationOf(source) === undefined ? words : words.toLowerCase() };
    }

    function nothing(lookup) {
      const words = query.trim();
      if (!words) return h("div", { class: "panel empty" }, h("h2", {}, "Nothing is published yet"), h("p", {}, "Plugins on npm show here once their authors publish them for Kiroshi."));
      const site = lookup && siteOf(lookup.source);
      const clear = h("button", { type: "button", class: "btn", onclick: () => { search.value = query = ""; history.replaceState(history.state, "", location.pathname); drawResults(); search.focus(); } }, "Clear search");
      return h(
        "div",
        { class: "panel empty" },
        h("h2", {}, `Nothing matches “${words}”`),
        h("p", {}, lookup ? `If that is the exact name of a package on ${site}, Kiroshi can look at it directly.` : "Try fewer words, or add the GitHub organization that publishes it."),
        h("div", { class: "actions" }, lookup && h("a", { class: "btn", href: listedAddress(lookup) }, `Look at “${words}” on ${site}`), clear),
      );
    }

    /** The sources that list nothing, and what an owner can do about each. */
    function gaps() {
      const sourcesThatAre = (wanted) => catalog.sources.filter(({ state }) => state === wanted).map(({ source }) => source);
      const down = sourcesThatAre("unreachable").map((source) => (organizationOf(source) === undefined ? "npm" : `${organizationOf(source)} on GitHub`));
      const empty = sourcesThatAre("listed").filter((source) => source !== "npm" && !catalog.plugins.some((plugin) => plugin.source === source)).map(organizationOf);
      const retry = h("button", { type: "button", id: "retry", class: "btn", onclick: again }, "Try again");
      return [
        down.length > 0 && box("warning", `${listed(down)} ${down.length === 1 ? "is" : "are"} not available right now`, "Installed plugins keep working.", retry),
        sourcesThatAre("refused").map((source) => {
          const name = organizationOf(source);
          return box("warning", `GitHub needs another token for ${name}`, "It does not accept the one that Kiroshi has. The plugins that you installed from there keep working and get no updates.", h("button", { type: "button", id: `renew-${name}`, class: "btn", onclick: () => sources.change(source) }, "Enter another token", h("span", { class: "visually-hidden" }, ` for ${name}`)));
        }),
        empty.map((name) => box("info", `${name} has no plugin to list`, [h("p", {}, "Kiroshi lists a package of the organization when ", h("code", {}, "kiroshi-plugin"), " is one of the ", h("code", {}, "keywords"), " in its ", h("code", {}, "package.json"), `. To find one without it, type its full name, such as @${name}/links.`)])),
      ];
    }

    function again() {
      catalog = null;
      drawResults();
      void refresh();
    }

    function drawResults() {
      if (catalog === null || installed === null) return put(results, lost ? unreachable() : h("p", { class: "muted" }, "Looking for plugins…"));
      const reached = catalog.sources.every(({ state }) => state === "listed");
      const words = query.trim().toLowerCase();
      const found = catalog.plugins.filter((plugin) => [nameOf(plugin), plugin.packageName, publisherOf(plugin), plugin.description].join(" ").toLowerCase().includes(words));
      const lookup = found.length === 0 ? named() : null;
      status.textContent = reached ? counted(found.length, "plugin", "plugins") : "";
      put(
        results,
        gaps(),
        found.length > 0 ? h("ul", { class: "list" }, found.map(row)) : (reached || lookup) && nothing(lookup),
      );
    }

    const sources = createSources({ request, errorOf, showToast, changed: again });
    const content = [
      back(HOME, "Plugins"),
      heading("Add a plugin"),
      h("div", { class: "toolbar" }, h("div", { class: "search" }, icon("search"), search), sources.element),
      status,
      results,
      h("p", { class: "muted" }, h("button", { type: "button", class: "btn-quiet", id: "package-add", onclick: () => packages.open() }, "Add from a folder or registry")),
    ];
    let drawn = false;
    return {
      draw() {
        // Drawn once, so that typing goes on while the list changes.
        if (!drawn) fill("Add a plugin", content);
        drawn = true;
        drawResults();
      },
      async read() {
        const [answer] = await Promise.all([catalog ?? request("plugin-catalog"), readInstalled(), sources.read()]);
        if (answer !== catalog) {
          lost ||= !answer.ok;
          if (answer.ok) catalog = answer.body;
        }
      },
    };
  }

  // ---- Adding one ----

  /** Adds a listed package, or the one that `from` names in a folder or another registry. */
  function addPage(source, packageName, from) {
    const site = from ? undefined : siteOf(source);
    const organization = from ? undefined : organizationOf(source);
    /** The listed plugin, what the Controller found in its package, and what the owner chose. */
    let plugin = null;
    let staged = null;
    const chosen = { places: "everywhere", use: "off" };
    let notice = null;
    let sent = {};
    /** The form for the staged package. It stays as it is while the page draws itself again. */
    let form = null;

    function again() {
      notice = null;
      draw();
      return refresh();
    }
    const retry = () => h("button", { type: "button", id: "retry", class: "btn", onclick: () => void again() }, "Try again");
    const REFUSED = {
      unreachable: () => unreachable(again),
      source_unreachable: () => box("warning", `${site} is not available right now`, "Nothing was added. Installed plugins keep working.", retry()),
      source_refused: () => box("warning", `GitHub needs another token for ${organization}`, "Nothing was added. Enter another token beside the organization's name.", h("a", { class: "btn", href: ADD }, "Add a plugin")),
      unknown_source: () => box("warning", `${organization} is not in your list`, "Nothing was added. Add the organization first.", h("a", { class: "btn", href: ADD }, "Add a plugin")),
      unknown_version: () => box("warning", `This version is no longer on ${site}`, "Nothing was added. A newer one may be there.", retry()),
      invalid_package: () => box("error", "This plugin cannot be added", "Its package is damaged, or its code does not start. Nothing was added."),
      incompatible_upgrade: ({ names = [], message }) => {
        if (staged === null) return box("error", "This plugin needs a newer Kiroshi", `${from && message ? `${closed(message)} ` : ""}Update Kiroshi before adding this plugin. Nothing was added.`, from && retry());
        const others = names.filter((name) => name !== plugin.pluginId);
        return box("error", "This plugin does not fit here", others.length > 0 ? `It needs ${listed(others)} in a version that suits it. Add that first.` : "It needs a newer version of Kiroshi, or your team settings do not suit it. Nothing was added.");
      },
    };
    /** Only the person who chose a folder or a registry can put right what is wrong there, so they read what it is. */
    const refusedUnread = (error) => (error.reason === "unreachable" ? unreachable(again) : box("error", ...whyUnread(error, from, "This plugin cannot be added", "Nothing was added."), retry()));
    const isVersionConflict = ({ names = [] }) => names.some((name) => name.includes("@"));
    const refused = (error) => from && plugin === null && !(error.reason === "incompatible_upgrade" && !isVersionConflict(error))
      ? refusedUnread(error)
      : (REFUSED[error.reason] ?? (() => box("error", "This plugin was not added", error.message ?? "Kiroshi refused it.")))(error);

    const calls = (one) => `${nameOf(one)} ${one.version} (${one.pluginId})`;

    async function stage() {
      const shown = plugin;
      const answer = await request("plugins/stage", { method: "POST", body: from ?? { source, packageName, version: shown.version } });
      staged = answer.ok ? answer.body : null;
      form = null;
      if (staged === null) return void (notice = refused(errorOf(answer)));
      // From here on the page says what the checked package says, which is what gets installed.
      plugin = staged.plugin;
      if (shown && calls(plugin) !== calls(shown)) notice = box("warning", "Look at this once more", `${from ? "This page" : "The list"} showed ${calls(shown)} here. The package now holds ${calls(plugin)}, and so does this page. Nothing was added yet.`);
    }

    async function readOnce() {
      if (staged !== null || notice !== null) return;
      if (from) {
        await readInstalled();
        if (lost) return void (notice = unreachable(again));
        return stage();
      }
      if (plugin === null) {
        const [answer] = await Promise.all([request(`plugin-catalog?${new URLSearchParams({ query: packageName, source })}`), readInstalled()]);
        if (lost || !answer.ok) return void (notice = unreachable(again));
        plugin = answer.body.plugins.find((entry) => entry.packageName === packageName) ?? null;
        if (plugin === null) {
          const [{ state } = {}] = answer.body.sources;
          const reason = { unreachable: "source_unreachable", refused: "source_refused", listed: null }[state];
          return void (notice = reason === null ? box("warning", `${site} has no such plugin`, `No package named “${packageName}” there is a Kiroshi plugin.`, organization && h("a", { class: "btn", href: listedAddress({ source: "npm", packageName }) }, "Look at it on npm")) : refused({ reason: reason ?? "unknown_source" }));
        }
      }
      if (existing() === undefined) await stage();
    }

    /** One read at a time: another one would fetch the package again and replace the form somebody is filling in. */
    let reading = null;
    const read = () => (reading ??= readOnce().finally(() => (reading = null)));

    const existing = () => installed?.plugins.find(({ pluginId }) => pluginId === plugin?.pluginId);

    function makeForm() {
      const button = h("button", { type: "submit", id: "add", class: "btn btn-primary" }, `Add ${nameOf(plugin)}`);
      // Beside the button, where the person who pressed it looks.
      const problem = h("div", {}, notice);
      const places = placesChoice({ ...staged, servers: installed.servers, start: chosen.places, changed: update });
      function update() {
        chosen.places = places.value();
        button.disabled = places.none();
      }
      update();

      async function add() {
        const { stagedId, revision, baseRevision } = staged;
        const body = { stagedId, places: chosen.places, use: chosen.use, confirm: places.exposure(), expectedRevision: revision, expectedBaseRevision: baseRevision };
        // Sending the same form again after a lost answer finds what the first one did.
        if (JSON.stringify(sent.body) !== JSON.stringify(body)) sent = { requestId: newId(), body };
        // The choices stay as they were sent until the answer is here. A failure makes the form again.
        for (const element of [button, places.element, users]) element.disabled = true;
        button.replaceChildren("Adding…");
        problem.replaceChildren();
        notice = null;
        const answer = await request("plugins/add", { method: "POST", body: { requestId: sent.requestId, ...body } });
        if (answer.ok) {
          await readInstalled();
          return navigate(pluginAddress(plugin.pluginId), { state: { added: body.use } });
        }
        const error = errorOf(answer);
        // Something else changed since this page was read, or the Controller started again and dropped the package.
        if (["exposure_unconfirmed", "revision_conflict", "unknown_version"].includes(error.reason)) {
          await stage();
          notice ??= box("warning", "Look at this once more", "Something changed since you opened this page. What it shows is up to date now, and nothing was added yet.");
        } else {
          const known = {
            unreachable: () => box("error", "Kiroshi does not answer", "Press the button again. The plugin is not added twice."),
            invalid_package: () => box("error", "This plugin cannot be added", "Its code does not start. The Controller's log says why. Nothing was added.", from && retry()),
          };
          notice = (known[error.reason] ?? (() => refused(error)))();
          // Its author changes the folder now, so trying again has to read it again.
          if (from && error.reason === "invalid_package") plugin = staged = null;
          form = null;
        }
        draw();
        document.getElementById(staged ? "add" : "retry")?.focus();
      }

      const { element: users } = useChoices(chosen.use, (use) => { chosen.use = use; });
      return h(
        "form",
        { class: "stack plugin-add plugin-form", onsubmit: (event) => { event.preventDefault(); if (!button.disabled) void add(); } },
        usesPanel(plugin),
        h("section", { class: "panel" }, users),
        h("section", { class: "panel" }, places.element),
        h("p", { class: "muted" }, `${codeRuns(staged.controllerReach)}Add it only if you trust ${publisherOf(plugin) ?? "its author"}.`),
        problem,
        h("div", { class: "actions" }, h("a", { class: "btn", href: ADD }, "Cancel"), button),
      );
    }

    function draw() {
      const same = existing();
      const installedHere = () => {
        const open = h("a", { class: "btn", href: pluginAddress(plugin.pluginId) }, "Open it");
        if (from && staged.installed) {
          const { version } = plugin;
          const update = () => navigate(updateAddress(plugin.pluginId), { state: { from } });
          if (staged.again) return box("success", `${nameOf(plugin)} is already added`, `Version ${same.version} is installed. The folder changed since.`, h("button", { type: "button", id: "open-update", class: "btn", onclick: update }, "Review it again"));
          if (staged.offer) return box("success", `${nameOf(plugin)} is already added`, `Version ${same.version} is installed, and this package holds ${version}.`, h("button", { type: "button", id: "open-update", class: "btn", onclick: update }, `Update to ${version}`));
          return box("success", `${nameOf(plugin)} is already added`, same.version !== version ? `Version ${same.version} is installed, and this package holds ${version}. ${RAISE}` : `Version ${version} is installed. ${from.kind === "local" ? "The folder holds nothing new." : RAISE}`, open);
        }
        if (!from && isListedAs(same, { source, packageName })) return box("success", `${nameOf(plugin)} is already added`, `Version ${same.version} is installed.`, open);
        return box("warning", `Another package is installed as ${plugin.pluginId}`, `${originOf(same)} has the same ID, so this one cannot be added beside it.`, open);
      };
      fill(
        plugin ? nameOf(plugin) : "Add a plugin",
        back(ADD, "Add a plugin"),
        plugin ? pluginHeading(plugin, staged ? byStaged(staged) : by(plugin)) : heading(from?.directory ?? packageName),
        h("div", { class: "stack" }, plugin && same ? installedHere() : staged ? (form ??= makeForm()) : (notice ?? h("p", { class: "muted", role: "status" }, "Fetching the package and checking it…"))),
      );
    }

    return { draw, read };
  }

  // ---- One plugin ----

  /** What stands in for a plugin that the page does not know, before and after it has read. */
  function absent(hasRead) {
    if (!hasRead || installed === null) return lost ? unreachable() : h("p", { class: "muted", role: "status" }, "Loading the plugin…");
    return box("warning", "This plugin is not installed", "It may have been removed.", h("a", { class: "btn", href: ADD }, "Add plugin"));
  }

  /** The frame of a plugin's pages, with what `content` draws for the installed plugin. */
  function pluginPage(pluginId, tab, content) {
    /** Whether the page has read since it opened, so that a plugin it does not know is not there. */
    let hasRead = false;
    return {
      async read() {
        await readInstalled();
        hasRead = true;
      },
      draw() {
        const plugin = installedPlugin(pluginId);
        if (!plugin) return fill("Plugin", back(HOME, "Plugins"), heading(pluginId), absent(hasRead));
        const address = pluginAddress(pluginId);
        const tabs = [["", "Overview"], ["/people", "People"], ["/settings", "Settings"], ["/versions", "Versions"]].map(([path, label]) => h("a", { href: address + path, "aria-current": tab === path && "page" }, label));
        // Moving the existing form into the new stack can drop focus before fill sees it.
        const focused = document.activeElement;
        fill(nameOf(plugin), back(HOME, "Plugins"), pluginHeading(plugin), h("nav", { class: "tabs-line", "aria-label": nameOf(plugin) }, tabs), h("div", { class: "stack" }, lost && unreachable(), content(plugin)));
        if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
      },
    };
  }

  const reachOf = ({ runtime }, stores) => (runtime === "wasm" ? { kind: "host-operations" } : { kind: "account", stores });

  /**
   * Lets a plugin run in a place where it waits for the owner: the place began to suit it by itself, or
   * the code there can read more than an owner allowed since Kiroshi's roles there changed.
   */
  function allow(plugin, target) {
    const key = targetKey(target);
    const { reach, confirmedStores, ownStore } = installed.targetReach.find((entry) => entry.key === key);
    const wider = plugin.runtime === "javascript" && reach.some((store) => store !== ownStore && !confirmedStores.includes(store));
    // Allowing what the code there can read lets every plugin run that waits for it.
    const waits = ({ runtime, assignedTargets }) => runtime === "javascript" && assignedTargets.some((place) => targetKey(place.target) === key && place.reason === "exposure_unconfirmed");
    const others = wider ? installed.plugins.filter((other) => other !== plugin && waits(other)) : [];
    const place = placeName(target);
    const canonical = target.kind === "controller" ? { kind: "controller" } : { kind: "agent", agentId: target.agentId, environmentId: target.environmentId };
    const words = codeCanRead({ hasFrontend: false, ...(target.kind === "controller" && { controllerReach: reachOf(plugin, reach) }) }, [{ target, reach: reachOf(plugin, reach) }]);
    ask({
      title: `Run ${nameOf(plugin)} on ${place}?`,
      content: [
        h("p", {}, wider ? "Its code can read more there than an owner has allowed." : "This place can run it now."),
        ...readable(words, "Its code can read only what the plugin declares."),
        others.length > 0 && h("p", {}, `This also starts ${listed(others.map(nameOf))}, which ${others.length === 1 ? "waits" : "wait"} for the same.`),
      ].filter(Boolean),
      label: `Run it on ${place}`,
      async act() {
        const steps = [{ kind: "placement.confirm", pluginId: plugin.pluginId, version: plugin.version, target: canonical, reach: reachOf(plugin, reach) }, ...(wider ? [{ kind: "reach.confirm", target: canonical, stores: reach }] : [])];
        for (const step of steps) {
          const answer = await change({ change: step });
          if (!answer.ok) {
            await refresh();
            return errorOf(answer).reason === "exposure_unconfirmed" ? "Something changed since you opened this. Close it and look again." : "Kiroshi did not take this. Try again.";
          }
        }
        await refresh();
      },
    });
  }

  const checks = createChecks({ request, refresh, redraw: () => shown.draw(), showToast });

  function overviewPage(pluginId) {
    /** The open form that changes where it runs. It stays as it is while the page reads. */
    let editing = null;
    const { added, updated } = history.state ?? {};

    function edit(plugin) {
      const code = h("div", {});
      const problem = h("div", {});
      const save = h("button", { type: "submit", class: "btn btn-primary" }, "Save");
      const cancel = h("button", { type: "button", class: "btn", onclick: () => close() }, "Cancel");
      const places = placesChoice({ ...plugin, servers: installed.servers, start: placesOf(pluginId), changed: update });
      function update() {
        const more = places.exposure();
        code.replaceChildren(
          ...(places.none() ? [h("p", {}, "The plugin stays installed and runs nowhere.")] : []),
          ...(more.length > 0 ? [h("h2", {}, "What its code can read in the added places"), ...readable(codeWords({}, more, plugin.places), "Only what the plugin declares.")] : []),
        );
      }
      update();
      const close = () => {
        editing = null;
        shown.draw();
        document.getElementById("change-places")?.focus();
      };
      /** The choices stay as they were sent until the answer is here. */
      const lock = (locked) => {
        for (const element of [save, cancel, places.element]) element.disabled = locked;
      };
      async function submit() {
        lock(true);
        const confirm = places.exposure();
        const answer = await change({ change: { kind: "plugin.place", pluginId, places: places.value() }, ...(confirm.length > 0 && { confirm }) });
        if (answer.ok && answer.body.outcome !== "confirmation_required") {
          await readInstalled();
          close();
          return showToast("Saved where it runs.");
        }
        const { reason } = errorOf(answer);
        if (answer.ok || ["stale_confirmation", "unknown_agent"].includes(reason)) {
          await readInstalled();
          edit(installedPlugin(pluginId));
          return editing.problem.replaceChildren(box("warning", "Look at this once more", "The places changed since you opened this. Nothing was saved."));
        }
        lock(false);
        problem.replaceChildren(reason === "unreachable" ? box("error", "Kiroshi does not answer", "Nothing was saved. Try again.") : box("error", "Nothing was saved", errorOf(answer).message));
      }
      const element = h(
        "form",
        { onsubmit: (event) => { event.preventDefault(); if (!save.disabled) void submit(); } },
        problem,
        places.element,
        code,
        h("div", { class: "actions form-actions" }, save, cancel),
      );
      editing = { element, problem };
      shown.draw();
      document.getElementById(placesOf(pluginId) === "everywhere" ? "places-everywhere" : "places-chosen")?.focus();
    }

    function where(plugin) {
      if (editing) return h("section", { class: "panel" }, editing.element);
      const isPlaced = ({ target }) => plugin.assignedTargets.some((place) => targetKey(place.target) === targetKey(target));
      // Everywhere it can run leaves out a place that cannot run it, which an owner has to know of.
      const unfit = placesOf(pluginId) === "everywhere" ? plugin.places.filter((place) => place.state === "incompatible" && !isPlaced(place)).map(({ target }) => ({ target, reason: "incompatible" })) : [];
      const shownPlaces = [...plugin.assignedTargets, ...unfit];
      const requirement = new Map(plugin.places.map(({ target, requirement: needs }) => [targetKey(target), needs]));
      const row = (place) => {
        const { target } = place;
        const { tone: kind, label, detail, action } = plugin.trust.revokedAt ? { tone: "error", label: "Stopped" } : (checks.stateOn(plugin, target) ?? placeState(place, requirement.get(targetKey(target))));
        return h(
          "li",
          { class: "place" },
          icon(target.kind === "controller" ? "controller" : "server"),
          h("span", {}, placeName(target), h("span", { class: "muted" }, detail ?? placeKind(target))),
          h("span", { class: "place-state" }, tone(kind, label), action, place.reason === "exposure_unconfirmed" && h("button", { type: "button", class: "btn", id: `allow-${targetKey(target)}`, onclick: () => allow(plugin, target) }, "Review", h("span", { class: "visually-hidden" }, ` ${placeName(target)}`))),
        );
      };
      return h(
        "section",
        { class: "panel" },
        h("h2", {}, "Where it runs"),
        placesOf(pluginId) === "everywhere" ? h("p", { class: "muted" }, "Everywhere it can run") :
          placesOf(pluginId).filter(({ kind }) => kind === "tag").map(({ tag }) => h("p", { class: "muted" }, `Every server in “${tag}”`)),
        shownPlaces.length > 0 ? h("ul", { class: "plain places" }, shownPlaces.map(row)) : h("p", {}, "It runs nowhere."),
        h("button", { type: "button", id: "change-places", class: "btn", onclick: () => edit(plugin) }, "Change where it runs"),
        sharedRules(pluginId, installed, request, refresh),
      );
    }

    return pluginPage(pluginId, "", (plugin) => {
      const view = peopleView(pluginId);
      view.draw();
      const busy = plugin.assignedTargets.some(({ reason }) => reason === "reconciling");
      const confirmation = (text) => [
        h("p", {}, text),
        plugin.uses.includes("agent.tools") && h("p", {}, "In an open thread, choose ", h("a", {
          href: "https://wyrd.foo/docs/kiroshi/use-plugins#use-new-tools-in-a-thread-that-is-already-running",
          target: "_blank", rel: "noopener noreferrer",
        }, "Restart agent session"), " in T3 Code’s command palette to get the new tools."),
      ];
      const next = added === "required" ? "It is on for everyone and nobody can turn it off." : added === "on" ? "It is on for everyone who is signed in to T3 Code, and each person can turn it off." : "Everyone finds it in T3 Code, under Settings, Plugins, and can turn it on there.";
      return [
        added === plugin.use && !busy && box("success", `${nameOf(plugin)} is added`, confirmation(next), added === "required" && plugin.setup?.ready === false && h("a", { class: "btn", href: `${pluginAddress(pluginId)}/people` }, "Check who is ready")),
        updated === plugin.version && !busy && box("success", `${nameOf(plugin)} ${updated} is installed`, confirmation("The places below use it now. A server that is offline gets it when it is back.")),
        plugin.trust.revokedAt && box("error", `${nameOf(plugin)} is stopped`, `An owner no longer trusts this version. Remove it, or install a newer version from Versions.`),
        plugin.update && box("info", `${plugin.update.version} is available`, `You have ${plugin.version}.`, h("a", { class: "btn btn-primary", id: "open-update", href: updateAddress(pluginId) }, `Update to ${plugin.update.version}`), "update"),
        !plugin.update && plugin.incompatibleUpdate && box("info", `${plugin.incompatibleUpdate.version} needs a newer Kiroshi`, `You have ${plugin.version}, which keeps working. Update Kiroshi before updating this plugin.`),
        where(plugin),
        view.form,
        usesPanel(plugin),
      ];
    });
  }

  /** Where a newer version comes from, when it is not npm. */
  function whereNewer({ kind, organization, registryUrl }) {
    const source = sourceOf({ kind, organization, registryUrl });
    if (source === "npm") return null;
    if (source) return h("p", { class: "muted" }, `Kiroshi looks for newer versions while ${organization} is among the organizations under `, h("a", { href: ADD }, "Add a plugin"), ".");
    return null;
  }

  function versionsPage(pluginId) {
    function remove(plugin) {
      const name = nameOf(plugin);
      const { total } = plugin.people;
      ask({
        title: `Remove ${name}?`,
        content: [h("p", {}, `It stops for ${total === 1 ? "you, the only person here" : `all ${counted(total, "person", "people")}`}. Their settings are kept, in case you add it again.`)],
        label: `Remove ${name}`,
        danger: true,
        async act() {
          const answer = await request(`plugins/${pluginId}`, { method: "DELETE" });
          if (answer.ok || errorOf(answer).reason === "unknown_plugin") {
            navigate(HOME);
            showToast(`${name} is removed.`);
            return undefined;
          }
          const { reason, names, message } = errorOf(answer);
          if (reason === "plugin_in_policy") return [`Shared rules include this plugin: ${listed(names)}. `, h("a", { href: pluginAddress(pluginId) }, "Take it out under Where it runs first"), "."];
          if (reason === "incompatible_upgrade") return `${listed(names.map((id) => nameOf(installed.plugins.find((other) => other.pluginId === id) ?? { pluginId: id })))} ${names.length === 1 ? "needs" : "need"} it. Remove that first.`;
          return reason === "unreachable" ? "Kiroshi does not answer. Nothing was removed." : message;
        },
      });
    }

    return pluginPage(pluginId, "/versions", (plugin) => {
      const name = nameOf(plugin);
      const { owner, repository } = plugin.source;
      return [
        h(
          "section",
          { class: "panel" },
          h("h2", {}, "Versions"),
          h(
            "table",
            { class: "versions" },
            h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Version"), h("th", { scope: "col" }, "State"), h("th", { scope: "col" }, h("span", { class: "visually-hidden" }, "Action")))),
            h(
              "tbody",
              {},
              plugin.update && !plugin.newerVersions?.includes(plugin.update.version) && h("tr", {}, h("td", {}, plugin.update.version), h("td", {}, "Newest"), h("td", {}, h("a", { class: "btn", href: updateAddress(pluginId) }, "Review update"))),
              !plugin.update && plugin.incompatibleUpdate && !plugin.newerVersions?.includes(plugin.incompatibleUpdate.version) && h("tr", {}, h("td", {}, plugin.incompatibleUpdate.version), h("td", {}, "Needs a newer Kiroshi"), h("td", { class: "muted" }, "Update Kiroshi first")),
              (plugin.newerVersions ?? []).map((version) =>
                h("tr", {}, h("td", {}, version), h("td", {}, "On the Controller"), h("td", {}, h("button", { type: "button", class: "btn", onclick: () => packages.kept(plugin, version) }, `Use ${version}`)))),
              h("tr", {}, h("td", {}, plugin.version), h("td", {}, tone("success", "Installed")), h("td", {})),
            ),
          ),
          whereNewer(plugin.source),
          plugin.source.version && h("p", { class: "muted" }, countedInstall(plugin.source, plugin.version)),
          h("button", { type: "button", class: "btn-quiet", id: "package-version-add", onclick: () => packages.open(plugin) }, "Install from a folder or registry"),
        ),
        h(
          "section",
          { class: "panel" },
          h("h2", {}, "Where it comes from"),
          h("p", {}, plugin.packageName),
          by({ packageName: plugin.packageName, version: plugin.version, owner, repository }, { source: sourceName(plugin.source), isListed: owner !== undefined }),
        ),
        h("section", { class: "panel" }, h("h2", {}, "Remove it"), h("p", {}, `${name} stops for everyone at once.`), h("button", { type: "button", id: "remove", class: "btn btn-danger", onclick: () => remove(plugin) }, `Remove ${name}`)),
      ];
    });
  }

  const peopleViews = new Map();
  function peopleView(pluginId) {
    if (!peopleViews.has(pluginId)) peopleViews.set(pluginId, createPeople({ pluginId, configuration, request, errorOf, installed: () => installedPlugin(pluginId), readInstalled }));
    return peopleViews.get(pluginId);
  }

  function peoplePage(pluginId) {
    const view = peopleView(pluginId);
    const frame = pluginPage(pluginId, "/people", () => [view.form, view.progress]);
    let around = null;
    return {
      async read() {
        await frame.read();
        if (installedPlugin(pluginId)) await view.read();
      },
      draw() {
        const plugin = installedPlugin(pluginId);
        if (plugin) view.draw();
        const now = JSON.stringify([lost, plugin?.pluginId, plugin?.configuration, plugin?.icon]);
        if (!plugin || now !== around) frame.draw();
        around = now;
      },
      refreshProgress(options) {
        if (installedPlugin(pluginId)) void view.refreshPeople(options);
      },
    };
  }

  /** The settings of each plugin that was opened. What an owner has not saved is still there when they come back. */
  const settingsViews = new Map();
  function settingsPage(pluginId) {
    if (!settingsViews.has(pluginId)) settingsViews.set(pluginId, createSettings({ pluginId, installed: () => installedPlugin(pluginId), configuration, request, errorOf }));
    const view = settingsViews.get(pluginId);
    const frame = pluginPage(pluginId, "/settings", () => view.element);
    let around = null;
    return {
      leave: view.leave,
      async read() {
        await frame.read();
        if (installedPlugin(pluginId)) await view.read();
      },
      draw() {
        const plugin = installedPlugin(pluginId);
        if (plugin) view.draw();
        // The page around the form is drawn again only when it changed, so that typing goes on.
        const now = JSON.stringify([lost, plugin?.pluginId, plugin?.configuration, plugin?.icon]);
        if (!plugin || now !== around) frame.draw();
        around = now;
      },
    };
  }

  const updatePage = (pluginId) =>
    createUpdatePage({ installed: installedPlugin, absent, placesOf, configuration, request, errorOf, readInstalled, isLost: () => lost, unreachable, refresh, fill, navigate }, pluginId, history.state?.from);

  const PAGES = [
    [/^\/controller\/plugins\/add$/u, listPage],
    [/^\/controller\/plugins\/add\/package$/u, () => (history.state?.from ? addPage(undefined, history.state.from.packageName, history.state.from) : listPage())],
    [/^\/controller\/plugins\/add\/(npm|github:[a-z0-9-]+)\/(.+)$/u, addPage],
    [/^\/controller\/plugins\/([^/]+)$/u, overviewPage],
    [/^\/controller\/plugins\/([^/]+)\/people$/u, peoplePage],
    [/^\/controller\/plugins\/([^/]+)\/settings$/u, settingsPage],
    [/^\/controller\/plugins\/([^/]+)\/versions$/u, versionsPage],
    [/^\/controller\/plugins\/([^/]+)\/update$/u, updatePage],
  ];

  return {
    /** Shows the page an address names. Only a service owner has more than the list of installed plugins. */
    open(address) {
      if (isOwner()) {
        for (const [pattern, make] of PAGES) {
          const match = pattern.exec(address);
          if (match) return open(make(...match.slice(1).map(decodeURIComponent)));
        }
      }
      return open({ draw: drawHome, read: readInstalled });
    },
    /** Reads what the page shows again, after a change somewhere. */
    refresh,
    refreshProgress: (options) => shown.refreshProgress?.(options),
    /** Forgets everything, for the next person who signs in. */
    reset() {
      reads += 1;
      latestRead = undefined;
      installed = null;
      lost = false;
      settingsViews.clear();
      peopleViews.clear();
      shown = { draw() {}, async read() {} };
      page.replaceChildren();
    },
  };
}
