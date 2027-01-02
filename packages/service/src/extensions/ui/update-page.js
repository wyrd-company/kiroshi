// The page that updates one plugin: what is new, what changes for people, the servers and team settings it does
// not fit, and one button.
import { createCorrections } from "./corrections.js";
import { box, h, heading, icon } from "./dom.js";
import { notes } from "./notes.js";
import { ADD, back, byStaged, HOME, mark, newId, pluginAddress } from "./pieces.js";
import { closed, codeRuns, countedInstall, useLines, lacks, listed, nameOf, organizationOf, originOf, placeName, publisherOf, remedy, siteOf, sourceOf, targetKey, whyNot, whyUnread } from "./words.js";

/** What an author does with a package that holds the version that is installed. */
export const RAISE = "To install a change, give it a higher version.";

/**
 * - `from` is the folder or the registry that an owner chose, and undefined for the update that Kiroshi found.
 * - `installed` gives the plugin as the Controller last said, and `absent` what the page shows without one.
 * - `placesOf` says where an owner runs a plugin: `everywhere` or the places chosen.
 * - The rest is what `createPluginPages` has for each of its pages.
 */
export function createUpdatePage({ installed, absent, placesOf, configuration, request, errorOf, readInstalled, isLost, unreachable, refresh, fill, navigate }, pluginId, from) {
  /** What the Controller found in the new version's package, and the form that shows it. The form stays as it is while the page draws itself again. */
  let staged = null;
  let form = null;
  let corrections = null;
  let notice = null;
  let sent = {};
  /** Whether an answer is on its way: to the request that fetches the package, or to the update. */
  let staging = null;
  let updating = false;
  let hasRead = false;

  const retry = () => h("button", { type: "button", id: "retry", class: "btn", onclick: () => void again() }, "Try again");
  function again() {
    notice = null;
    draw();
    return refresh();
  }

  /** Why the Controller did not take the new version. The installed one runs in each case. */
  function refused({ code, reason, names = [], message }) {
    const { version, source: origin } = installed(pluginId);
    const source = sourceOf(origin) ?? "npm";
    const works = `${version} keeps working. Nothing was changed.`;
    const others = names.filter((name) => name !== pluginId && !name.startsWith(`${pluginId}@`));
    const isVersionConflict = names.some((name) => name.includes("@"));
    const known = {
      unreachable: () => unreachable(again),
      source_unreachable: () => box("warning", `${siteOf(source)} is not available right now`, works, retry()),
      source_refused: () => box("warning", `GitHub needs another token for ${organizationOf(source)}`, `Enter it under Add a plugin, beside the organization's name. ${works}`, h("a", { class: "btn", href: ADD }, "Add a plugin")),
      unknown_version: () => box("warning", `This version is no longer on ${siteOf(source)}`, works, retry()),
      invalid_package: () => box("error", "This version cannot be installed", `${staged ? "Its code does not start. The Controller's log says why." : "Its package is damaged, or its code does not start."} ${works}`, staged && from && retry()),
      incompatible_upgrade: () => staged && others.length > 0
        ? box("error", "This version does not fit here", `It does not suit ${listed(others)}, which it needs or which needs it. ${works}`)
        : box("error", "This version needs a newer Kiroshi", `${from && !staged && message ? `${closed(message)} ` : ""}Update Kiroshi before installing this version. ${works}`, from && retry()),
    };
    // Only the person who chose a folder or a registry can put right what is wrong there, so they read what it is.
    if (from && !staged && reason !== "unreachable" && !(reason === "incompatible_upgrade" && !isVersionConflict)) return box("error", ...whyUnread({ code, message }, from, "This version cannot be installed", works), retry());
    return (known[reason] ?? (() => box("error", "The update was not installed", message ?? works)))();
  }

  /** Makes the form for the team settings that the staged version does not accept, from those the page last read. */
  function correct(conflicts = staged.conflicts) {
    form = null;
    corrections = conflicts.length > 0 || corrections ? createCorrections({ pluginId, version: staged.plugin.version, schema: staged.configuration, team: configuration().base.latest, conflicts, before: corrections }) : null;
    if (corrections?.rows.size === 0) corrections = null;
  }

  /** Why the package that an owner chose is no newer version of this plugin, or undefined when it is one. */
  function misfit({ plugin: brought, installed: same, offer }) {
    const { version } = installed(pluginId);
    const other = h("a", { class: "btn", href: `${pluginAddress(pluginId)}/versions` }, "Back to Versions");
    if (brought.pluginId !== pluginId) return box("warning", "This package holds another plugin", `It is ${nameOf(brought)} (${brought.pluginId}). Nothing was changed.`, other);
    if (!same) return box("warning", "This package comes from somewhere else", `The installed plugin is ${originOf(installed(pluginId))}, and takes versions only from there. Nothing was changed.`, other);
    if (offer) return undefined;
    if (from.kind === "local" && brought.version === version) return box("info", "Nothing changed in the folder", `It holds exactly what is installed, ${version}.`, retry());
    return box("warning", `${brought.version} is not newer`, `Version ${version} is installed. ${RAISE}`, other);
  }

  async function stage(version) {
    const answer = await request("plugins/stage", { method: "POST", body: from ?? { pluginId, version } });
    staged = answer.ok ? answer.body : null;
    form = null;
    if (staged === null) {
      const error = errorOf(answer);
      await readInstalled();
      // Somebody else updated or removed it meanwhile, which the page shows by itself.
      if (installed(pluginId) && (from || installed(pluginId).update?.version === version)) notice = refused(error);
      return;
    }
    if (from && installed(pluginId)) {
      const why = misfit(staged);
      if (why) return void ([staged, notice] = [null, why]);
    }
    correct();
  }

  async function read() {
    if (updating) return;
    await readInstalled();
    hasRead = true;
    const plugin = installed(pluginId);
    if (staged && staged.installed !== plugin?.version) staged = form = null;
    // The team settings changed since they were corrected here.
    const { revision } = configuration().base.latest;
    if (staged && corrections && corrections.revision !== revision) {
      if (staged.baseRevision === revision) correct();
      else if (staged.baseRevision < revision) staged = form = null;
    }
    if (isLost() || !plugin || !(from || plugin.update) || staged || notice) return;
    // One request at a time: another one would fetch the package again and replace the form.
    await (staging ??= stage(plugin.update?.version).finally(() => (staging = null)));
  }

  /** The places that the new version leaves, why, and what an owner can do about each. */
  function blockedBox(plugin, version) {
    const { blocked, offer } = staged;
    const name = nameOf(plugin);
    const remains = plugin.assignedTargets.length + offer.adds.length > blocked.length;
    const current = placesOf(pluginId);
    const narrowed = current === "everywhere" && offer.places !== "everywhere";
    const dropped = !Array.isArray(current) || !Array.isArray(offer.places) ? [] :
      current.filter(({ kind, tag }) => kind === "tag" && !offer.places.some((place) => place.tag === tag)).map(({ tag }) => `“${tag}”`);
    const names = listed(blocked.map(({ target }) => placeName(target)));
    const why = ({ target, reason, requirement }) => (reason === "not_meant" ? whyNot({ target, state: reason }) : lacks(requirement));
    const fixes = blocked.flatMap(({ target, requirement }) => {
      const fix = remedy(target, requirement);
      return fix ? [`${fix}, then come back here.`] : [];
    });
    const policies = [...new Set(blocked.flatMap(({ policies: kept }) => kept))];
    const leave = policies.length > 0
      ? ["These shared rules also run it there: ", listed(policies), ". ", h("a", { href: pluginAddress(pluginId) }, "Change them first"), ", then come back here."]
      : [`Stop using ${name} on ${names}. ${remains ? "It keeps working everywhere else." : "It then runs nowhere until you choose another place."}${narrowed ? " It does not start by itself on servers you add later: you choose them on its page." : ""}`];
    return box("warning", `${version} cannot run on ${names}`, [
      ...(blocked.length > 1 ? blocked.map((place) => h("p", {}, `${placeName(place.target)}: ${why(place)}.`)) : [h("p", {}, `${why(blocked[0])}.`)]),
      !policies.length && dropped.length > 0 && h("p", {}, `Updating removes ${listed(dropped)} from the places you chose. Servers that can still run the plugin keep it, but new members of those groups won’t get it automatically.`),
      h("p", {}, "Nothing changes until you choose:"),
      h("ul", {}, [...fixes, leave].map((line) => h("li", {}, line))),
    ]);
  }

  function newsPanel({ source: listedIn, packageName, repository, version }) {
    const organization = listedIn && organizationOf(listedIn);
    const page = organization === undefined ? `https://www.npmjs.com/package/${packageName}/v/${version}` : `https://github.com/orgs/${organization}/packages/npm/package/${packageName.split("/")[1]}`;
    const source = repository ?? page;
    const several = staged.notes.length > 1;
    return h(
      "section",
      { class: "panel notes" },
      h("h2", {}, "What's new"),
      staged.notes.length > 0
        ? staged.notes.map((news) => [several && h("h3", {}, news.version), notes(news.text, several ? "h4" : "h3")])
        : h("p", {}, "Its author wrote no notes for this version. ", listedIn && [h("a", { href: source, target: "_blank", rel: "noopener noreferrer" }, repository ? "Look at its source" : `Look at it on ${siteOf(listedIn)}`), "."]),
    );
  }

  /** What changes for people and where the plugin runs. */
  function changesPanel() {
    const { installed: before, plugin: { uses }, settings, blocked, offer } = staged;
    const previous = installed(pluginId);
    const line = (symbol, label, text) => h("li", {}, icon(symbol), h("span", {}, h("b", {}, label), " ", text));
    const changes = [
      ...useLines({ ...staged.plugin, uses: uses.filter((name) => !previous.uses.includes(name)) }).map((text) => line("add", "New:", text)),
      ...settings.map(({ key, title }) => line("add", "Each person can fill in:", title ?? key)),
      ...useLines({ ...previous, uses: previous.uses.filter((name) => !uses.includes(name)) }).map((text) => line("remove", "No longer:", text)),
      ...(offer.adds.length ? [line("add", "Starts to run on:", listed(offer.adds.map(placeName)))] : []),
      ...blocked.map(({ target }) => line("remove", "Stops running on:", placeName(target))),
    ];
    return h(
      "section",
      { class: "panel" },
      h("h2", {}, "What it uses"),
      changes.length > 0 ? h("ul", { class: "changes" }, changes) : h("p", {}, `The same as ${before}. Nobody has to do anything.`),
    );
  }

  function makeForm(plugin) {
    const name = nameOf(plugin);
    const { plugin: published, blocked, offer } = staged;
    const { version } = published;
    const stops = blocked.length > 0;
    const isKept = blocked.some(({ policies }) => policies.length > 0);
    const label = staged.again && !stops ? "Install again" : stops ? `Stop on ${listed(blocked.map(({ target }) => placeName(target)))} and update` : `Update to ${version}`;
    const button = h("button", { type: "submit", id: "update", class: "btn btn-primary" }, label);
    // Beside the button, where the person who pressed it looks.
    const problem = h("div", {}, notice);

    async function submit() {
      const wrong = corrections?.check();
      if (wrong) return wrong.focus();
      const base = corrections?.base();
      const body = {
        stagedId: staged.stagedId,
        ...(offer.places && { places: offer.places }),
        ...(base && { base }),
        confirm: offer.confirm,
        expectedRevision: staged.revision,
        expectedBaseRevision: base ? corrections.revision : staged.baseRevision,
      };
      // Sending the same form again after a lost answer finds what the first one did.
      if (JSON.stringify(sent.body) !== JSON.stringify(body)) sent = { requestId: newId(), body };
      updating = true;
      button.disabled = true;
      if (corrections) corrections.element.disabled = true;
      button.replaceChildren(staged.again ? "Installing…" : "Updating…");
      problem.replaceChildren();
      notice = null;
      const answer = await request("plugins/update", { method: "POST", body: { requestId: sent.requestId, ...body } });
      updating = false;
      if (answer.ok) {
        await readInstalled();
        return navigate(pluginAddress(pluginId), { state: { updated: version } });
      }
      button.disabled = false;
      if (corrections) corrections.element.disabled = false;
      await takeRefusal(errorOf(answer));
      draw();
      return document.getElementById(staged ? "update" : "retry")?.focus();
    }

    /** Shows what an update was refused for, and what is true now. */
    async function takeRefusal(error) {
      form = null;
      if (error.conflicts) {
        if (corrections) corrections.refuse(error.conflicts);
        else correct(error.conflicts);
        return void (notice = box("warning", "Some of your team settings still do not fit", "Look at them again. Nothing was changed yet."));
      }
      const places = new Set(staged.places.map(({ target }) => targetKey(target)));
      const isOutdated = ["exposure_unconfirmed", "revision_conflict", "unknown_version", "unknown_agent", "unknown_plugin", "runtime_unknown"].includes(error.reason) || error.names?.some((target) => places.has(target));
      if (!isOutdated) {
        notice = error.reason === "unreachable" ? box("error", "Kiroshi does not answer", "Press the button again. The update is not installed twice.") : refused(error);
        // Its author changes the folder now, so trying again has to read it again.
        if (from && error.reason === "invalid_package") staged = null;
        return;
      }
      // Something else changed since this page was read, or the Controller started again and dropped the package.
      await readInstalled();
      if (!installed(pluginId) || !(from || installed(pluginId).update)) return;
      await stage(version);
      notice ??= box("warning", "Look at this once more", "Something changed since you opened this page. What it shows is up to date now, and nothing was changed yet.");
    }

    return h(
      "form",
      { class: "stack plugin-form", onsubmit: (event) => { event.preventDefault(); if (!button.disabled) void submit(); } },
      stops && blockedBox(plugin, version),
      !(staged.again && staged.notes.length === 0) && newsPanel(published),
      changesPanel(),
      corrections && h("section", { class: "panel" }, corrections.element),
      !isKept && h("p", { class: "muted" }, `${codeRuns(staged.controllerReach)}Install it only if you trust ${publisherOf(published) ?? "its author"}. You cannot go back to ${staged.again ? "what is installed now" : plugin.version} afterwards.`),
      problem,
      h("div", { class: "actions" }, h("a", { class: "btn", href: pluginAddress(pluginId) }, stops ? `Keep ${plugin.version}` : "Not now"), !isKept && button),
    );
  }

  function draw() {
    if (updating) return;
    const plugin = installed(pluginId);
    if (!plugin) return fill("Update", back(HOME, "Plugins"), heading(pluginId), absent(hasRead));
    const name = nameOf(plugin);
    const link = back(pluginAddress(pluginId), name);
    if (!from && !plugin.update) {
      return fill(
        `Update ${name}`,
        link,
        heading(`Update ${name}`),
        isLost()
          ? unreachable()
          : plugin.incompatibleUpdate
            ? box("info", `${plugin.incompatibleUpdate.version} needs a newer Kiroshi`, `You have ${plugin.version}, which keeps working. Update Kiroshi before updating this plugin.`)
            : box("success", `${name} has no update`, `You have ${plugin.version}, and Kiroshi knows no newer version.`),
      );
    }
    const version = staged?.plugin.version ?? (from ? undefined : plugin.update.version);
    fill(
      `Update ${name}`,
      link,
      h("div", { class: "page-head plugin-head" }, mark(staged?.plugin ?? plugin, true), h("div", {}, h("h1", { id: "page-title", tabindex: "-1" }, staged?.again ? `Install ${name} again` : `Update ${name}${version ? ` to ${version}` : ""}`), h("p", {}, `You have ${plugin.version}. `, staged?.again && countedInstall(staged.source, version)), staged && byStaged(staged))),
      h("div", { class: "stack" }, staged ? (form ??= makeForm(plugin)) : (notice ?? h("p", { class: "muted", role: "status" }, "Fetching the new version and checking it…"))),
    );
  }

  return { draw, read };
}
