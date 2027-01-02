import assert from "node:assert/strict";
import test from "node:test";

import {
  extractStalledKey,
  parseMaintainerList,
  reconcileStalledReleases,
  stalledKeyMarker,
  stalledRunMarker,
} from "./notify-stalled-release.mjs";

function makeFakeClient({
  inFlightSha = null,
  releaseRuns = [],
  versionRuns = [],
  abandonRuns = [],
  jobsByRunId = {},
  openIssues = [],
  commentsByIssue = {},
  envReviewers = { assignees: ["maintainer-a"], mentions: ["@maintainer-a"] },
} = {}) {
  const created = [];
  const commented = [];
  const closed = [];
  const client = {
    async getInFlightSha() {
      return inFlightSha;
    },
    async listWorkflowRuns(workflowFile) {
      if (workflowFile === "release.yml") return releaseRuns;
      if (workflowFile === "version.yml") return versionRuns;
      if (workflowFile === "abandon.yml") return abandonRuns;
      return [];
    },
    async listRunJobs(runId) {
      return jobsByRunId[runId] ?? [];
    },
    async listOpenStalledIssues() {
      return openIssues;
    },
    async listIssueComments(issueNumber) {
      return commentsByIssue[issueNumber] ?? [];
    },
    async listEnvironmentReviewers() {
      return envReviewers;
    },
    async createIssue(payload) {
      const issue = { number: 100 + created.length + 1, ...payload };
      created.push(issue);
      openIssues.push(issue);
      return issue;
    },
    async commentOnIssue(issueNumber, body) {
      commented.push({ issueNumber, body });
      commentsByIssue[issueNumber] = [...(commentsByIssue[issueNumber] ?? []), { body }];
      return { issueNumber, body };
    },
    async closeIssue(issueNumber) {
      closed.push(issueNumber);
      return { number: issueNumber, state: "closed" };
    },
  };
  return { client, created, commented, closed };
}

test("parseMaintainerList extracts user assignees and @-mentions for users and teams", () => {
  assert.deepEqual(parseMaintainerList("alice, @org/release-team bob @ALICE"), {
    assignees: ["alice", "bob"],
    mentions: ["@alice", "@org/release-team", "@bob"],
  });
});

test("failed Release run opens a maintainer issue assigned and mentioned to production environment reviewers", async () => {
  const sha = "f8a300c06774f712364b130682d48ff98de49ab1";
  const { client, created, commented } = makeFakeClient({
    inFlightSha: sha,
    releaseRuns: [
      {
        id: 52998466604,
        name: "Release",
        conclusion: "failure",
        run_attempt: 1,
        head_branch: "0.6.1",
        head_sha: sha,
        created_at: "2026-12-31T16:30:00Z",
        updated_at: "2026-12-31T16:34:00Z",
        html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/52998466604",
      },
    ],
    jobsByRunId: {
      52998466604: [
        {
          name: "build / Build candidate container image",
          status: "completed",
          conclusion: "failure",
          html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/52998466604/job/164104752400",
        },
        {
          name: "build / Pack the npm packages",
          status: "completed",
          conclusion: "success",
          html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/52998466604/job/164104752399",
        },
      ],
    },
    envReviewers: {
      assignees: ["release-owner"],
      mentions: ["@release-owner", "@wyrd-company/maintainers"],
    },
  });

  const result = await reconcileStalledReleases({ client });

  assert.equal(result.created.length, 1);
  assert.equal(created.length, 1);
  assert.equal(commented.length, 0);
  assert.equal(created[0].title, "Release stalled: 0.6.1 (failure)");
  assert.deepEqual(created[0].assignees, ["release-owner"]);
  assert.match(created[0].body, /@release-owner/u);
  assert.match(created[0].body, /@wyrd-company\/maintainers/u);
  assert.match(created[0].body, /https:\/\/github\.com\/wyrd-company\/kiroshi\/actions\/runs\/52998466604/u);
  assert.match(created[0].body, /Build candidate container image/u);
  assert.doesNotMatch(created[0].body, /Pack the npm packages/u);
  assert.match(created[0].body, /intentional-release\/in-flight/u);
  assert.equal(extractStalledKey(created[0].body), `commit:${sha}`);

  // Running reconciliation again for the same failed attempt is an idempotent no-op.
  const secondPass = await reconcileStalledReleases({ client });
  assert.deepEqual(secondPass, { created: [], commented: [], closed: [] });
  assert.equal(created.length, 1);
  assert.equal(commented.length, 0);
});

test("repeated Release failure on a new attempt comments once with maintainer mention instead of duplicating the issue", async () => {
  const sha = "f8a300c06774f712364b130682d48ff98de49ab1";
  const { client, created, commented } = makeFakeClient({
    inFlightSha: sha,
    releaseRuns: [
      {
        id: 52998466604,
        name: "Release",
        conclusion: "timed_out",
        run_attempt: 2,
        head_branch: "0.6.1",
        head_sha: sha,
        created_at: "2026-12-31T16:30:00Z",
        updated_at: "2026-12-31T17:00:00Z",
        html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/52998466604",
      },
    ],
    jobsByRunId: {
      52998466604: [
        {
          name: "smoke-ghcr / Smoke test container image",
          status: "completed",
          conclusion: "timed_out",
          html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/52998466604/job/164104752500",
        },
      ],
    },
    openIssues: [
      {
        number: 42,
        title: "Release stalled: 0.6.1 (failure)",
        body: `<!-- kiroshi-stalled-release -->\n${stalledKeyMarker(`commit:${sha}`)}\n${stalledRunMarker("52998466604:1")}`,
      },
    ],
  });

  const result = await reconcileStalledReleases({
    client,
    configuredMaintainers: "oncall-maintainer",
  });

  assert.equal(result.created.length, 0);
  assert.equal(result.commented.length, 1);
  assert.equal(created.length, 0);
  assert.equal(commented.length, 1);
  assert.equal(commented[0].issueNumber, 42);
  assert.match(commented[0].body, /attempt 2/u);
  assert.match(commented[0].body, /@oncall-maintainer/u);
  assert.match(commented[0].body, /Smoke test container image/u);

  // Reconciling again does not duplicate the attempt 2 comment.
  const secondPass = await reconcileStalledReleases({
    client,
    configuredMaintainers: "oncall-maintainer",
  });
  assert.deepEqual(secondPass, { created: [], commented: [], closed: [] });
});

test("abandoned release alert closes even if a newer release already moved the in-flight mark to another commit", async () => {
  const commitA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const commitB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const { client, commented, closed } = makeFakeClient({
    inFlightSha: commitB,
    releaseRuns: [
      {
        id: 100,
        name: "Release",
        conclusion: "failure",
        run_attempt: 1,
        head_branch: "0.6.1",
        head_sha: commitA,
        created_at: "2026-12-31T16:30:00Z",
        updated_at: "2026-12-31T16:35:00Z",
        html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/100",
      },
    ],
    abandonRuns: [
      {
        id: 101,
        name: "Abandon release",
        conclusion: "success",
        run_attempt: 1,
        head_branch: "main",
        head_sha: commitB,
        created_at: "2026-12-31T16:40:00Z",
        updated_at: "2026-12-31T16:41:00Z",
        html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/101",
      },
    ],
    openIssues: [
      {
        number: 55,
        title: "Release stalled: 0.6.1 (failure)",
        body: `<!-- kiroshi-stalled-release -->\n${stalledKeyMarker(`commit:${commitA}`)}\n${stalledRunMarker("100:1")}`,
      },
    ],
  });

  const result = await reconcileStalledReleases({ client });

  assert.deepEqual(result.closed, [{ issueNumber: 55, key: `commit:${commitA}` }]);
  assert.deepEqual(closed, [55]);
  assert.equal(commented.length, 1);
  assert.match(commented[0].body, /actions\/runs\/101/u);
  assert.match(commented[0].body, new RegExp(commitB, "u"));
});

test("failed Release after clearing in-flight still alerts, and closes once a retry succeeds", async () => {
  const sha = "cccccccccccccccccccccccccccccccccccccccc";
  const failedState = makeFakeClient({
    inFlightSha: null,
    releaseRuns: [
      {
        id: 200,
        name: "Release",
        conclusion: "failure",
        run_attempt: 1,
        head_branch: "0.7.0",
        head_sha: sha,
        created_at: "2026-12-31T18:00:00Z",
        updated_at: "2026-12-31T18:05:00Z",
        html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/200",
      },
    ],
  });
  const opened = await reconcileStalledReleases({ client: failedState.client });
  assert.equal(opened.created.length, 1);

  const succeededState = makeFakeClient({
    inFlightSha: null,
    releaseRuns: [
      {
        id: 200,
        name: "Release",
        conclusion: "success",
        run_attempt: 2,
        head_branch: "0.7.0",
        head_sha: sha,
        created_at: "2026-12-31T18:00:00Z",
        updated_at: "2026-12-31T18:15:00Z",
        html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/200",
      },
    ],
    openIssues: [
      {
        number: 101,
        title: "Release stalled: 0.7.0 (failure)",
        body: failedState.created[0].body,
      },
    ],
  });
  const resolved = await reconcileStalledReleases({ client: succeededState.client });
  assert.deepEqual(resolved.closed, [{ issueNumber: 101, key: `commit:${sha}` }]);
  assert.deepEqual(succeededState.closed, [101]);
  assert.match(succeededState.commented[0].body, /actions\/runs\/200/u);
});

test("failed Version and Abandon release alerts open with maintainer mentions and close once a subsequent run succeeds", async () => {
  const sha1 = "1111111111111111111111111111111111111111";
  const sha2 = "2222222222222222222222222222222222222222";

  const failedBoth = makeFakeClient({
    inFlightSha: null,
    versionRuns: [
      {
        id: 300,
        name: "Version",
        conclusion: "failure",
        run_attempt: 1,
        head_branch: "main",
        head_sha: sha1,
        created_at: "2026-12-31T19:00:00Z",
        updated_at: "2026-12-31T19:01:00Z",
        html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/300",
      },
    ],
    abandonRuns: [
      {
        id: 400,
        name: "Abandon release",
        conclusion: "failure",
        run_attempt: 1,
        head_branch: "main",
        head_sha: sha1,
        created_at: "2026-12-31T19:02:00Z",
        updated_at: "2026-12-31T19:03:00Z",
        html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/400",
      },
    ],
  });

  const opened = await reconcileStalledReleases({ client: failedBoth.client });
  assert.equal(opened.created.length, 2);
  assert.deepEqual(
    opened.created.map((item) => item.key),
    ["workflow:version.yml", "workflow:abandon.yml"],
  );
  assert.match(failedBoth.created[0].body, /@maintainer-a/u);
  assert.match(failedBoth.created[1].body, /@maintainer-a/u);

  // Subsequent successful runs (even at a newer commit) close both alerts.
  const recovered = makeFakeClient({
    inFlightSha: null,
    versionRuns: [
      {
        id: 301,
        name: "Version",
        conclusion: "success",
        run_attempt: 1,
        head_branch: "main",
        head_sha: sha2,
        created_at: "2026-12-31T19:10:00Z",
        updated_at: "2026-12-31T19:11:00Z",
        html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/301",
      },
      ...failedBoth.created.length ? [{ id: 300, name: "Version", conclusion: "failure", created_at: "2026-12-31T19:00:00Z" }] : [],
    ],
    abandonRuns: [
      {
        id: 401,
        name: "Abandon release",
        conclusion: "success",
        run_attempt: 1,
        head_branch: "main",
        head_sha: sha2,
        created_at: "2026-12-31T19:12:00Z",
        updated_at: "2026-12-31T19:13:00Z",
        html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/401",
      },
    ],
    openIssues: [
      { number: 101, title: failedBoth.created[0].title, body: failedBoth.created[0].body },
      { number: 102, title: failedBoth.created[1].title, body: failedBoth.created[1].body },
    ],
  });

  const resolved = await reconcileStalledReleases({ client: recovered.client });
  assert.deepEqual(resolved.closed, [
    { issueNumber: 101, key: "workflow:version.yml" },
    { issueNumber: 102, key: "workflow:abandon.yml" },
  ]);
  assert.deepEqual(recovered.closed, [101, 102]);
  assert.match(recovered.commented[0].body, /actions\/runs\/301/u);
  assert.match(recovered.commented[1].body, /actions\/runs\/401/u);
});
