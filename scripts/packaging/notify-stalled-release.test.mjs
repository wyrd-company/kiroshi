import assert from "node:assert/strict";
import test from "node:test";

import {
  extractStalledKey,
  handleWorkflowRunEvent,
  stalledKeyMarker,
} from "./notify-stalled-release.mjs";

function makeFakeClient({ inFlightSha = null, jobs = [], openIssues = [] } = {}) {
  const created = [];
  const commented = [];
  const closed = [];
  const client = {
    async getInFlightSha() {
      return inFlightSha;
    },
    async listRunJobs() {
      return jobs;
    },
    async listOpenStalledIssues() {
      return openIssues;
    },
    async createIssue(payload) {
      const issue = { number: 100 + created.length + 1, ...payload };
      created.push(issue);
      openIssues.push(issue);
      return issue;
    },
    async commentOnIssue(issueNumber, body) {
      commented.push({ issueNumber, body });
      return { issueNumber, body };
    },
    async closeIssue(issueNumber) {
      closed.push(issueNumber);
      return { number: issueNumber, state: "closed" };
    },
  };
  return { client, created, commented, closed };
}

test("failed Release run opens a maintainer issue with failed run link, failed jobs, and in-flight status", async () => {
  const sha = "f8a300c06774f712364b130682d48ff98de49ab1";
  const { client, created, commented } = makeFakeClient({
    inFlightSha: sha,
    jobs: [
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
  });

  const result = await handleWorkflowRunEvent({
    workflowRun: {
      id: 52998466604,
      name: "Release",
      conclusion: "failure",
      run_attempt: 1,
      head_branch: "0.6.1",
      head_sha: sha,
      html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/52998466604",
    },
    client,
  });

  assert.equal(result.action, "created");
  assert.equal(created.length, 1);
  assert.equal(commented.length, 0);
  assert.equal(created[0].title, "Release stalled: 0.6.1 (failure)");
  assert.match(created[0].body, /https:\/\/github\.com\/wyrd-company\/kiroshi\/actions\/runs\/52998466604/u);
  assert.match(created[0].body, /Build candidate container image/u);
  assert.doesNotMatch(created[0].body, /Pack the npm packages/u);
  assert.match(created[0].body, /intentional-release\/in-flight/u);
  assert.equal(extractStalledKey(created[0].body), `commit:${sha}`);
});

test("repeated Release failure comments on existing open issue instead of duplicating it", async () => {
  const sha = "f8a300c06774f712364b130682d48ff98de49ab1";
  const { client, created, commented } = makeFakeClient({
    inFlightSha: sha,
    jobs: [
      {
        name: "smoke-ghcr / Smoke test container image",
        status: "completed",
        conclusion: "timed_out",
        html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/52998466604/job/164104752500",
      },
    ],
    openIssues: [
      {
        number: 42,
        title: "Release stalled: 0.6.1 (failure)",
        body: `<!-- kiroshi-stalled-release -->\n${stalledKeyMarker(`commit:${sha}`)}`,
      },
    ],
  });

  const result = await handleWorkflowRunEvent({
    workflowRun: {
      id: 52998466604,
      name: "Release",
      conclusion: "timed_out",
      run_attempt: 2,
      head_branch: "0.6.1",
      head_sha: sha,
      html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/52998466604",
    },
    client,
  });

  assert.equal(result.action, "commented");
  assert.equal(result.issueNumber, 42);
  assert.equal(created.length, 0);
  assert.equal(commented.length, 1);
  assert.equal(commented[0].issueNumber, 42);
  assert.match(commented[0].body, /attempt 2/u);
  assert.match(commented[0].body, /Smoke test container image/u);
});

test("successful Release closes matching stalled issue only after in-flight mark clears", async () => {
  const sha = "f8a300c06774f712364b130682d48ff98de49ab1";
  const openIssue = {
    number: 42,
    title: "Release stalled: 0.6.1 (failure)",
    body: `<!-- kiroshi-stalled-release -->\n${stalledKeyMarker(`commit:${sha}`)}`,
  };

  const stillInFlight = makeFakeClient({
    inFlightSha: sha,
    openIssues: [openIssue],
  });
  const blockedResult = await handleWorkflowRunEvent({
    workflowRun: {
      id: 52998466604,
      name: "Release",
      conclusion: "success",
      head_branch: "0.6.1",
      head_sha: sha,
      html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/52998466604",
    },
    client: stillInFlight.client,
  });
  assert.equal(blockedResult.action, "noop");
  assert.equal(stillInFlight.closed.length, 0);

  const cleared = makeFakeClient({
    inFlightSha: null,
    openIssues: [openIssue],
  });
  const closedResult = await handleWorkflowRunEvent({
    workflowRun: {
      id: 52998466604,
      name: "Release",
      conclusion: "success",
      head_branch: "0.6.1",
      head_sha: sha,
      html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/52998466604",
    },
    client: cleared.client,
  });
  assert.deepEqual(closedResult, { action: "closed", issues: [42] });
  assert.deepEqual(cleared.closed, [42]);
  assert.equal(cleared.commented.length, 1);
  assert.match(cleared.commented[0].body, /actions\/runs\/52998466604/u);
});

test("successful Abandon release closes open stalled commit issues when in-flight mark is cleared", async () => {
  const sha = "f8a300c06774f712364b130682d48ff98de49ab1";
  const { client, commented, closed } = makeFakeClient({
    inFlightSha: null,
    openIssues: [
      {
        number: 55,
        title: "Release stalled: 0.6.1 (failure)",
        body: `<!-- kiroshi-stalled-release -->\n${stalledKeyMarker(`commit:${sha}`)}`,
      },
    ],
  });

  const result = await handleWorkflowRunEvent({
    workflowRun: {
      id: 53099999999,
      name: "Abandon release",
      conclusion: "success",
      head_branch: "main",
      head_sha: "1111111111111111111111111111111111111111",
      html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/53099999999",
    },
    client,
  });

  assert.deepEqual(result, { action: "closed", issues: [55] });
  assert.deepEqual(closed, [55]);
  assert.equal(commented.length, 1);
  assert.match(commented[0].body, /Abandon release/u);
});

test("failed Version workflow opens an alert issue without touching open issues on normal Version success", async () => {
  const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const successCase = makeFakeClient({ inFlightSha: null });
  const noop = await handleWorkflowRunEvent({
    workflowRun: {
      id: 1001,
      name: "Version",
      conclusion: "success",
      head_branch: "main",
      head_sha: sha,
      html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/1001",
    },
    client: successCase.client,
  });
  assert.equal(noop.action, "noop");
  assert.equal(successCase.created.length, 0);

  const failureCase = makeFakeClient({
    inFlightSha: sha,
    jobs: [
      {
        name: "Start",
        status: "completed",
        conclusion: "failure",
        html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/1002/job/1",
      },
    ],
  });
  const createdResult = await handleWorkflowRunEvent({
    workflowRun: {
      id: 1002,
      name: "Version",
      conclusion: "failure",
      head_branch: "main",
      head_sha: sha,
      html_url: "https://github.com/wyrd-company/kiroshi/actions/runs/1002",
    },
    client: failureCase.client,
  });
  assert.equal(createdResult.action, "created");
  assert.equal(failureCase.created[0].title, "Release workflow failed: Version (failure)");
  assert.equal(extractStalledKey(failureCase.created[0].body), `commit:${sha}`);
});
