// Decides the signed check's result from its parts and writes the report. The check passes only
// when every part ran and passed and no part filter narrowed the run. Feature exceptions and the
// startup and memory figures are presented for the operator whatever the result.

const cell = (value) => String(value ?? "—").replaceAll("|", "\\|").replaceAll("\n", " ");
const ms = (value) => (typeof value === "number" ? `${Math.round(value)} ms` : "—");

export function summarize(results) {
  const parts = results.parts ?? [];
  const ran = parts.filter((part) => part.result !== "skipped");
  const passed = parts.filter((part) => part.result === "passed").length;
  const complete = parts.length > 0 && parts.every((part) => part.result === "passed") && !results.partsFilter;
  const result = complete ? "passed" : "failed";
  const lines = [];
  lines.push(`# Signed Desktop check: ${result}`, "");
  const provenance = results.provenance;
  if (provenance) {
    lines.push(`- Kiroshi revision: \`${provenance.kiroshiRevision}\``);
    lines.push(`- Release input: ${provenance.releaseInput.tag} at \`${provenance.releaseInput.commit}\` (sha256 \`${provenance.releaseInput.sha256}\`)`);
    for (const [name, build] of Object.entries(provenance.builds)) lines.push(`- ${name} build: ${build.kind} at \`${build.revision}\`${build.sameRevision ? "" : " (same build inputs as the checked revision)"}, ${build.files} files, listing \`${build.listingSha256}\``);
    for (const asset of provenance.downloads) lines.push(`- ${asset.kind}: ${asset.name}, ${asset.size} bytes, sha256 \`${asset.sha256}\``);
    lines.push(`- Desktop image: ${provenance.image.name} \`${provenance.image.id}\`; service image ${provenance.serviceImage}; Node.js ${provenance.node.runtime}; Docker ${provenance.docker}`);
    lines.push("");
  }
  if (results.partsFilter) lines.push(`Parts filter \`${results.partsFilter}\`: this run cannot pass.`, "");
  lines.push("## Parts", "", "| Part | Case | Result | Unavailable page | Failures |", "| --- | --- | --- | --- | --- |");
  for (const part of parts) lines.push(`| ${cell(part.part)} | ${cell(part.case)} | ${part.result} | ${part.unavailablePageAppeared ? "yes" : "no"} | ${cell([...(part.failures ?? []), ...(part.error ? [part.error.split("\n")[0]] : [])].join("; ") || "none")} |`);
  lines.push("");
  const loads = results.loads ?? [];
  if (loads.length) {
    lines.push("## Every document load", "", "Time from the trigger to the DOM check and to the first frame whose sidebar shows text.", "", "| # | Part | Trigger | Kind | Usable | DOM ready | Visible |", "| --- | --- | --- | --- | --- | --- | --- |");
    for (const load of loads) lines.push(`| ${load.index} | ${cell(load.part)} | ${cell(load.trigger)} | ${load.kind} | ${load.usable ? "yes" : "no"} | ${ms(load.domReadyMs)} | ${ms(load.visibleMs)} |`);
    lines.push("");
  }
  const handovers = parts.flatMap((part) => (part.handover ? [{ part: part.part, ...part.handover }] : []).concat((part.trials ?? []).flatMap((trial) => (trial.promotion ? [{ part: `${part.part} ${trial.probe} ${trial.interval}`, ...trial.promotion }, { part: `rollback after ${trial.probe} ${trial.interval}`, ...trial.rollback }] : []))));
  if (handovers.length) {
    lines.push("## Signed handovers", "", "| Handover | No listener | Second interval | Watch accepted after release | Window shows build after release | Documents | Probe | Work kept |", "| --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const handover of handovers) lines.push(`| ${cell(handover.part)} | ${ms(handover.noListenerMs)} | ${ms(handover.secondIntervalMs)} | ${ms(handover.watchAcceptedAfterReleaseMs)} | ${ms(handover.windowShowsBuildAfterReleaseMs)} | ${handover.documentsLoaded ?? "—"} | ${cell(handover.probe ? `${handover.probe.probe} in interval ${handover.probe.interval}: ${handover.probe.unavailable ? "unavailable page" : handover.probe.sameDocument ? "same document" : "new document"}` : "none")} | ${handover.workCheck ? Object.values(handover.workCheck).every((value) => value === "pass") : "—"} |`);
    lines.push("");
  }
  const atUse = parts.find((part) => part.part === "at-use");
  if (atUse?.exceptions) {
    lines.push("## Features that fetch assets at use: exceptions for the operator", "", "| Feature | During the outage | Works after the service returned | How |", "| --- | --- | --- | --- |");
    for (const exception of atUse.exceptions) lines.push(`| ${cell(exception.step)} | ${cell(exception.duringOutage)} | ${exception.worksAfterReturn ? "yes" : "no"} | ${cell(exception.recoveredBy)} |`);
    lines.push("", `Worked during the outage: ${(atUse.firstUse ?? []).filter((record) => record.ok && !record.unreachable).map((record) => record.id).join("; ") || "none"}.`, "");
    if (atUse.notExercised?.length) {
      lines.push("Not exercised here, for the operator: their assets fetched at use load only with something this check cannot provide.", "", "| Feature | What the window showed | Why not exercised |", "| --- | --- | --- |");
      for (const item of atUse.notExercised) lines.push(`| ${cell(item.step)} | ${cell(item.observed)} | ${cell(item.reason)} |`);
      lines.push("");
    }
  }
  if (results.measurements) {
    lines.push(`## Startup and memory (medians of ${results.measurements.coldStarts} cold starts each)`, "", "| Variant | DOM ready | Visible | First contentful paint | JS heap | DOM nodes | Requests | Renderer PSS |", "| --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const [name, median] of Object.entries(results.measurements.medians)) lines.push(`| ${name} | ${ms(median.domReadyMs)} | ${ms(median.visibleMs)} | ${ms(median.firstContentfulPaintMs)} | ${median.heapMb?.toFixed(1) ?? "—"} MB | ${median.nodes ?? "—"} | ${median.requests ?? "—"} | ${median.rendererPssMb?.toFixed(0) ?? "—"} MB |`);
    lines.push("");
  }
  if (results.notes?.length) lines.push("## Notes", "", ...results.notes.map((note) => `- ${cell(note.split("\n")[0])}`), "");
  lines.push(`${result}: ${passed}/${parts.length} parts passed${ran.length !== parts.length ? `, ${parts.length - ran.length} skipped` : ""}.`, "");
  return { result, passed, total: parts.length, markdown: lines.join("\n") };
}
