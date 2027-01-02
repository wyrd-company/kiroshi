import assert from "node:assert/strict";
import test from "node:test";

import {
  TRUSTED_ALERT_AUTHOR,
  createGitHubClient,
  extractStalledKey,
  parseMaintainerList,
  reconcileStalledReleases,
  stalledKeyMarker,
  stalledRunMarker,
} from "./notify-stalled-release.mjs";

const BOT_USER = { login: TRUSTED_ALERT_AUTHOR };
const TEST_REPO = "wyrd-company/kiroshi";

function withRunDefaults(runs, defaultEvent) {
  return (runs ?? []).map((run) => ({
    status: "completed",
    event: defaultEvent,
    head_repository: { full_name: TEST_REPO },
    ...run,
  }));
}

function makeFakeClient({
  repository = TEST_REPO,
  inFlightSha = null,
  releaseRuns = [],
  versionRuns = [],
  abandonRuns = [],
  jobsByRunId = {},
  openIssues = [],
  closedIssues = [],
  commentsByIssue = {},
  envReviewers = { assignees: ["maintainer-a"], mentions: ["@maintainer-a"] },
} = {}) {
  const created = [];
  const commented = [];
  const closed = [];
  const normalizedReleaseRuns = withRunDefaults(releaseRuns, "workflow_dispatch");
  const normalizedVersionRuns = withRunDefaults(versionRuns, "workflow_run");
  const normalizedAbandonRuns = withRunDefaults(abandonRuns, "workflow_dispatch");
  const client = {
    repository,
    async getInFlightSha() {
      return inFlightSha;
    },
    async listWorkflowRuns(workflowFile) {
      if (workflowFile === "release.yml") return normalizedReleaseRuns;
      if (workflowFile === "version.yml") return normalizedVersionRuns;
      if (workflowFile === "abandon.yml") return normalizedAbandonRuns;
      return [];
    },
    async listRunJobs(runId) {
      return jobsByRunId[runId] ?? [];
    },
    async listOpenStalledIssues() {
      return openIssues;
    },
    async listClosedStalledIssues() {
      return closedIssues;
    },
    async listIssueComments(issueNumber) {
      return commentsByIssue[issueNumber] ?? [];
    },
    async listEnvironmentReviewers() {
      return envReviewers;
    },
    async createIssue(payload) {
      const issue = { number: 100 + created.length + 1, user: BOT_USER, ...payload };
      created.push(issue);
      openIssues.push(issue);
      return issue;
    },
    async commentOnIssue(issueNumber, body) {
      commented.push({ issueNumber, body });
      commentsByIssue[issueNumber] = [...(commentsByIssue[issueNumber] ?? []), { user: BOT_USER, body }];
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
        user: BOT_USER,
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
        user: BOT_USER,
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
        user: BOT_USER,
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
      { number: 101, user: BOT_USER, title: failedBoth.created[0].title, body: failedBoth.created[0].body },
      { number: 102, user: BOT_USER, title: failedBoth.created[1].title, body: failedBoth.created[1].body },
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

test("later no-op Version success does not suppress or close Version alert while in-flight mark has no Release run", async () => {
  const markedSha = "dddddddddddddddddddddddddddddddddddddddd";
  const nextSha = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const versionRuns = [
    {
      id: 502,
      name: "Version",
      conclusion: "success",
      run_attempt: 1,
      head_branch: "main",
      head_sha: nextSha,
      created_at: "2026-12-31T20:10:00Z",
      updated_at: "2026-12-31T20:11:00Z",
      html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/502",
    },
    {
      id: 501,
      name: "Version",
      conclusion: "failure",
      run_attempt: 1,
      head_branch: "main",
      head_sha: markedSha,
      created_at: "2026-12-31T20:00:00Z",
      updated_at: "2026-12-31T20:01:00Z",
      html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/501",
    },
  ];

  // Even when both the failed Version and a later no-op Version success land before the check,
  // the alert opens for run 501 because intentional-release/in-flight is set with no Release run.
  const freshCheck = makeFakeClient({
    inFlightSha: markedSha,
    releaseRuns: [],
    versionRuns,
  });
  const opened = await reconcileStalledReleases({ client: freshCheck.client });
  assert.equal(opened.created.length, 1);
  assert.equal(opened.created[0].key, "workflow:version.yml");
  assert.equal(opened.created[0].run, "501:1");
  assert.equal(opened.closed.length, 0);

  // On a subsequent pass with the alert already open, it remains open (never falsely closed).
  const secondPass = await reconcileStalledReleases({ client: freshCheck.client });
  assert.deepEqual(secondPass, { created: [], commented: [], closed: [] });
  assert.equal(freshCheck.closed.length, 0);
});

test("listWorkflowRuns pages past more than 20 skipped runs to find a failed Version run", async () => {
  const skippedPage1 = Array.from({ length: 100 }, (_, index) => ({
    id: 9000 - index,
    name: "Version",
    status: "completed",
    event: "workflow_run",
    head_repository: { full_name: TEST_REPO },
    conclusion: "skipped",
    created_at: "2026-12-31T21:00:00Z",
  }));
  const page2 = [
    {
      id: 8000,
      name: "Version",
      status: "completed",
      event: "workflow_run",
      head_repository: { full_name: TEST_REPO },
      conclusion: "failure",
      run_attempt: 1,
      head_branch: "main",
      head_sha: "ffffffffffffffffffffffffffffffffffffffff",
      created_at: "2026-12-31T20:00:00Z",
      updated_at: "2026-12-31T20:01:00Z",
      html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/8000",
    },
  ];
  const requestedUrls = [];
  const client = createGitHubClient({
    token: "test-token",
    repository: "wyrd-company/kiroshi",
    fetchImpl: async (url) => {
      requestedUrls.push(String(url));
      const page = new URL(String(url)).searchParams.get("page");
      if (page === "1") {
        return new Response(JSON.stringify({ workflow_runs: skippedPage1 }), { status: 200 });
      }
      if (page === "2") {
        return new Response(JSON.stringify({ workflow_runs: page2 }), { status: 200 });
      }
      return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
    },
  });

  const runs = await client.listWorkflowRuns("version.yml");
  assert.equal(requestedUrls.length, 2);
  assert.match(requestedUrls[0], /per_page=100&page=1/u);
  assert.match(requestedUrls[1], /per_page=100&page=2/u);
  assert.equal(runs.length, 101);
  assert.equal(runs[100].id, 8000);
});

test("manually closing an alert suppresses duplicate alerts for the same run but alerts on a new failed run", async () => {
  const sha = "1234567890abcdef1234567890abcdef12345678";
  const closedAlert = {
    number: 77,
    user: BOT_USER,
    title: "Release workflow failed: Version (failure)",
    body: `<!-- kiroshi-stalled-release -->\n${stalledKeyMarker("workflow:version.yml")}\n${stalledRunMarker("600:1")}`,
  };

  const sameRun = makeFakeClient({
    inFlightSha: null,
    versionRuns: [
      {
        id: 600,
        name: "Version",
        conclusion: "failure",
        run_attempt: 1,
        head_branch: "main",
        head_sha: sha,
        created_at: "2026-12-31T21:00:00Z",
        updated_at: "2026-12-31T21:01:00Z",
        html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/600",
      },
    ],
    closedIssues: [closedAlert],
  });
  const suppressed = await reconcileStalledReleases({ client: sameRun.client });
  assert.deepEqual(suppressed, { created: [], commented: [], closed: [] });
  assert.equal(sameRun.created.length, 0);

  // A new failed attempt (600:2) opens a fresh alert.
  const newAttempt = makeFakeClient({
    inFlightSha: null,
    versionRuns: [
      {
        id: 600,
        name: "Version",
        conclusion: "failure",
        run_attempt: 2,
        head_branch: "main",
        head_sha: sha,
        created_at: "2026-12-31T21:00:00Z",
        updated_at: "2026-12-31T21:15:00Z",
        html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/600",
      },
    ],
    closedIssues: [closedAlert],
  });
  const reopened = await reconcileStalledReleases({ client: newAttempt.client });
  assert.equal(reopened.created.length, 1);
  assert.equal(reopened.created[0].run, "600:2");
});

test("untrusted marker issues and comments from outside users are ignored", async () => {
  const sha = "abcdef1234567890abcdef1234567890abcdef12";
  const spoofedIssue = {
    number: 88,
    user: { login: "outside-user" },
    title: "Spoofed alert",
    body: `<!-- kiroshi-stalled-release -->\n${stalledKeyMarker(`commit:${sha}`)}\n${stalledRunMarker("700:1")}`,
  };

  // Spoofed open and closed issues must not suppress creating a real alert.
  const withSpoofedIssue = makeFakeClient({
    inFlightSha: sha,
    releaseRuns: [
      {
        id: 700,
        name: "Release",
        conclusion: "failure",
        run_attempt: 1,
        head_branch: "0.8.0",
        head_sha: sha,
        created_at: "2026-12-31T22:00:00Z",
        updated_at: "2026-12-31T22:05:00Z",
        html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/700",
      },
    ],
    openIssues: [spoofedIssue],
    closedIssues: [spoofedIssue],
  });
  const opened = await reconcileStalledReleases({ client: withSpoofedIssue.client });
  assert.equal(opened.created.length, 1);
  assert.equal(opened.created[0].run, "700:1");

  // A spoofed comment from an outside user on a real bot issue must not suppress the real attempt-2 comment.
  const realOpenIssue = {
    number: 89,
    user: BOT_USER,
    title: "Release stalled: 0.8.0 (failure)",
    body: `<!-- kiroshi-stalled-release -->\n${stalledKeyMarker(`commit:${sha}`)}\n${stalledRunMarker("700:1")}`,
  };
  const withSpoofedComment = makeFakeClient({
    inFlightSha: sha,
    releaseRuns: [
      {
        id: 700,
        name: "Release",
        conclusion: "failure",
        run_attempt: 2,
        head_branch: "0.8.0",
        head_sha: sha,
        created_at: "2026-12-31T22:00:00Z",
        updated_at: "2026-12-31T22:20:00Z",
        html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/700",
      },
    ],
    openIssues: [realOpenIssue],
    commentsByIssue: {
      89: [{ user: { login: "outside-user" }, body: stalledRunMarker("700:2") }],
    },
  });
  const updated = await reconcileStalledReleases({ client: withSpoofedComment.client });
  assert.equal(updated.commented.length, 1);
  assert.equal(updated.commented[0].issueNumber, 89);
  assert.equal(updated.commented[0].run, "700:2");
});

test("duplicate Release dispatch succeeding while in-flight mark stays set does not hide an earlier failed Release run", async () => {
  const sha = "9999999999999999999999999999999999999999";
  const { client, created } = makeFakeClient({
    inFlightSha: sha,
    releaseRuns: [
      {
        id: 802,
        name: "Release",
        conclusion: "success",
        run_attempt: 1,
        head_branch: "0.8.0",
        head_sha: sha,
        created_at: "2026-12-31T23:05:00Z",
        updated_at: "2026-12-31T23:06:00Z",
        html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/802",
      },
      {
        id: 801,
        name: "Release",
        conclusion: "failure",
        run_attempt: 1,
        head_branch: "0.8.0",
        head_sha: sha,
        created_at: "2026-12-31T23:00:00Z",
        updated_at: "2026-12-31T23:04:00Z",
        html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/801",
      },
    ],
  });

  const result = await reconcileStalledReleases({ client });
  assert.equal(result.created.length, 1);
  assert.equal(result.created[0].run, "801:1");
  assert.match(created[0].body, /actions\/runs\/801/u);
});

test("in-progress or waiting Release run counts as active for the marked commit and resolves earlier Version failure", async () => {
  const markedSha = "1212121212121212121212121212121212121212";
  const versionRuns = [
    {
      id: 902,
      name: "Version",
      conclusion: "success",
      run_attempt: 1,
      head_branch: "main",
      head_sha: markedSha,
      created_at: "2026-12-31T23:10:00Z",
      updated_at: "2026-12-31T23:11:00Z",
      html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/902",
    },
    {
      id: 901,
      name: "Version",
      conclusion: "failure",
      run_attempt: 1,
      head_branch: "main",
      head_sha: markedSha,
      created_at: "2026-12-31T23:00:00Z",
      updated_at: "2026-12-31T23:01:00Z",
      html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/901",
    },
  ];
  const waitingReleaseRuns = [
    {
      id: 903,
      name: "Release",
      status: "waiting",
      conclusion: null,
      run_attempt: 1,
      head_branch: "0.8.0",
      head_sha: markedSha,
      created_at: "2026-12-31T23:12:00Z",
      updated_at: "2026-12-31T23:15:00Z",
      html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/903",
    },
  ];

  // Case 1: no alert open yet -> does not open a false alert for the old Version failure.
  const noOpenAlert = makeFakeClient({
    inFlightSha: markedSha,
    releaseRuns: waitingReleaseRuns,
    versionRuns,
  });
  const firstResult = await reconcileStalledReleases({ client: noOpenAlert.client });
  assert.deepEqual(firstResult, { created: [], commented: [], closed: [] });

  // Case 2: an open Version alert already exists -> closes once the healthy Release run exists.
  const withOpenAlert = makeFakeClient({
    inFlightSha: markedSha,
    releaseRuns: waitingReleaseRuns,
    versionRuns,
    openIssues: [
      {
        number: 91,
        user: BOT_USER,
        title: "Release workflow failed: Version (failure)",
        body: `<!-- kiroshi-stalled-release -->\n${stalledKeyMarker("workflow:version.yml")}\n${stalledRunMarker("901:1")}`,
      },
    ],
  });
  const secondResult = await reconcileStalledReleases({ client: withOpenAlert.client });
  assert.deepEqual(secondResult.closed, [{ issueNumber: 91, key: "workflow:version.yml" }]);
  assert.deepEqual(withOpenAlert.closed, [91]);
  assert.match(withOpenAlert.commented[0].body, /actions\/runs\/902/u);
});

test("open Version alert stays open when in-flight mark has no Release run and only a successful Version run is listed", async () => {
  const markedSha = "3434343434343434343434343434343434343434";
  const { client, closed } = makeFakeClient({
    inFlightSha: markedSha,
    releaseRuns: [],
    versionRuns: [
      {
        id: 950,
        name: "Version",
        conclusion: "success",
        run_attempt: 1,
        head_branch: "main",
        head_sha: markedSha,
        created_at: "2026-12-31T23:30:00Z",
        updated_at: "2026-12-31T23:31:00Z",
        html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/950",
      },
    ],
    openIssues: [
      {
        number: 92,
        user: BOT_USER,
        title: "Release workflow failed: Version (failure)",
        body: `<!-- kiroshi-stalled-release -->\n${stalledKeyMarker("workflow:version.yml")}\n${stalledRunMarker("940:1")}`,
      },
    ],
  });

  const result = await reconcileStalledReleases({ client });
  assert.deepEqual(result, { created: [], commented: [], closed: [] });
  assert.deepEqual(closed, []);
});

test("workflow runs from fork pull requests are ignored for both alerting and closing", async () => {
  const forkActionRequired = {
    id: 9901,
    name: "Version",
    status: "completed",
    event: "pull_request",
    head_repository: { full_name: "outsider/kiroshi" },
    conclusion: "action_required",
    run_attempt: 1,
    head_branch: "spoof",
    head_sha: "5656565656565656565656565656565656565656",
    created_at: "2026-12-31T23:40:00Z",
    updated_at: "2026-12-31T23:41:00Z",
    html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/9901",
  };
  const forkSuccess = {
    ...forkActionRequired,
    id: 9902,
    conclusion: "success",
    created_at: "2026-12-31T23:45:00Z",
    updated_at: "2026-12-31T23:46:00Z",
    html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/9902",
  };

  // A fork PR action_required run must not open an alert.
  const noAlert = makeFakeClient({
    inFlightSha: null,
    versionRuns: [forkActionRequired],
  });
  assert.deepEqual(await reconcileStalledReleases({ client: noAlert.client }), {
    created: [],
    commented: [],
    closed: [],
  });

  // A fork PR success run must not close a real open Version alert.
  const keepOpen = makeFakeClient({
    inFlightSha: null,
    versionRuns: [forkSuccess],
    openIssues: [
      {
        number: 93,
        user: BOT_USER,
        title: "Release workflow failed: Version (failure)",
        body: `<!-- kiroshi-stalled-release -->\n${stalledKeyMarker("workflow:version.yml")}\n${stalledRunMarker("9800:1")}`,
      },
    ],
  });
  assert.deepEqual(await reconcileStalledReleases({ client: keepOpen.client }), {
    created: [],
    commented: [],
    closed: [],
  });
  assert.deepEqual(keepOpen.closed, []);
});
