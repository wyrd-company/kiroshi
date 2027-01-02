#!/usr/bin/env node
// Reconciles stalled-release GitHub issues on a schedule (or manual dispatch):
// inspects `intentional-release/in-flight` and recent Release, Version, and
// Abandon release workflow runs, opens or updates deduplicated maintainer alert
// issues (assigned and @-mentioned to configured maintainers or the production
// environment's required reviewers), and closes resolved alerts automatically.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MARKER_BASE = "<!-- kiroshi-stalled-release -->";
const IN_FLIGHT_BRANCH = "intentional-release/in-flight";
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "cancelled", "action_required", "stale"]);
const ALLOWED_WORKFLOW_EVENTS = {
  "release.yml": new Set(["workflow_dispatch"]),
  "version.yml": new Set(["workflow_dispatch", "workflow_run"]),
  "abandon.yml": new Set(["workflow_dispatch"]),
};
export const TRUSTED_ALERT_AUTHOR = "github-actions[bot]";

export function isTrustedAlertAuthor(login) {
  return String(login ?? "").toLowerCase() === TRUSTED_ALERT_AUTHOR;
}

export function isTrustedWorkflowRun(run, workflowFile, repository) {
  if (!run || typeof run !== "object") return false;
  const allowedEvents = ALLOWED_WORKFLOW_EVENTS[workflowFile];
  if (!allowedEvents || !allowedEvents.has(run.event)) return false;
  if (!repository) return false;
  const headRepo = String(run.head_repository?.full_name ?? "").toLowerCase();
  return headRepo === repository.toLowerCase();
}

export function stalledKeyMarker(key) {
  return `<!-- kiroshi-stalled-release:key=${key} -->`;
}

export function stalledRunMarker(runFingerprint) {
  return `<!-- kiroshi-stalled-release:run=${runFingerprint} -->`;
}

export function extractStalledKey(body) {
  const match = String(body ?? "").match(/<!-- kiroshi-stalled-release:key=([^\s>]+) -->/u);
  return match ? match[1] : null;
}

export function parseMaintainerList(raw) {
  const entries = String(raw ?? "")
    .split(/[\s,]+/u)
    .map((item) => item.trim().replace(/^@+/u, ""))
    .filter(Boolean);
  const assignees = [];
  const mentions = [];
  const seen = new Set();
  for (const entry of entries) {
    const normalized = entry.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    mentions.push(`@${entry}`);
    if (!entry.includes("/")) {
      assignees.push(entry);
    }
  }
  return { assignees, mentions };
}

export function createGitHubClient({ token, repository, apiBase = "https://api.github.com", fetchImpl = fetch }) {
  if (!token) throw new Error("GITHUB_TOKEN is required.");
  if (!repository || !repository.includes("/")) {
    throw new Error(`GITHUB_REPOSITORY must be owner/repo, got "${repository ?? ""}".`);
  }
  const [owner] = repository.split("/");
  const baseHeaders = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "user-agent": "kiroshi-notify-stalled-release",
    "x-github-api-version": "2022-11-28",
  };

  async function request(method, path, { body = null, allow404 = false } = {}) {
    const url = path.startsWith("http") ? path : `${apiBase}${path}`;
    const headers = { ...baseHeaders };
    if (body !== null) headers["content-type"] = "application/json";
    const res = await fetchImpl(url, {
      method,
      headers,
      body: body === null ? undefined : JSON.stringify(body),
    });
    if (allow404 && res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`GitHub API ${method} ${path} failed: HTTP ${res.status} ${await res.text()}`);
    }
    if (res.status === 204) return null;
    return res.json();
  }

  async function getInFlightSha() {
    const ref = await request(
      "GET",
      `/repos/${repository}/git/ref/heads/${encodeURIComponent(IN_FLIGHT_BRANCH).replace(/%2F/gu, "/")}`,
      { allow404: true },
    );
    return ref?.object?.sha ?? null;
  }

  async function listWorkflowRuns(workflowFile) {
    const runs = [];
    const statusQuery = workflowFile === "release.yml" ? "" : "status=completed&";
    for (let page = 1; page <= 10; page += 1) {
      const data = await request(
        "GET",
        `/repos/${repository}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?${statusQuery}per_page=100&page=${page}`,
        { allow404: true },
      );
      const batch = data?.workflow_runs ?? [];
      for (const run of batch) {
        if (isTrustedWorkflowRun(run, workflowFile, repository)) {
          runs.push(run);
        }
      }
      const nonSkippedCount = runs.filter(
        (run) =>
          (!run.status || run.status === "completed") &&
          run?.conclusion &&
          run.conclusion !== "skipped",
      ).length;
      if (batch.length < 100 || nonSkippedCount >= 2) break;
    }
    return runs;
  }

  async function listRunJobs(runId) {
    const jobs = [];
    for (let page = 1; page <= 10; page += 1) {
      const data = await request(
        "GET",
        `/repos/${repository}/actions/runs/${runId}/jobs?per_page=100&page=${page}`,
      );
      const batch = data?.jobs ?? [];
      jobs.push(...batch);
      if (batch.length < 100) break;
    }
    return jobs;
  }

  async function listStalledIssuesByState(state, maxPages) {
    const issues = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const batch = await request(
        "GET",
        `/repos/${repository}/issues?state=${state}&creator=${encodeURIComponent(TRUSTED_ALERT_AUTHOR)}&sort=updated&direction=desc&per_page=100&page=${page}`,
      );
      for (const issue of batch ?? []) {
        if (issue.pull_request) continue;
        if (!isTrustedAlertAuthor(issue?.user?.login)) continue;
        if (typeof issue.body === "string" && issue.body.includes(MARKER_BASE)) {
          issues.push(issue);
        }
      }
      if (!batch || batch.length < 100) break;
    }
    return issues;
  }

  async function listOpenStalledIssues() {
    return listStalledIssuesByState("open", 10);
  }

  async function listClosedStalledIssues() {
    return listStalledIssuesByState("closed", 2);
  }

  async function listIssueComments(issueNumber) {
    const comments = [];
    for (let page = 1; page <= 10; page += 1) {
      const batch = await request(
        "GET",
        `/repos/${repository}/issues/${issueNumber}/comments?per_page=100&page=${page}`,
      );
      comments.push(...(batch ?? []));
      if (!batch || batch.length < 100) break;
    }
    return comments;
  }

  async function listEnvironmentReviewers(environmentName) {
    const env = await request(
      "GET",
      `/repos/${repository}/environments/${encodeURIComponent(environmentName)}`,
      { allow404: true },
    );
    const assignees = [];
    const mentions = [];
    const seen = new Set();
    for (const rule of env?.protection_rules ?? []) {
      if (rule?.type !== "required_reviewers") continue;
      for (const entry of rule.reviewers ?? []) {
        if (entry?.type === "User" && entry?.reviewer?.login) {
          const login = entry.reviewer.login;
          if (!seen.has(login.toLowerCase())) {
            seen.add(login.toLowerCase());
            assignees.push(login);
            mentions.push(`@${login}`);
          }
        } else if (entry?.type === "Team" && entry?.reviewer?.slug) {
          const teamHandle = `${owner}/${entry.reviewer.slug}`;
          if (!seen.has(teamHandle.toLowerCase())) {
            seen.add(teamHandle.toLowerCase());
            mentions.push(`@${teamHandle}`);
          }
        }
      }
    }
    return { assignees, mentions };
  }

  async function createIssue({ title, body, assignees = [] }) {
    const payload = { title, body };
    if (assignees.length > 0) payload.assignees = assignees;
    return request("POST", `/repos/${repository}/issues`, { body: payload });
  }

  async function commentOnIssue(issueNumber, body) {
    return request("POST", `/repos/${repository}/issues/${issueNumber}/comments`, { body: { body } });
  }

  async function closeIssue(issueNumber) {
    return request("PATCH", `/repos/${repository}/issues/${issueNumber}`, {
      body: { state: "closed", state_reason: "completed" },
    });
  }

  return {
    repository,
    getInFlightSha,
    listWorkflowRuns,
    listRunJobs,
    listOpenStalledIssues,
    listClosedStalledIssues,
    listIssueComments,
    listEnvironmentReviewers,
    createIssue,
    commentOnIssue,
    closeIssue,
  };
}

function runTimestampMs(run) {
  const parsed = Date.parse(run?.updated_at || run?.created_at || "");
  return Number.isFinite(parsed) ? parsed : 0;
}

function sortRunsNewestFirst(runs) {
  return [...(runs ?? [])].sort((a, b) => {
    const timeDiff = Date.parse(b?.created_at || "") - Date.parse(a?.created_at || "");
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    return (b?.id ?? 0) - (a?.id ?? 0);
  });
}

function latestNonSkippedRun(runs, predicate = () => true) {
  for (const run of sortRunsNewestFirst(runs)) {
    if (run?.status && run.status !== "completed") continue;
    if (!run?.conclusion || run.conclusion === "skipped") continue;
    if (predicate(run)) return run;
  }
  return null;
}

function isFailedRun(run) {
  return Boolean(run && FAILED_CONCLUSIONS.has(run.conclusion));
}

function runFingerprint(run) {
  return `${run.id}:${run.run_attempt ?? 1}`;
}

function isTrustedAlertIssue(issue) {
  return (
    Boolean(issue) &&
    !issue.pull_request &&
    isTrustedAlertAuthor(issue?.user?.login) &&
    typeof issue.body === "string" &&
    issue.body.includes(MARKER_BASE)
  );
}

function isRunAlreadyReported(issue, comments, fingerprint) {
  const marker = stalledRunMarker(fingerprint);
  if (isTrustedAlertIssue(issue) && issue.body.includes(marker)) return true;
  return (comments ?? []).some(
    (comment) =>
      isTrustedAlertAuthor(comment?.user?.login) &&
      typeof comment?.body === "string" &&
      comment.body.includes(marker),
  );
}

function formatFailedJobs(jobs) {
  const failed = (jobs ?? []).filter(
    (job) => FAILED_CONCLUSIONS.has(job.conclusion) || (job.status !== "completed" && job.conclusion !== "skipped"),
  );
  if (failed.length === 0) {
    return "- No individual failed job was reported; inspect the workflow run summary.";
  }
  return failed
    .map((job) => {
      const status = job.conclusion || job.status || "failed";
      return job.html_url
        ? `- [${job.name}](${job.html_url}) (${status})`
        : `- ${job.name} (${status})`;
    })
    .join("\n");
}

function formatInFlightLine(inFlightSha) {
  if (inFlightSha) {
    return `The \`${IN_FLIGHT_BRANCH}\` mark is currently set at \`${inFlightSha}\`, so subsequent releases remain paused until this release is retried or abandoned.`;
  }
  return `The \`${IN_FLIGHT_BRANCH}\` mark is not currently set.`;
}

function formatMentionsLine(mentions) {
  if (!mentions || mentions.length === 0) return null;
  return `- Maintainers: ${mentions.join(", ")}`;
}

function buildAlertTitle({ workflowName, releaseLabel, conclusion }) {
  if (workflowName === "Release") {
    return `Release stalled: ${releaseLabel} (${conclusion})`;
  }
  return `Release workflow failed: ${workflowName} (${conclusion})`;
}

function buildAlertBody({
  key,
  fingerprint,
  workflowName,
  releaseLabel,
  headSha,
  runUrl,
  runAttempt,
  conclusion,
  jobs,
  inFlightSha,
  mentions,
}) {
  const attemptNote = runAttempt && runAttempt > 1 ? ` (attempt ${runAttempt})` : "";
  const lines = [
    MARKER_BASE,
    stalledKeyMarker(key),
    stalledRunMarker(fingerprint),
    "",
    `The **${workflowName}** workflow ended with \`${conclusion}\` for \`${releaseLabel}\` (\`${headSha}\`)${attemptNote} and needs maintainer intervention.`,
    "",
    `- Failed run: ${runUrl}`,
    `- Release status: ${formatInFlightLine(inFlightSha)}`,
  ];
  const mentionsLine = formatMentionsLine(mentions);
  if (mentionsLine) lines.push(mentionsLine);
  lines.push(
    "",
    "### Failed jobs",
    "",
    formatFailedJobs(jobs),
    "",
    "### Next steps",
    "",
    "Follow `docs/packaging/release-runbook.md` (Section 3, Recovery and retry): inspect the failed run, re-run failed jobs (running `check-upstream-freshness.mjs` first if production approval already succeeded), or run the **Abandon release** workflow if this release should not publish. Publication and approval gates remain intact.",
  );
  return lines.join("\n");
}

function buildUpdateComment({ fingerprint, workflowName, runUrl, runAttempt, conclusion, jobs, inFlightSha, mentions }) {
  const attemptNote = runAttempt && runAttempt > 1 ? ` (attempt ${runAttempt})` : "";
  const lines = [
    stalledRunMarker(fingerprint),
    "",
    `The **${workflowName}** workflow failed again with \`${conclusion}\`${attemptNote}: ${runUrl}`,
    "",
    formatInFlightLine(inFlightSha),
  ];
  if (mentions && mentions.length > 0) {
    lines.push("", `Notifying ${mentions.join(", ")}.`);
  }
  lines.push("", "### Failed jobs", "", formatFailedJobs(jobs));
  return lines.join("\n");
}

async function resolveMaintainers({ client, configuredMaintainers, approvalEnvironment }) {
  const configured = parseMaintainerList(configuredMaintainers);
  if (configured.mentions.length > 0) return configured;
  if (approvalEnvironment && typeof client.listEnvironmentReviewers === "function") {
    return client.listEnvironmentReviewers(approvalEnvironment);
  }
  return { assignees: [], mentions: [] };
}

export async function reconcileStalledReleases({
  client,
  repository = client.repository ?? "",
  configuredMaintainers = "",
  approvalEnvironment = "production",
}) {
  const [inFlightSha, rawReleaseRuns, rawVersionRuns, rawAbandonRuns, rawOpenIssues, rawClosedIssues] = await Promise.all([
    client.getInFlightSha(),
    client.listWorkflowRuns("release.yml"),
    client.listWorkflowRuns("version.yml"),
    client.listWorkflowRuns("abandon.yml"),
    client.listOpenStalledIssues(),
    typeof client.listClosedStalledIssues === "function" ? client.listClosedStalledIssues() : Promise.resolve([]),
  ]);

  const releaseRuns = (rawReleaseRuns ?? []).filter((run) => isTrustedWorkflowRun(run, "release.yml", repository));
  const versionRuns = (rawVersionRuns ?? []).filter((run) => isTrustedWorkflowRun(run, "version.yml", repository));
  const abandonRuns = (rawAbandonRuns ?? []).filter((run) => isTrustedWorkflowRun(run, "abandon.yml", repository));
  const openIssues = (rawOpenIssues ?? []).filter(isTrustedAlertIssue);
  const closedIssues = (rawClosedIssues ?? []).filter(isTrustedAlertIssue);

  const latestVersion = latestNonSkippedRun(versionRuns);
  const latestAbandon = latestNonSkippedRun(abandonRuns);
  const inFlightHasReleaseRun = Boolean(
    inFlightSha &&
      releaseRuns.some(
        (run) =>
          run.head_sha === inFlightSha &&
          (run.status !== "completed" || (run.conclusion && run.conclusion !== "skipped")),
      ),
  );
  const lastResolutionMs = Math.max(
    runTimestampMs(latestNonSkippedRun(releaseRuns, (run) => run.conclusion === "success")),
    runTimestampMs(latestNonSkippedRun(abandonRuns, (run) => run.conclusion === "success")),
  );

  const activeAlerts = [];

  if (inFlightSha) {
    // While the in-flight mark is still set, ignore duplicate-dispatch Release runs
    // that saw the release already claimed and exited successfully; a real success
    // removes the mark first.
    const failedReleaseRun = latestNonSkippedRun(
      releaseRuns,
      (run) => run.head_sha === inFlightSha && isFailedRun(run),
    );
    if (failedReleaseRun) {
      activeAlerts.push({
        key: `commit:${inFlightSha}`,
        workflowName: failedReleaseRun.name || "Release",
        run: failedReleaseRun,
      });
    }
  } else {
    const latestRelease = latestNonSkippedRun(releaseRuns);
    if (isFailedRun(latestRelease)) {
      const abandonedAfterFailure =
        latestAbandon &&
        latestAbandon.conclusion === "success" &&
        runTimestampMs(latestAbandon) >= runTimestampMs(latestRelease);
      if (!abandonedAfterFailure) {
        activeAlerts.push({
          key: `commit:${latestRelease.head_sha}`,
          workflowName: latestRelease.name || "Release",
          run: latestRelease,
        });
      }
    }
  }

  let activeVersionFailure = isFailedRun(latestVersion) ? latestVersion : null;
  if (!activeVersionFailure && inFlightSha && !inFlightHasReleaseRun) {
    // If Version set intentional-release/in-flight and failed before starting Release,
    // later Version runs see the mark and exit successfully without recovering the release.
    activeVersionFailure = latestNonSkippedRun(
      versionRuns,
      (run) => isFailedRun(run) && runTimestampMs(run) >= lastResolutionMs,
    );
  }
  if (activeVersionFailure) {
    activeAlerts.push({
      key: "workflow:version.yml",
      workflowName: activeVersionFailure.name || "Version",
      run: activeVersionFailure,
    });
  }

  if (isFailedRun(latestAbandon)) {
    activeAlerts.push({
      key: "workflow:abandon.yml",
      workflowName: latestAbandon.name || "Abandon release",
      run: latestAbandon,
    });
  }

  const created = [];
  const commented = [];
  const closed = [];
  let maintainersPromise = null;
  const getMaintainers = () => {
    if (!maintainersPromise) {
      maintainersPromise = resolveMaintainers({ client, configuredMaintainers, approvalEnvironment });
    }
    return maintainersPromise;
  };

  for (const alert of activeAlerts) {
    const fingerprint = runFingerprint(alert.run);
    const existing = openIssues.find((issue) => extractStalledKey(issue.body) === alert.key);
    if (existing) {
      const comments = await client.listIssueComments(existing.number);
      if (isRunAlreadyReported(existing, comments, fingerprint)) {
        continue;
      }
      const [jobs, maintainers] = await Promise.all([client.listRunJobs(alert.run.id), getMaintainers()]);
      const commentBody = buildUpdateComment({
        fingerprint,
        workflowName: alert.workflowName,
        runUrl: alert.run.html_url,
        runAttempt: alert.run.run_attempt ?? 1,
        conclusion: alert.run.conclusion,
        jobs,
        inFlightSha,
        mentions: maintainers.mentions,
      });
      await client.commentOnIssue(existing.number, commentBody);
      commented.push({ issueNumber: existing.number, key: alert.key, run: fingerprint });
      continue;
    }

    // Do not reopen a duplicate alert if a trusted closed issue already reported this exact run.
    let previouslyReportedAndClosed = false;
    for (const closedIssue of closedIssues) {
      if (extractStalledKey(closedIssue.body) !== alert.key) continue;
      if (isRunAlreadyReported(closedIssue, [], fingerprint)) {
        previouslyReportedAndClosed = true;
        break;
      }
      const closedComments = await client.listIssueComments(closedIssue.number);
      if (isRunAlreadyReported(closedIssue, closedComments, fingerprint)) {
        previouslyReportedAndClosed = true;
        break;
      }
    }
    if (previouslyReportedAndClosed) {
      continue;
    }

    const [jobs, maintainers] = await Promise.all([client.listRunJobs(alert.run.id), getMaintainers()]);
    const headSha = alert.run.head_sha ?? "";
    const releaseLabel = alert.run.head_branch || headSha.slice(0, 12) || "unknown";
    const title = buildAlertTitle({
      workflowName: alert.workflowName,
      releaseLabel,
      conclusion: alert.run.conclusion,
    });
    const body = buildAlertBody({
      key: alert.key,
      fingerprint,
      workflowName: alert.workflowName,
      releaseLabel,
      headSha,
      runUrl: alert.run.html_url,
      runAttempt: alert.run.run_attempt ?? 1,
      conclusion: alert.run.conclusion,
      jobs,
      inFlightSha,
      mentions: maintainers.mentions,
    });
    const issue = await client.createIssue({
      title,
      body,
      assignees: maintainers.assignees,
    });
    created.push({ issueNumber: issue.number, key: alert.key, run: fingerprint });
  }

  const activeKeys = new Set(activeAlerts.map((alert) => alert.key));
  for (const issue of openIssues) {
    const key = extractStalledKey(issue.body);
    if (!key || activeKeys.has(key)) continue;

    if (key.startsWith("commit:")) {
      const commitSha = key.slice("commit:".length);
      if (inFlightSha === commitSha) continue;
      const succeededRelease = latestNonSkippedRun(
        releaseRuns,
        (run) => run.head_sha === commitSha && run.conclusion === "success",
      );
      let resolutionLine;
      if (succeededRelease) {
        resolutionLine = `Resolved by **Release** run ${succeededRelease.html_url} (\`success\`). Closing this stalled-release alert.`;
      } else if (latestAbandon && latestAbandon.conclusion === "success") {
        resolutionLine = `Release \`${commitSha}\` is no longer in flight (see **Abandon release** run ${latestAbandon.html_url}${inFlightSha ? `; a newer release is now in flight at \`${inFlightSha}\`` : ""}). Closing this stalled-release alert.`;
      } else {
        resolutionLine = `Release \`${commitSha}\` is no longer in flight (${formatInFlightLine(inFlightSha)}). Closing this stalled-release alert.`;
      }
      await client.commentOnIssue(issue.number, resolutionLine);
      await client.closeIssue(issue.number);
      closed.push({ issueNumber: issue.number, key });
      continue;
    }

    if (key === "workflow:version.yml" || key.startsWith("workflow:Version:")) {
      if (inFlightSha && !inFlightHasReleaseRun) continue;
      if (latestVersion && latestVersion.conclusion === "success") {
        await client.commentOnIssue(
          issue.number,
          `Resolved by **Version** run ${latestVersion.html_url} (\`success\`). Closing this stalled-release alert.`,
        );
        await client.closeIssue(issue.number);
        closed.push({ issueNumber: issue.number, key });
      }
      continue;
    }

    if (key === "workflow:abandon.yml" || key.startsWith("workflow:Abandon release:")) {
      if (latestAbandon && latestAbandon.conclusion === "success") {
        await client.commentOnIssue(
          issue.number,
          `Resolved by **Abandon release** run ${latestAbandon.html_url} (\`success\`). Closing this stalled-release alert.`,
        );
        await client.closeIssue(issue.number);
        closed.push({ issueNumber: issue.number, key });
      }
    }
  }

  return { created, commented, closed };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const client = createGitHubClient({
    token: process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? "",
    repository: process.env.GITHUB_REPOSITORY ?? "",
  });
  reconcileStalledReleases({
    client,
    configuredMaintainers: process.env.RELEASE_ALERT_MAINTAINERS ?? "",
    approvalEnvironment: process.env.APPROVAL_ENVIRONMENT ?? "production",
  })
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    })
    .catch((error) => {
      process.stderr.write(`notify-stalled-release: ${error.message}\n`);
      process.exit(1);
    });
}
