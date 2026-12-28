// The page that updates one plugin: what is new, what changes for people and what the new code can read, the
// servers and team settings it does not fit, and one button.
import { createCorrections } from "./corrections.js";
import { box, h, heading, icon, readable } from "./dom.js";
import { notes } from "./notes.js";
import { advanced, back, by, codeWords, HOME, mark, newId, pluginAddress } from "./pieces.js";
import { accessText, counted, exposureOf, lacks, listed, nameOf, placeName, targetKey, whyNot } from "./words.js";

/**
 * - `installed` gives the plugin as the Controller last said, and `absent` what the page shows without one.
 * - `placesOf` says where an owner runs a plugin: `everywhere` or the places chosen.
 * - The rest is what `createPluginPages` has for each of its pages.
 */
export function createUpdatePage({ installed, absent, placesOf, configuration, request, errorOf, readInstalled, isLost, unreachable, refresh, fill, navigate }, pluginId) {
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
  function refused({ reason, names = [], message }) {
    const { version } = installed(pluginId);
    const works = `${version} keeps working. Nothing was changed.`;
    const others = names.filter((name) => name !== pluginId && !name.startsWith(`${pluginId}@`));
    const known = {
      unreachable: () => unreachable(again),
      source_unreachable: () => box("warning", "npm is not available right now", works, retry()),
      unknown_version: () => box("warning", "This version is no longer on npm", works, retry()),
      invalid_package: () => box("error", "This version cannot be installed", `Its package is damaged, or its code does not start. ${works}`),
      incompatible_upgrade: () => box("error", "This version does not fit here", `${others.length > 0 ? `It does not suit ${listed(others)}, which it needs or which needs it.` : "It needs another version of Kiroshi."} ${works}`),
    };
    return (known[reason] ?? (() => box("error", "The update was not installed", message ?? works)))();
  }

  /** Makes the form for the team settings that the staged version does not accept, from those the page last read. */
  function correct(conflicts = staged.conflicts) {
    form = null;
    corrections = conflicts.length > 0 || corrections ? createCorrections({ pluginId, version: staged.plugin.version, schema: staged.configuration, team: configuration().base.latest, conflicts, before: corrections }) : null;
    if (corrections?.rows.size === 0) corrections = null;
  }

  async function stage(version) {
    const answer = await request("plugins/stage", { method: "POST", body: { pluginId, version } });
    staged = answer.ok ? answer.body : null;
    form = null;
    if (staged === null) {
      const error = errorOf(answer);
      await readInstalled();
      // Somebody else updated or removed it meanwhile, which the page shows by itself.
      if (installed(pluginId)?.update?.version === version) notice = refused(error);
      return;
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
    if (isLost() || !plugin?.update || staged || notice) return;
    // One request at a time: another one would fetch the package again and replace the form.
    await (staging ??= stage(plugin.update.version).finally(() => (staging = null)));
  }

  /** Where the plugin runs after the update: as the request names it when that changes, which targets that are, and whether any remains. */
  function placesAfter(plugin) {
    const chosen = placesOf(pluginId);
    const everywhere = chosen === "everywhere";
    const left = staged.blocked.map(({ target }) => targetKey(target));
    const remains = plugin.assignedTargets.some(({ target }) => !left.includes(targetKey(target)));
    // A version that is not meant for one kind of place still runs everywhere it can.
    if (everywhere && staged.blocked.every(({ reason }) => reason === "not_meant")) return { ...(left.length > 0 && { places: "everywhere" }), runs: () => true, remains };
    const keys = (everywhere ? plugin.assignedTargets.map(({ target }) => target) : chosen).map(targetKey).filter((key) => !left.includes(key));
    return {
      ...(left.length > 0 && { places: keys.map((key) => (key === "controller" ? { kind: "controller" } : { kind: "agent", agentId: key })) }),
      runs: ({ target }) => keys.includes(targetKey(target)),
      remains,
      narrowed: everywhere,
    };
  }

  /** The places that the new version leaves, why, and what an owner can do about each. */
  function blockedBox(name, version, { remains, narrowed }) {
    const { blocked } = staged;
    const names = listed(blocked.map(({ target }) => placeName(target)));
    const why = ({ target, reason, requirement }) => (reason === "not_meant" ? whyNot({ target, state: reason }) : lacks(requirement));
    const fixes = blocked.flatMap(({ target, requirement }) => {
      const what = { node: "Node.js", "host-api": "Kiroshi", "backend-contract": "Kiroshi" }[requirement?.kind];
      return what ? [`Update ${what} on ${placeName(target)}, then come back here.`] : [];
    });
    const policies = [...new Set(blocked.flatMap(({ policies: kept }) => kept))];
    const leave = policies.length > 0
      ? ["Your own choices under Advanced also run it there: ", listed(policies), ". ", h("a", { href: advanced("policies") }, "Change them first"), ", then come back here."]
      : [`Stop using ${name} on ${names}. ${remains ? "It keeps working everywhere else." : "It then runs nowhere until you choose another place."}${narrowed ? " It does not start by itself on servers you add later: you choose them on its page." : ""}`];
    return box("warning", `${version} cannot run on ${names}`, [
      ...(blocked.length > 1 ? blocked.map((place) => h("p", {}, `${placeName(place.target)}: ${why(place)}.`)) : [h("p", {}, `${why(blocked[0])}.`)]),
      h("p", {}, "Nothing changes until you choose:"),
      h("ul", {}, [...fixes, leave].map((line) => h("li", {}, line))),
    ]);
  }

  function newsPanel({ packageName, repository, version }) {
    const source = repository ?? `https://www.npmjs.com/package/${packageName}/v/${version}`;
    const several = staged.notes.length > 1;
    return h(
      "section",
      { class: "panel notes" },
      h("h2", {}, "What's new"),
      staged.notes.length > 0
        ? staged.notes.map((news) => [several && h("h3", {}, news.version), notes(news.text, several ? "h4" : "h3")])
        : h("p", {}, "Its author wrote no notes for this version. ", h("a", { href: source, target: "_blank", rel: "noopener noreferrer" }, repository ? "Look at its source" : "Look at it on npm"), "."),
    );
  }

  /** What changes for people, and what the new version's code can read. */
  function changesPanel(name, runs) {
    const { installed: before, access, settings, peopleToAsk, grows, places } = staged;
    const line = (symbol, label, text) => h("li", {}, icon(symbol), h("span", {}, h("b", {}, label), " ", text));
    const changes = [
      ...access.required.map((permission) => line("add", "New:", accessText(permission, pluginId))),
      ...access.optional.map((permission) => line("add", "New, only if they also allow it:", accessText(permission, pluginId))),
      ...settings.map(({ key, title }) => line("add", "Each person can fill in:", title ?? key)),
      ...access.removed.map((permission) => line("remove", "No longer:", accessText(permission, pluginId))),
    ];
    const asked = peopleToAsk > 0 ? ` ${counted(peopleToAsk, "other person is", "other people are")} asked to allow it, and ${name} waits for each of them until then.` : "";
    const more = [...(grows.includes("browser-bundle") ? [`${before} had no part in T3 Code.`] : []), ...(grows.includes("javascript") ? [`${before} could read only what each person allowed it.`] : [])];
    return h(
      "section",
      { class: "panel" },
      h("h2", {}, "What it can do"),
      changes.length > 0 ? h("ul", { class: "changes" }, changes) : h("p", {}, `The same as ${before}. Nobody has to do anything.`),
      access.required.length > 0 && h("p", { class: "muted" }, `Updating allows it for you.${asked}`),
      h("h3", {}, "What its code can read"),
      more.length > 0 && box("warning", "More than before", more.join(" ")),
      readable(codeWords(staged, exposureOf(places, runs), places)),
    );
  }

  function makeForm(plugin) {
    const name = nameOf(plugin);
    const { plugin: published, blocked } = staged;
    const { version } = published;
    const after = placesAfter(plugin);
    const stops = blocked.length > 0;
    const isKept = blocked.some(({ policies }) => policies.length > 0);
    const label = stops ? `Stop on ${listed(blocked.map(({ target }) => placeName(target)))} and update` : `Update to ${version}`;
    const button = h("button", { type: "submit", id: "update", class: "btn btn-primary" }, label);
    // Beside the button, where the person who pressed it looks.
    const problem = h("div", {}, notice);

    async function submit() {
      let base;
      try {
        base = corrections?.base();
      } catch (error) {
        if (error instanceof SyntaxError) return;
        throw error;
      }
      const body = {
        stagedId: staged.stagedId,
        ...(after.places && { places: after.places }),
        ...(base && { base }),
        confirm: exposureOf(staged.places, after.runs),
        expectedRevision: staged.revision,
        expectedBaseRevision: base ? corrections.revision : staged.baseRevision,
      };
      // Sending the same form again after a lost answer finds what the first one did.
      if (JSON.stringify(sent.body) !== JSON.stringify(body)) sent = { requestId: newId(), body };
      updating = true;
      button.disabled = true;
      if (corrections) corrections.element.disabled = true;
      button.replaceChildren("Updating…");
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
      document.getElementById("update")?.focus();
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
      if (!isOutdated) return void (notice = error.reason === "unreachable" ? box("error", "Kiroshi does not answer", "Press the button again. The update is not installed twice.") : refused(error));
      // Something else changed since this page was read, or the Controller started again and dropped the package.
      await readInstalled();
      if (!installed(pluginId)?.update) return;
      await stage(version);
      notice ??= box("warning", "Look at this once more", "Something changed since you opened this page. What it shows is up to date now, and nothing was changed yet.");
    }

    return h(
      "form",
      { class: "stack", onsubmit: (event) => { event.preventDefault(); if (!button.disabled) void submit(); } },
      stops && blockedBox(name, version, after),
      newsPanel(published),
      changesPanel(name, after.runs),
      corrections && h("section", { class: "panel" }, corrections.element),
      problem,
      h("div", { class: "actions" }, !isKept && button, h("a", { class: "btn", href: pluginAddress(pluginId) }, stops ? `Keep ${plugin.version}` : "Not now"), !isKept && h("span", { class: "muted" }, `You cannot go back to ${plugin.version} afterwards.`)),
    );
  }

  function draw() {
    if (updating) return;
    const plugin = installed(pluginId);
    if (!plugin) return fill("Update", back(HOME, "Plugins"), heading(pluginId), absent(hasRead));
    const name = nameOf(plugin);
    const link = back(pluginAddress(pluginId), name);
    if (!plugin.update) return fill(`Update ${name}`, link, heading(`Update ${name}`), isLost() ? unreachable() : box("success", `${name} has no update`, `You have ${plugin.version}, and Kiroshi knows no newer version.`));
    const version = staged?.plugin.version ?? plugin.update.version;
    fill(
      `Update ${name}`,
      link,
      h("div", { class: "page-head plugin-head" }, mark(plugin, true), h("div", {}, h("h1", { id: "page-title", tabindex: "-1" }, `Update ${name} to ${version}`), h("p", {}, `You have ${plugin.version}.`), staged && by(staged.plugin))),
      h("div", { class: "stack narrow" }, staged ? (form ??= makeForm(plugin)) : (notice ?? h("p", { class: "muted", role: "status" }, "Fetching the new version and checking it…"))),
    );
  }

  return { draw, read };
}
