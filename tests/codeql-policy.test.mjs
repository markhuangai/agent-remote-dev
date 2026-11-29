import assert from "node:assert/strict";
import { Console } from "node:console";
import { readFile } from "node:fs/promises";
import { Writable } from "node:stream";
import test from "node:test";
import { evaluateCodeQLJobs, requireCodeQL } from "../.github/scripts/codeql-policy.mjs";

const sourceSha = "a".repeat(40);

function fixture(options = {}) {
  let output = "";
  const stream = new Writable({ write(chunk, _encoding, done) { output += chunk; done(); } });
  const logger = new Console({ stdout: stream, stderr: stream });
  const core = {
    info: logger.info.bind(logger), error: logger.error.bind(logger),
  };
  const github = {
    paginate: async (endpoint, parameters) => (await endpoint(parameters)).data,
    rest: {
      actions: { listJobsForWorkflowRun: async () => ({ data: options.jobs ?? [] }) },
    },
  };
  const context = { repo: { owner: "markhuangai", repo: "agent-remote-dev" }, runId: 90 };
  const env = {
    GITHUB_REPOSITORY: "markhuangai/agent-remote-dev",
    GITHUB_RUN_ID: "90", GITHUB_RUN_ATTEMPT: "1", GITHUB_WORKFLOW_SHA: "c".repeat(40),
    GITHUB_RETENTION_DAYS: "90", SOURCE_SHA: sourceSha, ...options.env,
  };
  return {
    github, context, core, env,
    get output() { return output; },
    get records() { return output.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)); },
  };
}

const job = (language, run_attempt = 1, conclusion = "success", id = run_attempt) => ({
  id, name: "Analyze (" + language + ")", run_attempt, status: "completed", conclusion,
});

test("CodeQL accepts both languages and retained success across a partial rerun", () => {
  assert.equal(evaluateCodeQLJobs([job("actions"), job("javascript-typescript")], 1).passed, true);
  const result = evaluateCodeQLJobs([
    job("actions"), job("javascript-typescript", 1, "failure"), job("javascript-typescript", 2),
  ], 2);
  assert.equal(result.passed, true);
  assert.deepEqual(result.languages.map((language) => language.latest_attempt), [1, 2]);
});

for (const state of ["failure", "cancelled", "skipped", "timed_out", null, "in_progress"]) {
  test("CodeQL historical success cannot hide latest " + state, () => {
    const latest = job("javascript-typescript", 2, state);
    if (state === "in_progress") latest.status = "in_progress";
    const result = evaluateCodeQLJobs([job("actions"), job("javascript-typescript"), latest], 2);
    assert.equal(result.passed, false);
    assert.equal(result.languages[1].latest_attempt, 2);
  });
}

test("CodeQL rejects missing, duplicate, malformed, and future-only executions", () => {
  for (const jobs of [
    [job("actions")],
    [job("actions"), job("javascript-typescript"), job("javascript-typescript", 1, "success", 99)],
    [job("actions"), { ...job("javascript-typescript"), run_attempt: undefined }],
    [job("actions"), job("javascript-typescript", 2)],
  ]) assert.equal(evaluateCodeQLJobs(jobs, 1).passed, false);
  assert.throws(() => evaluateCodeQLJobs([], 0), /invalid_run_attempt/);
});

test("real aggregate failure logs identify the latest failed language and corrective action", async () => {
  const input = fixture({ jobs: [
    job("actions"), job("javascript-typescript"), job("javascript-typescript", 2, "failure", 52),
  ], env: { GITHUB_RUN_ATTEMPT: "2" } });
  await assert.rejects(requireCodeQL(input), /CodeQL aggregate failed/);
  assert.equal(input.records.length, 1);
  const evidence = input.records[0];
  assert.equal(evidence.event, "validation.failed");
  assert.equal(evidence.level, "ERROR");
  assert.equal(evidence.passed, false);
  assert.equal(evidence.source_sha, sourceSha);
  assert.equal(evidence.run_id, "90");
  assert.equal(evidence.run_attempt, "2");
  assert.equal(evidence.workflow_sha, input.env.GITHUB_WORKFLOW_SHA);
  assert.equal(evidence.languages[1].language, "javascript-typescript");
  assert.deepEqual(evidence.languages[1].executions, [
    { job_id: 52, run_attempt: 2, status: "completed", conclusion: "failure" },
  ]);
  assert.match(evidence.corrective_action, /latest language job/);
});

test("the aggregate transport path succeeds only with complete language evidence", async () => {
  const input = fixture({ jobs: [job("actions"), job("javascript-typescript")] });
  assert.equal((await requireCodeQL(input)).passed, true);
  assert.equal(input.records[0].event, "validation.complete");
});

test("aggregate API failures retain safe cause and request identity without credentials or raw errors", async () => {
  const input = fixture();
  input.github.paginate = async () => {
    throw Object.assign(new Error("Authorization: Bearer credential-sentinel; raw private body"), {
      status: 403, response: { headers: { "x-github-request-id": "ABCD:1234" } },
      cause: { code: "ECONNRESET" },
    });
  };
  await assert.rejects(requireCodeQL(input), /CodeQL aggregate failed/);
  const evidence = input.records[0];
  assert.equal(evidence.event, "validation.failed");
  assert.equal(evidence.http_status, 403);
  assert.equal(evidence.request_id, "ABCD:1234");
  assert.equal(evidence.cause_code, "ECONNRESET");
  assert.doesNotMatch(input.output, /credential-sentinel|Authorization|private body/);
});

test("normal logger output is bounded and explicitly marks omitted characters", async () => {
  const input = fixture({
    jobs: [job("actions"), job("javascript-typescript")],
    env: { SOURCE_SHA: "x".repeat(600) },
  });
  await requireCodeQL(input);
  assert.equal(input.records[0].truncated, true);
  assert.match(input.records[0].source_sha, /\[truncated 88 characters\]/);
  assert.ok(input.output.length < 2048);
});

test("PR base edits subscribe both validation workflows to main without admitting other bases", async () => {
  for (const file of ["ci.yml", "codeql.yml"]) {
    const workflow = await readFile(new URL("../.github/workflows/" + file, import.meta.url), "utf8");
    const subscription = workflow.match(/^  pull_request:\n((?:    .+\n)+)/m)?.[1];
    assert.ok(subscription, file + " must declare its PR event");
    const list = (key) => subscription.match(new RegExp(key + ": \\[([^\\]]+)\\]"))[1]
      .split(",").map((value) => value.trim());
    const admits = (base, action) => list("branches").includes(base) && list("types").includes(action);
    for (const action of ["opened", "synchronize", "reopened", "ready_for_review", "edited"]) {
      assert.equal(admits("main", action), true, file + " must validate " + action + " on main");
    }
    assert.equal(admits("release", "edited"), false, file + " must keep its main boundary");
    assert.equal(admits("main", "closed"), false, file + " must not start work for closing a PR");
  }
});
