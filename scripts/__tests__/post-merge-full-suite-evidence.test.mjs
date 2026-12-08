import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { collectPostMergeFullSuiteEvidence, REQUIRED_SHARD_ARTIFACTS } from "../post-merge-full-suite-evidence.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function createEvidenceRoot() {
  return mkdtempSync(path.join(tmpdir(), "post-merge-evidence-"));
}

function writeJson(file, payload) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(payload)}\n`);
}

function validTimingPayload() {
  return { testResults: [{ assertionResults: [{ status: "passed", fullName: "a passing test" }] }] };
}

function validPipelinePayload() {
  return {
    passed: true,
    durationMs: 12,
    durationBudgetMs: 175000,
    records: [{ scenarioId: "scenario", workflowId: "workflow", variant: "", verdict: "pass", expectedTerminal: "done", observedTerminal: "done", wedge: false }],
    invocationKeys: ["scenario\u0000workflow\u0000"],
  };
}

function writeValidPipeline(root) {
  writeJson(path.join(root, "pipeline-smoke-report", "report.json"), validPipelinePayload());
}

function collectorEnv() {
  return {
    GITHUB_REPOSITORY: "Runfusion/Fusion",
    GITHUB_RUN_ID: "future-run",
    GITHUB_SHA: "future-sha",
    GITHUB_SERVER_URL: "https://github.com",
    TEST_SHARDS_RESULT: "cancelled",
    PIPELINE_SMOKE_RESULT: "success",
  };
}

// KB-042: CI-shaped env — a workflow token plus (optionally) a step-summary path.
function ciEnv(extra = {}) {
  return { ...collectorEnv(), GITHUB_TOKEN: "kb042-jobs-token", ...extra };
}

/*
KB-042: synthetic `GET .../actions/runs/{run_id}/jobs?filter=latest` payload covering the
surface-enumeration data states: all-green jobs, a red shard job (success + skipped + failure
steps), and a timed-out job (cancelled step). Step entries carry extra API fields (`number`) to
prove the collector normalizes to name+conclusion only.
*/
function jobsApiPayload() {
  return {
    total_count: 4,
    jobs: [
      {
        name: "Test shard 1/4",
        id: 101,
        html_url: "https://github.com/Runfusion/Fusion/actions/runs/future-run/job/101",
        conclusion: "success",
        steps: [
          { name: "Checkout", conclusion: "success", number: 1 },
          { name: "Test (deterministic shard)", conclusion: "success", number: 5 },
        ],
      },
      {
        name: "Test shard 2/4",
        id: 102,
        html_url: "https://github.com/Runfusion/Fusion/actions/runs/future-run/job/102",
        conclusion: "failure",
        steps: [
          { name: "Checkout", conclusion: "success", number: 1 },
          { name: "Seed artifact hash-cache on cache hit", conclusion: "skipped", number: 4 },
          { name: "Test (deterministic shard)", conclusion: "failure", number: 5 },
        ],
      },
      {
        name: "Test shard 3/4",
        id: 103,
        html_url: "https://github.com/Runfusion/Fusion/actions/runs/future-run/job/103",
        conclusion: "success",
      },
      {
        name: "Pipeline smoke tier",
        id: 104,
        html_url: "https://github.com/Runfusion/Fusion/actions/runs/future-run/job/104",
        conclusion: "timed_out",
        steps: [{ name: "Run deterministic pipeline smoke", conclusion: "cancelled", number: 4 }],
      },
    ],
  };
}

function stubJobsFetch(payload, calls = []) {
  return async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => payload };
  };
}

// KB-042: the CLI dry run must stay a local no-token run even on hosts where GITHUB_TOKEN or
// GITHUB_STEP_SUMMARY happen to be set, so the child env strips both before spawning.
function localCliEnv(root) {
  const env = { ...process.env, ...collectorEnv(), POST_MERGE_EVIDENCE_ROOT: root };
  delete env.GITHUB_TOKEN;
  delete env.GITHUB_STEP_SUMMARY;
  return env;
}

test("collector CLI retains an incomplete manifest for a cancelled missing shard without inventing timing data", async () => {
  const root = createEvidenceRoot();
  try {
    for (const artifact of REQUIRED_SHARD_ARTIFACTS.slice(1)) {
      writeJson(path.join(root, artifact, "timing.json"), validTimingPayload());
    }
    writeValidPipeline(root);

    const result = spawnSync(process.execPath, ["scripts/post-merge-full-suite-evidence.mjs"], {
      cwd: REPO_ROOT,
      env: localCliEnv(root),
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0);

    const output = path.join(root, "manifest.json");
    await assert.rejects(
      collectPostMergeFullSuiteEvidence({
        evidenceRoot: root,
        outputFile: output,
        env: collectorEnv(),
        expectedKeys: ["scenario\u0000workflow\u0000"],
      }),
      /missing-timing-json/,
    );
    const manifest = JSON.parse(readFileSync(output, "utf8"));
    assert.equal(manifest.version, 4);
    assert.equal(manifest.status, "incomplete");
    assert.equal(manifest.qualification.eligible, false);
    assert.equal(manifest.jobs.included, false);
    assert.equal(manifest.jobs.reason, "token-unavailable");
    assert.deepEqual(manifest.expectedArtifacts.find((artifact) => artifact.artifact === "test-timings-shard-1"), {
      artifact: "test-timings-shard-1",
      presence: "absent",
      reportCount: 0,
    });
    assert.ok(manifest.failureReasons.some((reason) => reason.code === "missing-timing-json" && reason.producer === "test-timings-shard-1"));
    assert.equal(JSON.stringify(manifest).includes("testResults"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("collector fails closed with machine-readable malformed and duplicate producer reasons", async () => {
  const root = createEvidenceRoot();
  try {
    for (const artifact of REQUIRED_SHARD_ARTIFACTS) {
      writeJson(path.join(root, artifact, "timing.json"), validTimingPayload());
    }
    writeFileSync(path.join(root, "test-timings-shard-2", "broken.json"), "not-json\n");
    mkdirSync(path.join(root, "test-timings-shard-3 (1)"));
    writeValidPipeline(root);

    await assert.rejects(
      collectPostMergeFullSuiteEvidence({ evidenceRoot: root, env: collectorEnv(), expectedKeys: ["scenario\u0000workflow\u0000"] }),
      /duplicate-producer-artifact/,
    );
    const manifest = JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8"));
    assert.ok(manifest.failureReasons.some((reason) => reason.code === "malformed-timing-json" && reason.producer === "test-timings-shard-2"));
    assert.ok(manifest.failureReasons.some((reason) => reason.code === "duplicate-producer-artifact" && reason.producer === "test-timings-shard-3 (1)"));
    assert.equal(manifest.qualification.eligible, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("collector retains fail-closed diagnostics for absent or malformed Pipeline smoke evidence", async () => {
  const root = createEvidenceRoot();
  try {
    for (const artifact of REQUIRED_SHARD_ARTIFACTS) {
      writeJson(path.join(root, artifact, "timing.json"), validTimingPayload());
    }

    await assert.rejects(
      collectPostMergeFullSuiteEvidence({ evidenceRoot: root, env: collectorEnv(), expectedKeys: ["scenario\u0000workflow\u0000"] }),
      /pipeline-report-count/,
    );
    let manifest = JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8"));
    assert.equal(manifest.qualification.eligible, false);
    assert.ok(manifest.failureReasons.some((reason) => reason.code === "pipeline-report-count" && reason.producer === "pipeline-smoke-report"));

    mkdirSync(path.join(root, "pipeline-smoke-report"), { recursive: true });
    writeFileSync(path.join(root, "pipeline-smoke-report", "report.json"), "not-json\n");
    await assert.rejects(
      collectPostMergeFullSuiteEvidence({ evidenceRoot: root, env: collectorEnv(), expectedKeys: ["scenario\u0000workflow\u0000"] }),
      /malformed-pipeline-smoke-json/,
    );
    manifest = JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8"));
    assert.equal(manifest.qualification.eligible, false);
    assert.ok(manifest.failureReasons.some((reason) => reason.code === "malformed-pipeline-smoke-json" && reason.producer === "pipeline-smoke-report"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("collector preserves the versioned successful normalized evidence for complete input", async () => {
  const root = createEvidenceRoot();
  try {
    for (const artifact of REQUIRED_SHARD_ARTIFACTS) {
      writeJson(path.join(root, artifact, "timing.json"), validTimingPayload());
    }
    writeValidPipeline(root);
    const evidence = await collectPostMergeFullSuiteEvidence({
      evidenceRoot: root,
      env: { ...collectorEnv(), TEST_SHARDS_RESULT: "success" },
      expectedKeys: ["scenario\u0000workflow\u0000"],
    });
    assert.equal(evidence.version, 3);
    assert.equal(evidence.shards.length, 4);
    assert.equal(evidence.pipelineSmoke.invocationCount, 1);
    assert.equal("failureReasons" in evidence, false);
    assert.equal("expectedArtifacts" in evidence, false);
    // KB-042: the `jobs` key is present on the complete shape even in local (token-less) runs.
    assert.equal(evidence.jobs.included, false);
    assert.equal(evidence.jobs.reason, "token-unavailable");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("collector embeds GitHub jobs identity for every lane and lists non-success steps only for non-success jobs", async () => {
  const root = createEvidenceRoot();
  try {
    for (const artifact of REQUIRED_SHARD_ARTIFACTS) {
      writeJson(path.join(root, artifact, "timing.json"), validTimingPayload());
    }
    writeValidPipeline(root);

    const calls = [];
    const evidence = await collectPostMergeFullSuiteEvidence({
      evidenceRoot: root,
      env: ciEnv(),
      expectedKeys: ["scenario\u0000workflow\u0000"],
      fetch: stubJobsFetch(jobsApiPayload(), calls),
    });

    assert.equal(evidence.version, 3);
    assert.equal("failureReasons" in evidence, false);
    assert.equal(evidence.jobs.included, true);
    assert.equal(evidence.jobs.jobs.length, 4);
    const byName = new Map(evidence.jobs.jobs.map((job) => [job.name, job]));
    // Success jobs carry no steps key — failed-step lists attach only to non-success conclusions.
    assert.deepEqual(byName.get("Test shard 1/4"), {
      name: "Test shard 1/4",
      id: 101,
      html_url: "https://github.com/Runfusion/Fusion/actions/runs/future-run/job/101",
      conclusion: "success",
    });
    assert.equal("steps" in byName.get("Test shard 3/4"), false);
    // Non-success steps only, normalized to name+conclusion (the API's `number` is dropped).
    assert.deepEqual(byName.get("Test shard 2/4").steps, [
      { name: "Seed artifact hash-cache on cache hit", conclusion: "skipped" },
      { name: "Test (deterministic shard)", conclusion: "failure" },
    ]);
    assert.deepEqual(byName.get("Pipeline smoke tier").steps, [
      { name: "Run deterministic pipeline smoke", conclusion: "cancelled" },
    ]);

    // Exactly one bounded GET, latest-attempt filter, token in the Authorization header only.
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.github.com/repos/Runfusion/Fusion/actions/runs/future-run/jobs?filter=latest");
    assert.equal(calls[0].init.headers.Authorization, "Bearer kb042-jobs-token");

    const manifest = JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8"));
    assert.equal(manifest.version, 3);
    assert.equal(manifest.jobs.included, true);
    assert.equal(manifest.jobs.jobs.length, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("collector degrades fail-soft when the jobs fetch fails, times out, or answers HTTP or payload errors", async () => {
  const cases = [
    {
      label: "network error",
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
      reason: "fetch-error",
      detail: "TypeError",
    },
    {
      label: "timeout",
      fetch: async () => {
        const error = new Error("The operation was aborted due to timeout");
        error.name = "AbortError";
        throw error;
      },
      reason: "fetch-error",
      detail: "AbortError",
    },
    {
      label: "HTTP 403",
      fetch: async () => ({ ok: false, status: 403, json: async () => ({}) }),
      reason: "http-error",
      detail: "HTTP 403",
    },
    {
      label: "HTTP 500",
      fetch: async () => ({ ok: false, status: 500, json: async () => ({}) }),
      reason: "http-error",
      detail: "HTTP 500",
    },
    {
      label: "payload without a jobs array",
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ total_count: 1 }) }),
      reason: "payload-shape",
    },
    {
      label: "payload with a malformed job entry",
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ jobs: [{ name: 42, id: 1, html_url: "https://example/job/1", conclusion: "success" }] }),
      }),
      reason: "payload-shape",
    },
  ];
  for (const { label, fetch: fetchStub, reason, detail } of cases) {
    const root = createEvidenceRoot();
    try {
      for (const artifact of REQUIRED_SHARD_ARTIFACTS) {
        writeJson(path.join(root, artifact, "timing.json"), validTimingPayload());
      }
      writeValidPipeline(root);

      const evidence = await collectPostMergeFullSuiteEvidence({
        evidenceRoot: root,
        env: ciEnv(),
        expectedKeys: ["scenario\u0000workflow\u0000"],
        fetch: fetchStub,
      });

      // Complete input still resolves: no failureReasons, unchanged qualification, exit code 0.
      assert.equal(evidence.version, 3, label);
      assert.equal("failureReasons" in evidence, false, label);
      assert.equal("expectedArtifacts" in evidence, false, label);
      assert.equal(evidence.jobs.included, false, label);
      assert.equal(evidence.jobs.reason, reason, label);
      if (detail !== undefined) assert.equal(evidence.jobs.detail, detail, label);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("collector keeps incomplete fail-closed reasons byte-identical when the jobs fetch path fails", async () => {
  const root = createEvidenceRoot();
  try {
    for (const artifact of REQUIRED_SHARD_ARTIFACTS.slice(1)) {
      writeJson(path.join(root, artifact, "timing.json"), validTimingPayload());
    }
    writeValidPipeline(root);

    await assert.rejects(
      collectPostMergeFullSuiteEvidence({ evidenceRoot: root, env: collectorEnv(), expectedKeys: ["scenario\u0000workflow\u0000"] }),
      /missing-timing-json/,
    );
    const localManifest = JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8"));
    assert.equal(localManifest.version, 4);
    assert.equal(localManifest.jobs.included, false);
    assert.equal(localManifest.jobs.reason, "token-unavailable");

    await assert.rejects(
      collectPostMergeFullSuiteEvidence({
        evidenceRoot: root,
        env: ciEnv(),
        expectedKeys: ["scenario\u0000workflow\u0000"],
        fetch: async () => {
          throw new TypeError("fetch failed");
        },
      }),
      /missing-timing-json/,
    );
    const failedFetchManifest = JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8"));
    assert.equal(failedFetchManifest.version, 4);
    assert.equal(failedFetchManifest.jobs.included, false);
    assert.equal(failedFetchManifest.jobs.reason, "fetch-error");
    // The fetch path adds no failure reasons: byte-identical to the local token-less run.
    assert.equal(JSON.stringify(failedFetchManifest.failureReasons), JSON.stringify(localManifest.failureReasons));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("collector renders the step summary with run identity, red jobs, failed steps, and failing test names", async () => {
  const root = createEvidenceRoot();
  const summaryDir = createEvidenceRoot();
  const summaryFile = path.join(summaryDir, "step-summary.md");
  try {
    for (const artifact of REQUIRED_SHARD_ARTIFACTS) {
      writeJson(path.join(root, artifact, "timing.json"), artifact === "test-timings-shard-2"
        ? {
          testResults: [{
            assertionResults: [
              { status: "failed", fullName: "engine suite > writes one durable inventory row" },
              { status: "passed", fullName: "engine suite > a passing test" },
            ],
          }],
        }
        : validTimingPayload());
    }
    writeValidPipeline(root);

    const evidence = await collectPostMergeFullSuiteEvidence({
      evidenceRoot: root,
      env: ciEnv({ GITHUB_STEP_SUMMARY: summaryFile }),
      expectedKeys: ["scenario\u0000workflow\u0000"],
      fetch: stubJobsFetch(jobsApiPayload()),
    });
    assert.equal(evidence.version, 3);

    const summary = readFileSync(summaryFile, "utf8");
    assert.ok(summary.includes("## Post-merge Full Suite evidence"));
    assert.ok(summary.includes("Runfusion/Fusion#future-run"));
    assert.ok(summary.includes("future-sha"));
    assert.ok(summary.includes("https://github.com/Runfusion/Fusion/actions/runs/future-run"));
    assert.ok(summary.includes("Test shard 2/4"));
    assert.ok(summary.includes("Test (deterministic shard)"));
    assert.ok(summary.includes("timed_out"));
    assert.ok(summary.includes("engine suite > writes one durable inventory row"));
    assert.ok(summary.includes("post-merge-full-suite-evidence"));
    assert.equal(summary.includes("a passing test"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(summaryDir, { recursive: true, force: true });
  }
});

test("collector renders the step summary on the fail-closed incomplete path before exiting nonzero", async () => {
  const root = createEvidenceRoot();
  const summaryDir = createEvidenceRoot();
  const summaryFile = path.join(summaryDir, "step-summary.md");
  try {
    for (const artifact of REQUIRED_SHARD_ARTIFACTS.slice(1)) {
      writeJson(path.join(root, artifact, "timing.json"), validTimingPayload());
    }
    writeValidPipeline(root);

    await assert.rejects(
      collectPostMergeFullSuiteEvidence({
        evidenceRoot: root,
        env: ciEnv({ GITHUB_STEP_SUMMARY: summaryFile }),
        expectedKeys: ["scenario\u0000workflow\u0000"],
      }),
      /missing-timing-json/,
    );

    const summary = readFileSync(summaryFile, "utf8");
    assert.ok(summary.includes("Status: incomplete"));
    assert.ok(summary.includes("missing-timing-json"));
    assert.ok(summary.includes("post-merge-full-suite-evidence"));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(summaryDir, { recursive: true, force: true });
  }
});

test("collector writes no summary file and skips the jobs fetch when running locally without CI env", async () => {
  const root = createEvidenceRoot();
  const summaryDir = createEvidenceRoot();
  const summaryFile = path.join(summaryDir, "step-summary.md");
  try {
    for (const artifact of REQUIRED_SHARD_ARTIFACTS) {
      writeJson(path.join(root, artifact, "timing.json"), validTimingPayload());
    }
    writeValidPipeline(root);

    const calls = [];
    const evidence = await collectPostMergeFullSuiteEvidence({
      evidenceRoot: root,
      env: collectorEnv(),
      expectedKeys: ["scenario\u0000workflow\u0000"],
      fetch: async (...args) => {
        calls.push(args);
        return { ok: true, status: 200, json: async () => ({}) };
      },
    });

    assert.equal(evidence.version, 3);
    assert.equal(evidence.jobs.included, false);
    assert.equal(evidence.jobs.reason, "token-unavailable");
    assert.equal(calls.length, 0);
    assert.equal(existsSync(summaryFile), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(summaryDir, { recursive: true, force: true });
  }
});

test("collector summary states all-green lanes without inventing failing-test content", async () => {
  const root = createEvidenceRoot();
  const summaryDir = createEvidenceRoot();
  const summaryFile = path.join(summaryDir, "step-summary.md");
  try {
    for (const artifact of REQUIRED_SHARD_ARTIFACTS) {
      writeJson(path.join(root, artifact, "timing.json"), validTimingPayload());
    }
    writeValidPipeline(root);

    const allGreenJobs = {
      total_count: 2,
      jobs: [
        { name: "Test shard 1/4", id: 201, html_url: "https://example/job/201", conclusion: "success" },
        { name: "Pipeline smoke tier", id: 202, html_url: "https://example/job/202", conclusion: "success" },
      ],
    };
    const evidence = await collectPostMergeFullSuiteEvidence({
      evidenceRoot: root,
      env: { ...ciEnv(), TEST_SHARDS_RESULT: "success", GITHUB_STEP_SUMMARY: summaryFile },
      expectedKeys: ["scenario\u0000workflow\u0000"],
      fetch: stubJobsFetch(allGreenJobs),
    });
    assert.equal(evidence.version, 3);

    const summary = readFileSync(summaryFile, "utf8");
    assert.ok(summary.includes("All jobs concluded success."));
    assert.ok(summary.includes("None."));
    assert.ok(summary.includes("success — 1 invocation(s), 12ms of the 175000ms budget"));
    assert.equal(summary.includes("Failing jobs"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(summaryDir, { recursive: true, force: true });
  }
});

test("the jobs token never appears in the manifest or summary bytes", async () => {
  const token = "kb042-super-secret-token-value-000111";
  const root = createEvidenceRoot();
  const summaryDir = createEvidenceRoot();
  const summaryFile = path.join(summaryDir, "step-summary.md");
  try {
    for (const artifact of REQUIRED_SHARD_ARTIFACTS) {
      writeJson(path.join(root, artifact, "timing.json"), validTimingPayload());
    }
    writeValidPipeline(root);

    await collectPostMergeFullSuiteEvidence({
      evidenceRoot: root,
      env: ciEnv({ GITHUB_TOKEN: token, GITHUB_STEP_SUMMARY: summaryFile }),
      expectedKeys: ["scenario\u0000workflow\u0000"],
      fetch: stubJobsFetch(jobsApiPayload()),
    });

    const manifestBytes = readFileSync(path.join(root, "manifest.json"), "utf8");
    const summaryBytes = readFileSync(summaryFile, "utf8");
    assert.equal(manifestBytes.includes(token), false);
    assert.equal(summaryBytes.includes(token), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(summaryDir, { recursive: true, force: true });
  }
});
