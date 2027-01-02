#!/usr/bin/env node
// Opens or updates a GitHub issue when a release workflow stops and needs
// maintainer intervention, and closes the issue automatically once the release
// succeeds or is abandoned.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MARKER_BASE = "<!-- kiroshi-stalled-release -->";
const IN_FLIGHT_BRANCH = "intentional-release/in-flight";
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "cancelled", "action_required", "stale"]);

export function stalledKeyMarker(key) {
  return `<!-- kiroshi-stalled-release:key=${key} -->`;
}

export function extractStalledKey(body) {
  const match = String(body ?? "").match(/<!-- kiroshi-stalled-release:key=([^\s>]+) -->/u);
  return match ? match[1] : null;
}

export function createGitHubClient({ token, repository, apiBase = "https://api.github.com", fetchImpl = fetch }) {
  if (!token) throw new Error("GITHUB_TOKEN is required.");
  if (!repository || !repository.includes("/")) {
    throw new Error(`GITHUB_REPOSITORY must be owner/repo, got "${repository ?? ""}".`);
  }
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

  async function listOpenStalledIssues() {
    const issues = [];
    for (let page = 1; page <= 10; page += 1) {
      const batch = await request(
        "GET",
        `/repos/${repository}/issues?state=open&per_page=100&page=${page}`,
      );
      for (const issue of batch ?? []) {
        if (issue.pull_request) continue;
        if (typeof issue.body === "string" && issue.body.includes(MARKER_BASE)) {
          issues.push(issue);
        }
      }
      if (!batch || batch.length < 100) break;
    }
    return issues;
  }

  async function createIssue({ title, body }) {
    return request("POST", `/repos/${repository}/issues`, { body: { title, body } });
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
    getInFlightSha,
    listRunJobs,
    listOpenStalledIssues,
    createIssue,
    commentOnIssue,
    closeIssue,
  };
}

function formatFailedJobs(jobs) {
  const failed = jobs.filter(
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

function buildAlertTitle({ workflowName, releaseLabel, conclusion }) {
  if (workflowName === "Release") {
    return `Release stalled: ${releaseLabel} (${conclusion})`;
  }
  return `Release workflow failed: ${workflowName} (${conclusion})`;
}

function buildAlertBody({ key, workflowName, releaseLabel, headSha, runUrl, runAttempt, conclusion, jobs, inFlightSha }) {
  const attemptNote = runAttempt && runAttempt > 1 ? ` (attempt ${runAttempt})` : "";
  return [
    MARKER_BASE,
    stalledKeyMarker(key),
    "",
    `The **${workflowName}** workflow ended with \`${conclusion}\` for \`${releaseLabel}\` (\`${headSha}\`)${attemptNote} and needs maintainer intervention.`,
    "",
    `- Failed run: ${runUrl}`,
    `- Release status: ${formatInFlightLine(inFlightSha)}`,
    "",
    "### Failed jobs",
    "",
    formatFailedJobs(jobs),
    "",
    "### Next steps",
    "",
    "Follow `docs/packaging/release-runbook.md` (Section 3, Recovery and retry): inspect the failed run, re-run failed jobs (running `check-upstream-freshness.mjs` first if production approval already succeeded), or run the **Abandon release** workflow if this release should not publish. Publication and approval gates remain intact.",
  ].join("\n");
}

function buildUpdateComment({ workflowName, runUrl, runAttempt, conclusion, jobs, inFlightSha }) {
  const attemptNote = runAttempt && runAttempt > 1 ? ` (attempt ${runAttempt})` : "";
  return [
    `The **${workflowName}** workflow failed again with \`${conclusion}\`${attemptNote}: ${runUrl}`,
    "",
    formatInFlightLine(inFlightSha),
    "",
    "### Failed jobs",
    "",
    formatFailedJobs(jobs),
  ].join("\n");
}

export async function handleWorkflowRunEvent({ workflowRun, client }) {
  if (!workflowRun) throw new Error("workflow_run payload is required.");
  const workflowName = workflowRun.name ?? "Release";
  const conclusion = workflowRun.conclusion ?? "";
  const runId = workflowRun.id;
  const runAttempt = workflowRun.run_attempt ?? 1;
  const runUrl = workflowRun.html_url;
  const headSha = workflowRun.head_sha ?? "";
  const releaseLabel = workflowRun.head_branch || headSha.slice(0, 12) || "unknown";

  if (!conclusion || conclusion === "skipped") {
    return { action: "noop", reason: "skipped-or-empty-conclusion" };
  }

  if (conclusion === "success") {
    if (workflowName !== "Release" && workflowName !== "Abandon release") {
      return { action: "noop", reason: "non-resolving-success" };
    }
    const openIssues = await client.listOpenStalledIssues();
    if (openIssues.length === 0) {
      return { action: "noop", reason: "no-open-stalled-issues" };
    }
    const inFlightSha = await client.getInFlightSha();
    const closed = [];
    for (const issue of openIssues) {
      const key = extractStalledKey(issue.body);
      if (workflowName === "Release") {
        if (key !== `commit:${headSha}`) continue;
        if (inFlightSha === headSha) continue;
      } else if (workflowName === "Abandon release") {
        if (inFlightSha !== null) continue;
        if (!key || !key.startsWith("commit:")) continue;
      }
      await client.commentOnIssue(
        issue.number,
        `Resolved by **${workflowName}** run ${runUrl} (\`${conclusion}\`). Closing this stalled-release alert.`,
      );
      await client.closeIssue(issue.number);
      closed.push(issue.number);
    }
    return closed.length > 0
      ? { action: "closed", issues: closed }
      : { action: "noop", reason: "no-matching-issue-to-close" };
  }

  const [inFlightSha, jobs, openIssues] = await Promise.all([
    client.getInFlightSha(),
    client.listRunJobs(runId),
    client.listOpenStalledIssues(),
  ]);

  let key;
  if (workflowName === "Release") {
    key = `commit:${headSha}`;
  } else if (inFlightSha) {
    key = `commit:${inFlightSha}`;
  } else {
    key = `workflow:${workflowName}:${headSha}`;
  }

  const existing = openIssues.find((issue) => extractStalledKey(issue.body) === key);
  if (existing) {
    const commentBody = buildUpdateComment({
      workflowName,
      runUrl,
      runAttempt,
      conclusion,
      jobs,
      inFlightSha,
    });
    await client.commentOnIssue(existing.number, commentBody);
    return { action: "commented", issueNumber: existing.number, key };
  }

  const title = buildAlertTitle({ workflowName, releaseLabel, conclusion });
  const body = buildAlertBody({
    key,
    workflowName,
    releaseLabel,
    headSha,
    runUrl,
    runAttempt,
    conclusion,
    jobs,
    inFlightSha,
  });
  const created = await client.createIssue({ title, body });
  return { action: "created", issueNumber: created.number, key };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath) {
    process.stderr.write("notify-stalled-release: GITHUB_EVENT_PATH is required.\n");
    process.exit(1);
  }
  const event = JSON.parse(readFileSync(eventPath, "utf8"));
  const client = createGitHubClient({
    token: process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? "",
    repository: process.env.GITHUB_REPOSITORY ?? "",
  });
  handleWorkflowRunEvent({ workflowRun: event.workflow_run, client })
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    })
    .catch((error) => {
      process.stderr.write(`notify-stalled-release: ${error.message}\n`);
      process.exit(1);
    });
}
