// Decides the signed check's result from its parts and writes the report. Each part is passed,
// failed, blocked (evidence it needs could not be had here), pending-decision (an outcome the
// operator has to judge) or deferred (evidence an operator decision moved to final acceptance),
// as decisions.mjs settled it. The run's result is the worst of its parts in that order; it passes
// only when every part ran and passed and no part filter narrowed the run. Missing evidence,
// deferred evidence, pending and accepted judgments and feature exceptions are listed apart from
// failures, with the startup and memory figures.

import { assessTiming } from "./timing-validity.mjs";

const cell = (value) => String(value ?? "—").replaceAll("|", "\\|").replaceAll("\n", " ");
const ms = (value) => (typeof value === "number" ? `${Math.round(value)} ms` : "—");
// Renderer PSS is in MiB. Runs before 6a141d2 named the field rendererPssMb.
const pss = (values) => values?.rendererPssMiB ?? values?.rendererPssMb ?? null;
const ORDER = ["failed", "blocked", "pending-decision", "deferred", "passed"];

export function summarize(results) {
  const parts = results.parts ?? [];
  const counts = Object.fromEntries([...ORDER, "skipped"].map((name) => [name, parts.filter((part) => part.result === name).length]));
  const passed = counts.passed;
  const result = parts.length === 0 || results.partsFilter || counts.skipped || counts.failed ? "failed" : counts.blocked ? "blocked" : counts["pending-decision"] ? "pending-decision" : counts.deferred ? "deferred" : "passed";
  const lines = [];
  lines.push(`# Signed Desktop check: ${result}`, "");
  const provenance = results.provenance;
  if (provenance) {
    lines.push(`- Kiroshi revision: \`${provenance.kiroshiRevision}\``);
    lines.push(`- Release input: ${provenance.releaseInput.tag} at \`${provenance.releaseInput.commit}\` (sha256 \`${provenance.releaseInput.sha256}\`)`);
    for (const [name, build] of Object.entries(provenance.builds)) lines.push(`- ${name} build: ${build.kind} at \`${build.revision}\`${build.sameRevision ? "" : " (same build inputs as the checked revision)"}, ${build.files} files, listing \`${build.listingSha256}\``);
    for (const asset of provenance.downloads) lines.push(`- ${asset.kind}: ${asset.name}, ${asset.size} bytes, sha256 \`${asset.sha256}\``);
    lines.push(`- Desktop image: ${provenance.image.name} \`${provenance.image.id}\`; service image ${provenance.serviceImage}; Node.js ${provenance.node.runtime}; Docker ${provenance.docker}`);
    if (provenance.speech) lines.push(`- Desktop switches on every launch: \`${provenance.speech.switches.join(" ")}\`. System voices listed: ${provenance.speech.voicesWithoutSwitches} without the switches, as a default install has; ${provenance.speech.voicesWithSwitches} with them. ${provenance.speech.scope}`);
    if (provenance.replayMath) lines.push(`- Read aloud's reply: an unchanged copy of the stock Replay agent (sha256 \`${provenance.replayMath.agent.sha256}\`) playing a synthetic transcript (sha256 \`${provenance.replayMath.syntheticTranscript.sha256}\`), the stock showcase (sha256 \`${provenance.replayMath.stockTranscript.sha256}\`) with lines ${provenance.replayMath.syntheticTranscript.changedLines.join(" and ")} changed to add ${provenance.replayMath.syntheticTranscript.formula}`);
    if (provenance.baselineBuild) lines.push(`- Retention baseline: ${provenance.baselineBuild.from} with an empty retained list (${provenance.baselineBuild.retainedInKiroshi.js} scripts and ${provenance.baselineBuild.retainedInKiroshi.css} stylesheets in Kiroshi); only ${provenance.baselineBuild.changed.join(", ")} differs`);
    lines.push("");
  }
  if (results.partsFilter) lines.push(`Parts filter \`${results.partsFilter}\`: this run cannot pass.`, "");
  lines.push(`Parts: ${ORDER.map((name) => `${counts[name]} ${name}`).join(", ")}${counts.skipped ? `, ${counts.skipped} skipped` : ""}.`, "");
  lines.push("## Parts", "", "| Part | Case | Result | Unavailable page | Failures |", "| --- | --- | --- | --- | --- |");
  for (const part of parts) lines.push(`| ${cell(part.part)} | ${cell(part.case)} | ${part.result} | ${part.unavailablePageAppeared ? "yes" : "no"} | ${cell([...(part.failures ?? []), ...(part.violations ?? []).map((item) => item.message), ...(part.error ? [part.error.split("\n")[0]] : [])].join("; ") || "none")} |`);
  lines.push("");
  if (results.assessment) {
    lines.push(`Settled against the recorded decisions${results.assessment.finalAcceptance ? " for final acceptance, where no deferral applies" : ""}: ${results.assessment.decisions.map((decision) => `\`${decision.id}\` (${decision.effect}, ${decision.by})`).join(", ")}.${results.assessment.wayland ? ` Capture sounds: the trial at \`${results.assessment.wayland.revision}\`, ${results.assessment.wayland.result}.` : ""}`, "");
  }
  // Items are `{ key, message, decision }`; a report made before decisions.mjs holds strings.
  const listed = (key, title, intro, decided = false) => {
    const items = parts.flatMap((part) => (part[key] ?? []).map((item) => ({ part: part.part, ...(typeof item === "string" ? { message: item } : item) })));
    if (!items.length) return;
    lines.push(`## ${title}`, "", intro, "", decided ? "| Part | What | Decision |" : "| Part | What |", decided ? "| --- | --- | --- |" : "| --- | --- |");
    for (const item of items) lines.push(`| ${cell(item.part)} | ${cell(item.message)} |${decided ? ` ${cell(item.decision)} |` : ""}`);
    lines.push("");
  };
  listed("blocked", "Blocked: evidence this check could not get", "No decision covers these; each keeps its part from passing until the evidence is had.");
  listed("deferred", "Deferred to final acceptance", "An operator decision moved this evidence to final acceptance on the exact integrated candidate. It is not established here and stays open until exercised there.", true);
  listed("pending", "Pending operator decisions", "Each item is an observed outcome no decision covers; its part passes only once the operator decides.");
  listed("accepted", "Accepted under recorded decisions", "Each item happened only after the decision's conditions held, such as automatic recovery with the work intact.", true);
  const loads = results.loads ?? [];
  if (loads.length) {
    lines.push("## Every document load", "", "Time from the trigger to the DOM check and to the first frame whose sidebar shows text.", "", "| # | Part | Trigger | Kind | Usable | DOM ready | Visible |", "| --- | --- | --- | --- | --- | --- | --- |");
    for (const load of loads) lines.push(`| ${load.index} | ${cell(load.part)} | ${cell(load.trigger)} | ${load.kind} | ${load.usable ? "yes" : "no"} | ${ms(load.domReadyMs)} | ${ms(load.visibleMs)} |`);
    lines.push("");
  }
  const handovers = parts.flatMap((part) => (part.handover ? [{ part: part.part, ...part.handover }] : []).concat((part.trials ?? []).flatMap((trial) => (trial.promotion ? [{ part: `${part.part} ${trial.probe} ${trial.interval}`, ...trial.promotion }, { part: `rollback after ${trial.probe} ${trial.interval}`, ...trial.rollback }] : []))));
  if (handovers.length) {
    lines.push("## Signed handovers", "", "| Handover | No listener | Second interval | Watch accepted after release | DOM check passed after release | Documents | In order | Probe | Work kept |", "| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const handover of handovers) lines.push(`| ${cell(handover.part)} | ${ms(handover.noListenerMs)} | ${ms(handover.secondIntervalMs)} | ${ms(handover.watchAcceptedAfterReleaseMs)} | ${ms(handover.windowShowsBuildAfterReleaseMs)} | ${handover.documentsLoaded ?? "—"} | ${handover.chronology ? (handover.chronology.inOrder ? "yes" : "no") : "not recorded"} | ${cell(handover.probe ? `${handover.probe.probe} in interval ${handover.probe.interval}: ${handover.probe.probe === "reload" ? (handover.probe.intermediate?.unavailable ? "unavailable page, then the replacement" : `intermediate ${JSON.stringify(handover.probe.intermediate)}`) : handover.probe.unavailable ? "unavailable page" : handover.probe.sameDocument ? `same document; ${handover.probe.view?.ok ? "view checked" : `view failed: ${handover.probe.view?.observed}`}` : "new document"}` : "none")} | ${handover.workCheck ? Object.values(handover.workCheck).every((value) => value === "pass") : "—"} |`);
    lines.push("");
  }
  const stalls = parts.find((part) => part.part === "repeated-stalls");
  for (const run of stalls?.runs ?? []) {
    // A usable document: DOM check and visible frame from its trigger, and where it landed.
    const shown = (document, from) => document?.outcome === "usable" ? `DOM ${ms(document.domReadyMs)}, visible ${ms(document.visibleMs)} ${from}; ${document.landing ? (document.landing.matches ? "landed on the route shown before" : `landed on ${document.landing.hash}, not ${document.landing.expected}`) : "landing not recorded"}` : cell(document?.outcome);
    const baseline = (run.baseline?.session1 ?? []).map((sample, index) => `${index + 1}: ${shown(sample.reload, "after the click")}`).join("; ");
    lines.push(`## Repeated watch stalls: ${run.origin}`, "", `Session 2: ${cell(run.session2?.placement ?? "not started")}. Healthy native Reloads in session 1: ${cell(baseline || "not recorded")}. Healthy baseline: native Reload up to ${ms(run.limits?.reloadMs)}, signed probe up to ${ms(run.limits?.probeMs)}, session 2's probe up to ${ms(run.limits?.session2ProbeMs)}; automatic reload after the first stall ${ms(run.limits?.automaticMs)}.${run.stoppedEarly ? ` Stopped ${run.stoppedEarly}.` : ""}${run.error ? ` Stopped by an error: ${cell(run.error.split("\n")[0])}` : ""}`, "");
    // Timing as the rule judges it from the run's own records, not from anything the run concluded.
    const timing = assessTiming(run);
    const limitText = (name, limit) => `${name} ${limit.ms === null ? "none" : `twice ${ms(limit.ms)}`} (${limit.setBy ?? "no measurement"}${limit.load?.covered ? `, outside load ${limit.load.meanOutsidePct}% mean, ${limit.load.peakOutsidePct}% peak` : ""}${limit.valid ? "" : `; no valid basis: ${limit.reason}`})`;
    const rounds = (run.baseline?.session1 ?? []).length;
    const waits = run.waits ?? [];
    lines.push(
      `Timing rule ${stalls.timingRule?.version ?? "not recorded by the run"}, judged now under rule ${timing.rule.version} (timing-validity.mjs): a measurement is invalid when CPU outside the check averaged ${timing.rule.meanOutsidePct}% of the host or more, or reached ${timing.rule.peakOutsidePct}% in any 200 ms, from ${timing.rule.leadMs} ms before it to its end. Host load record: ${timing.hostLoad}. Healthy rounds: ${rounds}. Limits: ${[limitText("native Reload", timing.limits.reload), limitText("signed probe", timing.limits.probe), limitText("session 2's probe", timing.limits.session2Probe), limitText("automatic reload", timing.limits.automatic)].join("; ")}. Waits before timed actions: ${waits.length}, ${waits.filter((wait) => wait.waitedMs >= 1000).length} of them 1 s or longer, ${ms(waits.reduce((sum, wait) => sum + wait.waitedMs, 0))} in all, ${waits.filter((wait) => wait.capped).length} at the cap. Comparisons: ${["pass", "fail", "invalid", "no-data", "no-limit"].map((verdict) => `${timing.comparisons.filter((comparison) => comparison.verdict === verdict).length} ${verdict}`).join(", ")}.`,
      "",
    );
    const timingCell = (index) =>
      timing.comparisons
        .filter((comparison) => comparison.cycle === index)
        .map((comparison) => `${{ automatic: "automatic", probe: "probe", reload: "Reload", session2Probe: "session 2 probe" }[comparison.key]} ${comparison.verdict}${comparison.load?.covered && comparison.verdict !== "pass" && comparison.verdict !== "fail" ? ` (${comparison.load.meanOutsidePct}%/${comparison.load.peakOutsidePct}%)` : ""}`)
        .join(", ");
    lines.push("| Stall | Kind | New watch after the stall began | Automatic reload after the new watch | Signed probe | Native Reload | Work | Session 1's watches on the service | Session 2 | Direct controls | Timing |", "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const cycle of run.cycles ?? []) {
      const s1 = cycle.session1 ?? {};
      const s2 = cycle.session2 ?? {};
      const session2 = s2.state ? `${s2.sameDocument && s2.documentLoads === 0 ? "same document" : "disturbed"}, watch ${s2.watchOpen ? "open" : "closed"}, probe ${s2.probe?.status === 200 ? ms(s2.probe.ms) : (s2.probe?.status ?? s2.probe?.error)}, work ${s2.work?.passed ? "intact" : "lost"}` : "—";
      lines.push(`| ${cycle.index} | ${cycle.kind} | ${ms(s1.reconnect?.afterStallMs)} | ${cell(shown(s1.automatic, "after the new watch"))} | ${s1.probe?.status === 200 ? ms(s1.probe.ms) : cell(s1.probe?.status ?? s1.probe?.error)} | ${s1.reload?.outcome === "usable" ? cell(shown(s1.reload, "after the click")) : cell(`${s1.reload?.outcome} after ${ms(s1.reload?.ms)}`)} | ${s1.work ? (s1.work.passed ? "intact" : "lost") : "—"} | ${cycle.service?.session1Watches ?? "—"} | ${cell(session2)} | ${cycle.service ? (cycle.service.controlsOk ? "200" : "failed") : "—"} | ${cell(timingCell(cycle.index) || "—")} |`);
    }
    const log = run.networkLog;
    if (log) {
      const connected = log.watches.filter((watch) => watch.socket !== null && watch.socket !== undefined);
      const kept = connected.map((watch) => watch.keptAfterNextMs).filter((value) => typeof value === "number").sort((a, b) => a - b);
      const slow = log.others.filter((request) => request.ms === null || request.ms > 25_000);
      const waited = [...log.watches, ...log.others].filter((request) => request.stalledOnPool && request.streamMs > 5000);
      lines.push("", `Session 1's network log (\`${log.switch}\`): ${log.watches.length} watch requests, ${connected.length} of them with a connection; Desktop's network stack kept each watch it gave up open for a median ${ms(kept[Math.floor(kept.length / 2)])}, at most ${ms(kept.at(-1))}, after its next watch got a connection; ${log.others.length} other requests to the service, ${slow.length} of them unfinished or longer than 25 s; ${waited.length} requests waited more than 5 s for a connection because the host's six were in use.`);
    }
    lines.push("");
  }
  const atUse = parts.find((part) => part.part === "at-use");
  if (atUse?.coverage) {
    lines.push("## Features that fetch assets at use", "", "Each group of the build's inventory, the step that is its first use, the group's files that step requested while the service was stopped, and what happened then and after the service returned.", "", "| Group | Status | Step | During the outage | Files requested | After the service returned |", "| --- | --- | --- | --- | --- | --- |");
    for (const group of atUse.coverage) {
      for (const step of group.steps.length ? group.steps : [{ step: "none", during: {}, afterReturn: {} }]) lines.push(`| ${cell(group.group)} | ${group.status}${group.problems.length ? `: ${cell(group.problems.join("; "))}` : ""} | ${cell(step.step)} | ${cell(step.blocked ? `blocked: ${step.blocked}` : `${step.during.worked ? "worked" : "failed"}: ${step.during.observed}`)} | ${cell(`${step.during.requested?.map((path) => path.split("/").pop()).join(", ") || "none"}${step.during.seenBy?.length ? ` (seen by ${step.during.seenBy.join(" and ")})` : ""}`)} | ${cell(step.blocked ? "—" : `${step.afterReturn.worked ? "worked" : "failed"}: ${step.afterReturn.observed}; loaded ${step.afterReturn.requested?.map((path) => path.split("/").pop()).join(", ") || "none"}`)} |`);
    }
    // Groups without a request during the outage, and notes of runs saved before that rule.
    const notes = atUse.coverage.flatMap((group) => [...(group.unproven ?? []), ...(group.notes ?? [])].map((note) => `${group.group}: ${note}`));
    if (notes.length) lines.push("", ...notes.map((note) => `- ${cell(note)}`));
    lines.push("");
    if (atUse.exceptions?.length) {
      lines.push("Exceptions for the operator: features that failed while the service was stopped.", "", "| Feature | During the outage | Works after the service returned | How |", "| --- | --- | --- | --- |");
      for (const exception of atUse.exceptions) lines.push(`| ${cell(exception.step)} | ${cell(exception.duringOutage)} | ${exception.worksAfterReturn ? "yes" : "no"} | ${cell(exception.recoveredBy)} |`);
      lines.push("");
    }
  }
  const fresh = parts.find((part) => part.part === "fresh-loads");
  const restore = parts.find((part) => part.part === "bundled-recovery");
  if (fresh?.trials?.length) {
    lines.push("## Fresh documents while the service is stopped", "", "Where the window landed on its own when the service returned, before anything navigated.", "", "| Trial | Unavailable page | Recovered on its own | Landing | Work after navigating back |", "| --- | --- | --- | --- | --- |");
    for (const trial of fresh.trials) lines.push(`| ${cell(trial.trial)} | ${trial.unavailablePage ? "yes" : "no"} | ${trial.recovery?.automatic ? `yes, ${ms(trial.recovery.ms)}` : "no"} | ${cell(`${trial.landing?.kind} (${trial.landing?.hash})`)} | ${cell(Object.entries(trial.workCheck ?? {}).map(([item, value]) => `${item} ${value}`).join(", "))} |`);
    if (restore?.crashParity) lines.push(`| renderer crash in the bundled frontend | — | ${restore.bundledCrash?.usable ? "yes" : "no"} | ${cell(`${restore.crashParity.bundled?.kind} (${restore.crashParity.bundled?.hash})`)} | ${cell(Object.entries(restore.bundledCrash?.workCheck ?? {}).map(([item, value]) => `${item} ${value}`).join(", "))} |`);
    lines.push("");
  }
  if (results.measurements) {
    lines.push(`## Startup and memory (medians of ${results.measurements.coldStarts} cold starts each)`, "", "| Variant | DOM ready | Visible | First contentful paint | JS heap | DOM nodes | Requests | Renderer PSS |", "| --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const [name, median] of Object.entries(results.measurements.medians)) lines.push(`| ${name} | ${ms(median.domReadyMs)} | ${ms(median.visibleMs)} | ${ms(median.firstContentfulPaintMs)} | ${median.heapMb?.toFixed(1) ?? "—"} MB | ${median.nodes ?? "—"} | ${median.requests ?? "—"} | ${pss(median)?.toFixed(0) ?? "—"} MiB |`);
    lines.push("", "Requests are the signed requests the variant's service answered from just before Desktop launched until five seconds after the window was usable and retention, if any, had finished. The bundled frontend uses no service.");
    const cost = results.measurements.retentionCost;
    if (cost) lines.push("", `What retention adds, as medians of Kiroshi with its retained list minus the same build with an empty one: ${cost.heapMb?.toFixed(1)} MB JS heap, ${pss(cost)?.toFixed(0) ?? "—"} MiB renderer PSS, ${cost.requests} signed requests.`);
    const valid = results.measurements.validMedians;
    if (valid) lines.push("", `Diagnostic only, with the host's load judged as timing-validity.mjs judges a timed measurement: ${Object.entries(valid).map(([name, median]) => `${name} ${median.samples} of ${results.measurements.samples?.[name]?.length ?? "?"} cold starts without load outside the check, DOM ready ${ms(median.domReadyMs)}, visible ${ms(median.visibleMs)}`).join("; ")}.`);
    lines.push("");
  }
  if (results.notes?.length) lines.push("## Notes", "", ...results.notes.map((note) => `- ${cell(note.split("\n")[0])}`), "");
  lines.push(`${result}: ${passed}/${parts.length} parts passed${counts.skipped ? `, ${counts.skipped} skipped` : ""}.`, "");
  return { result, passed, total: parts.length, markdown: lines.join("\n") };
}
