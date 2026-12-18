// The evidence each new document of the signed check's repeated-stall part must leave, applied the
// same way while the part runs and when a saved run is settled again. A document is recorded by the
// part with its own times and the index of its row among the check's document loads; the row must
// exist, be the same document and hold both times. A reload must also have landed on the route the
// window showed before, read before anything navigated. See repeated-stalls.mjs.

/**
 * The documents a repeated-stall run recorded or should have, as `[label, record, { reload }]`.
 * Both sessions' starts and session 1's restart at the end are required once the run got as far as
 * its baseline; the selection when one was made; the healthy native Reloads; and each stall's
 * automatic reload and native Reload once they reached a usable window. A reload that did not is a
 * failure of its own and has no row to check.
 */
export function stallDocuments(run) {
  const documents = [];
  const started = Boolean(run.baseline || run.cycles?.length);
  // Runs at 040b83b kept only the selection's row index; its row holds the times.
  if (run.selection) documents.push([`${run.origin}: the selection of the service`, run.selection.document ?? (typeof run.selection.load === "number" ? { load: run.selection.load, timesInRow: true } : undefined), {}]);
  if (started) {
    documents.push([`${run.origin}: session 1's start`, run.session1?.start, {}]);
    documents.push([`${run.origin}: session 2's start`, run.session2?.start, {}]);
    documents.push([`${run.origin}: session 1's restart at the end`, run.session1?.end, {}]);
  }
  for (const [index, sample] of (run.baseline?.session1 ?? []).entries()) documents.push([`${run.origin}: healthy native Reload ${index + 1}`, sample.reload, { reload: true }]);
  for (const cycle of run.cycles ?? []) {
    for (const [name, document] of [["automatic reload", cycle.session1?.automatic], ["native Reload", cycle.session1?.reload]]) {
      if (document?.outcome === "usable") documents.push([`${run.origin}: stall ${cycle.index} ${name}`, document, { reload: true }]);
    }
  }
  return documents;
}

/**
 * What one document lacks, as `{ missing, violations }`: missing evidence (its landing, either time,
 * or its load row, which must exist, be the part's, show the same document and hold both times),
 * and violations (a reload that landed elsewhere). Records made before `domReadyMs` timed the DOM
 * check under `afterWatchMs` or `ms`; those count as its DOM time in the record, never in a row.
 */
export function documentProblems(record, loads, { reload = false } = {}) {
  const missing = [];
  const violations = [];
  if (!record) return { missing: ["the document itself"], violations };
  if (reload) {
    if (!record.landing) missing.push("its landing before navigation");
    else if (!record.landing.matches) violations.push(`landed on ${JSON.stringify(record.landing.hash)}, not the route it showed before, ${JSON.stringify(record.landing.expected)}`);
  }
  const domReadyMs = "domReadyMs" in record ? record.domReadyMs : (record.afterWatchMs ?? record.ms);
  if (!record.timesInRow && typeof domReadyMs !== "number") missing.push("its DOM check time");
  if (!record.timesInRow && typeof record.visibleMs !== "number") missing.push("its visible frame");
  if (typeof record.load !== "number") missing.push("its load row");
  else {
    const row = (loads ?? []).find((candidate) => candidate.index === record.load);
    if (!row) missing.push(`its load row ${record.load}, which is not among the document loads`);
    else if (row.part !== "repeated-stalls" || (record.timeOrigin != null && row.timeOrigin !== record.timeOrigin)) missing.push(`its own load row: row ${record.load} is another document's`);
    else {
      if (row.usable !== true) missing.push(`a usable load row: row ${record.load} is not usable`);
      if (typeof row.domReadyMs !== "number") missing.push(`the DOM check time in load row ${record.load}`);
      if (typeof row.visibleMs !== "number") missing.push(`the visible frame in load row ${record.load}`);
      if (typeof row.domReadyMs === "number" && typeof record.domReadyMs === "number" && row.domReadyMs !== record.domReadyMs) missing.push(`a load row with its times: row ${record.load} has ${row.domReadyMs} ms, the record ${record.domReadyMs} ms`);
    }
  }
  return { missing, violations };
}

/** Every problem of a run's documents, as `{ label, missing, violations }`, only those with one. */
export function stallEvidenceProblems(run, loads) {
  return stallDocuments(run)
    .map(([label, record, options]) => ({ label, ...documentProblems(record, loads, options) }))
    .filter((problem) => problem.missing.length || problem.violations.length);
}
