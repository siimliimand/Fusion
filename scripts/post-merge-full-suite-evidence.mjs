#!/usr/bin/env node

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expectedPipelineInvocations } from "../packages/engine/src/__tests__/pipeline-smoke/_pipeline-scenario-manifest.mjs";

export const REQUIRED_SHARD_ARTIFACTS = [
  "test-timings-shard-1",
  "test-timings-shard-2",
  "test-timings-shard-3",
  "test-timings-shard-4",
];

class EvidenceValidationError extends Error {
  constructor(reasons) {
    super(`Post-merge Full Suite evidence is incomplete: ${reasons.map((reason) => reason.code).join(", ")}`);
    this.name = "EvidenceValidationError";
    this.reasons = reasons;
  }
}

async function jsonFiles(root) {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      const child = path.join(root, entry.name);
      if (entry.isDirectory()) files.push(...await jsonFiles(child));
      else if (entry.isFile() && entry.name.endsWith(".json")) files.push(child);
    }
    return files;
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

function invalid(reason, code, producer, detail) {
  reason.push({ code, producer, ...(detail === undefined ? {} : { detail }) });
}

function expectedPipelineKeys() {
  return expectedPipelineInvocations()
    .map(({ id, workflowId, variant }) => `${id}\u0000${workflowId}\u0000${variant ?? ""}`)
    .sort();
}

function runIdentity(env) {
  return {
    repository: env.GITHUB_REPOSITORY,
    runId: env.GITHUB_RUN_ID,
    sha: env.GITHUB_SHA,
    url: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
  };
}

function producerConclusions(env) {
  return {
    testShards: { conclusion: env.TEST_SHARDS_RESULT, nonBlocking: true },
    pipelineSmoke: { conclusion: env.PIPELINE_SMOKE_RESULT, nonBlocking: true },
  };
}

// FNXC:PostMergeFullSuiteEvidence 2026-12-08-06:44 (KB-042): the jobs-payload GET is a single
// bounded request with a short timeout so a stalled API can never delay the evidence gate job.
// The timeout is implemented with AbortController + a manually cleared timer (not
// AbortSignal.timeout) because the scripts eslint globals declare AbortController but not
// AbortSignal, and clearing the timer in `finally` leaves no dangling handle when the fetch
// settles early.
const JOBS_FETCH_TIMEOUT_MS = 10_000;

function jobsRequestUrl(env) {
  const apiBase = typeof env.GITHUB_API_URL === "string" && env.GITHUB_API_URL.length > 0 ? env.GITHUB_API_URL : "https://api.github.com";
  return `${apiBase}/repos/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/jobs?filter=latest`;
}

/*
FNXC:PostMergeFullSuiteEvidence 2026-12-08-06:44 (KB-042):
Strictly shape-validate the run's jobs payload and normalize it into manifest entries: per job
name, id, html_url, conclusion, and — only for jobs whose conclusion is not "success" — the
names and conclusions of that job's non-success steps. All jobs are kept (not only red ones) so
the manifest attributes every lane, including all-green runs. Any single malformed entry rejects
the whole payload (the caller then records jobs.included=false); it never invents data.
*/
function parseJobsPayload(payload) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.jobs)) return null;
  const jobs = [];
  for (const job of payload.jobs) {
    if (!job || typeof job !== "object") return null;
    if (typeof job.name !== "string" || !Number.isInteger(job.id) || typeof job.html_url !== "string") return null;
    if (job.conclusion !== null && typeof job.conclusion !== "string") return null;
    const steps = [];
    if (job.steps !== undefined) {
      if (!Array.isArray(job.steps)) return null;
      for (const step of job.steps) {
        if (!step || typeof step !== "object" || typeof step.name !== "string") return null;
        if (step.conclusion !== null && typeof step.conclusion !== "string") return null;
        if (step.conclusion !== "success") steps.push({ name: step.name, conclusion: step.conclusion ?? null });
      }
    }
    jobs.push({
      name: job.name,
      id: job.id,
      html_url: job.html_url,
      conclusion: job.conclusion,
      ...(job.conclusion !== "success" ? { steps } : {}),
    });
  }
  return jobs;
}

/*
FNXC:PostMergeFullSuiteEvidence 2026-12-08-06:44 (KB-042):
The fail-soft contract is load-bearing. Any jobs-identity failure — no token (local runs), missing
run identity, network error, timeout, HTTP error, rate limit, or malformed payload — records
`jobs: { included: false, reason: "<fixed code>" }` and MUST NOT add failureReasons, change the
exit code, or change qualification. Reason codes are fixed strings; `detail` (only on fetch-error
and http-error) carries the error NAME or HTTP status, never error prose, so nothing secret or
unbounded enters the retained manifest. The token exists only in this request's Authorization
header; it is never written to the manifest, the summary, or any log line. The workflow's
least-privilege `permissions: actions: read, contents: read` already authorizes this endpoint and
is not broadened. `filter=latest` matches the latest-attempt convention the disposition records
already use. `fetchFn` is injectable (options.fetch) so local acceptance needs no network or token.
*/
async function collectJobsIdentity(env, fetchFn) {
  if (typeof env.GITHUB_TOKEN !== "string" || env.GITHUB_TOKEN.length === 0) {
    return { included: false, reason: "token-unavailable" };
  }
  if (typeof env.GITHUB_REPOSITORY !== "string" || env.GITHUB_REPOSITORY.length === 0 || typeof env.GITHUB_RUN_ID !== "string" || env.GITHUB_RUN_ID.length === 0) {
    return { included: false, reason: "run-identity-unavailable" };
  }
  let response;
  const abortController = new AbortController();
  const fetchTimeoutTimer = setTimeout(() => abortController.abort(), JOBS_FETCH_TIMEOUT_MS);
  try {
    response = await fetchFn(jobsRequestUrl(env), {
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "post-merge-full-suite-evidence",
      },
      signal: abortController.signal,
    });
  } catch (error) {
    return { included: false, reason: "fetch-error", detail: error?.name ?? "unknown" };
  } finally {
    clearTimeout(fetchTimeoutTimer);
  }
  if (!response?.ok) {
    return { included: false, reason: "http-error", detail: `HTTP ${response?.status ?? "unknown"}` };
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    return { included: false, reason: "payload-shape" };
  }
  const jobs = parseJobsPayload(payload);
  if (!jobs) return { included: false, reason: "payload-shape" };
  return { included: true, jobs };
}

/*
FNXC:PostMergeFullSuiteEvidence 2026-12-08-06:44 (KB-042):
Human-readable step-summary rendering (appended to $GITHUB_STEP_SUMMARY in CI; nothing is written
locally). It carries run identity, producer lane outcomes, the per-job conclusions table with red
jobs and their non-success steps, per-shard failing test names, the Pipeline smoke outcome, and a
pointer to the retained `post-merge-full-suite-evidence` artifact. The incomplete fail-closed path
renders the same summary plus its machine-readable failure reasons, so a reached-but-invalid
collector still publishes a readable diagnostic. Only already-normalized manifest data is
rendered — the jobs token can never appear in these bytes.
*/
function renderEvidenceSummary(evidence) {
  const lines = [];
  lines.push("## Post-merge Full Suite evidence");
  lines.push("");
  lines.push(`Run: ${evidence.run.repository ?? "unknown repository"}#${evidence.run.runId ?? "unknown-run"} @ \`${evidence.run.sha ?? "unknown-sha"}\``);
  if (evidence.run.url) lines.push(`Run URL: ${evidence.run.url}`);
  if (evidence.status === "incomplete") {
    lines.push("");
    lines.push("**Status: incomplete.** Qualification refused; the machine-readable failure reasons are listed below and the full diagnostic manifest is retained.");
  }
  lines.push("");
  lines.push("| Lane | Conclusion |");
  lines.push("| --- | --- |");
  lines.push(`| Test shards (4-way matrix) | ${evidence.producers?.testShards?.conclusion ?? "unknown"} |`);
  lines.push(`| Pipeline smoke | ${evidence.producers?.pipelineSmoke?.conclusion ?? "unknown"} |`);
  lines.push("");

  if (evidence.jobs?.included === true) {
    lines.push("### Jobs");
    lines.push("");
    lines.push("| Job | Conclusion |");
    lines.push("| --- | --- |");
    for (const job of evidence.jobs.jobs) {
      lines.push(`| [${job.name}](${job.html_url}) | ${job.conclusion ?? "unknown"} |`);
    }
    lines.push("");
    const redJobs = evidence.jobs.jobs.filter((job) => job.conclusion !== "success");
    if (redJobs.length > 0) {
      lines.push("**Failing jobs and their non-success steps:**");
      lines.push("");
      for (const job of redJobs) {
        lines.push(`- \`${job.name}\` — ${job.conclusion ?? "unknown"}`);
        for (const step of job.steps ?? []) {
          lines.push(`  - \`${step.name}\` — ${step.conclusion ?? "unknown"}`);
        }
      }
    } else {
      lines.push("All jobs concluded success.");
    }
  } else {
    lines.push(`Jobs identity not included: \`${evidence.jobs?.reason ?? "unavailable"}\`.`);
  }
  lines.push("");

  lines.push("### Failing test names");
  lines.push("");
  const failingTests = [];
  for (const shard of evidence.shards ?? []) {
    for (const report of shard.reports ?? []) {
      for (const fullName of report.failedFullNames ?? []) {
        failingTests.push(`- \`${fullName}\` (${shard.artifact} / ${report.path})`);
      }
    }
  }
  if (failingTests.length > 0) lines.push(...failingTests);
  else lines.push("None.");
  lines.push("");

  lines.push("### Pipeline smoke");
  lines.push("");
  if (evidence.pipelineSmoke) {
    lines.push(`${evidence.pipelineSmoke.conclusion ?? "unknown"} — ${evidence.pipelineSmoke.invocationCount} invocation(s), ${evidence.pipelineSmoke.durationMs}ms of the ${evidence.pipelineSmoke.durationBudgetMs}ms budget.`);
  } else {
    lines.push("No valid pipeline smoke report retained.");
  }
  lines.push("");

  if (evidence.status === "incomplete") {
    lines.push("### Collector failure reasons");
    lines.push("");
    for (const reason of evidence.failureReasons ?? []) {
      lines.push(`- \`${reason.code}\` (${reason.producer})`);
    }
    lines.push("");
  }

  lines.push("Retained normalized manifest artifact: `post-merge-full-suite-evidence` (14-day retention) — the full JSON manifest with shard reports, failing test identities, and per-job conclusions.");
  return `${lines.join("\n")}\n`;
}

/**
 * Read downloaded producer artifacts, always write a manifest, then refuse
 * qualification when any source input is absent or invalid. This is the real
 * workflow seam rather than a serializer: it observes the downloaded layout.
 *
 * FNXC:PostMergeFullSuiteEvidence 2026-12-08-06:44 (KB-042): when CI env is present the manifest
 * is additionally enriched with the run's jobs identity (fail-soft; see collectJobsIdentity) and
 * a human-readable summary is appended to $GITHUB_STEP_SUMMARY after the manifest write and
 * before the throw, so the fail-closed incomplete path still publishes a readable diagnostic.
 * Schema versions: complete manifest v2 → v3 and incomplete manifest v3 → v4 (the
 * `status: "incomplete"` discriminator already separates the two shapes); `jobs` is present on
 * both. `fetch` is an injectable adapter mirroring globalThis.fetch for local acceptance.
 *
 * @param {{ evidenceRoot?: string, outputFile?: string, env?: NodeJS.ProcessEnv, expectedKeys?: string[], fetch?: typeof fetch }} [options]
 * @returns {Promise<object>}
 */
export async function collectPostMergeFullSuiteEvidence(options = {}) {
  const evidenceRoot = options.evidenceRoot ?? process.env.POST_MERGE_EVIDENCE_ROOT ?? "post-merge-evidence";
  const outputFile = options.outputFile ?? path.join(evidenceRoot, "manifest.json");
  const env = options.env ?? process.env;
  const fetchFn = typeof options.fetch === "function" ? options.fetch : globalThis.fetch;
  const reasons = [];
  const expectedArtifacts = [];
  const shards = [];

  /*
  FNXC:PostMergeFullSuiteEvidence 2026-12-08-06:44 (KB-042):
  Jobs enrichment runs unconditionally and is strictly fail-soft: it never touches `reasons`, so
  lane qualification, failure reasons, and exit codes are byte-for-byte what they were before it
  existed (regression-tested).
  */
  const jobs = await collectJobsIdentity(env, fetchFn);

  const rootEntries = await readdir(evidenceRoot, { withFileTypes: true }).catch((error) => {
    if (error?.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of rootEntries) {
    if (/^test-timings-shard-\d+\s*\(\d+\)$/.test(entry.name)) {
      invalid(reasons, "duplicate-producer-artifact", entry.name, "duplicate artifact download directory");
    }
  }

  for (const artifact of REQUIRED_SHARD_ARTIFACTS) {
    const artifactRoot = path.join(evidenceRoot, artifact);
    const files = await jsonFiles(artifactRoot);
    const observed = { artifact, presence: files.length > 0 ? "present" : "absent", reportCount: files.length };
    expectedArtifacts.push(observed);
    if (files.length === 0) {
      invalid(reasons, "missing-timing-json", artifact);
      continue;
    }

    const reports = [];
    for (const file of files) {
      let payload;
      try {
        payload = JSON.parse(await readFile(file, "utf8"));
      } catch {
        invalid(reasons, "malformed-timing-json", artifact, path.relative(evidenceRoot, file));
        observed.presence = "invalid";
        continue;
      }
      if (!Array.isArray(payload.testResults)) {
        invalid(reasons, "invalid-timing-payload", artifact, path.relative(evidenceRoot, file));
        observed.presence = "invalid";
        continue;
      }
      const failedFullNames = [];
      let malformedAssertion = false;
      for (const result of payload.testResults) {
        if (!Array.isArray(result?.assertionResults)) {
          malformedAssertion = true;
          break;
        }
        failedFullNames.push(
          ...result.assertionResults
            .filter((assertion) => assertion?.status === "failed" && typeof assertion.fullName === "string")
            .map((assertion) => assertion.fullName),
        );
      }
      if (malformedAssertion) {
        invalid(reasons, "malformed-assertion-result", artifact, path.relative(evidenceRoot, file));
        observed.presence = "invalid";
        continue;
      }
      const diagnostic = payload?.fusionShardDiagnostic;
      if (diagnostic !== undefined && (!diagnostic || typeof diagnostic !== "object" || typeof diagnostic.stage !== "string")) {
        invalid(reasons, "malformed-shard-diagnostic", artifact, path.relative(evidenceRoot, file));
        observed.presence = "invalid";
        continue;
      }
      reports.push({
        path: path.relative(evidenceRoot, file),
        testResultCount: payload.testResults.length,
        failedFullNames: [...new Set(failedFullNames)].sort(),
        ...(diagnostic ? { diagnostic } : {}),
      });
    }
    shards.push({ artifact, reports });
  }

  const expectedKeys = options.expectedKeys ?? expectedPipelineKeys();
  const pipelineRoot = path.join(evidenceRoot, "pipeline-smoke-report");
  const pipelineFiles = await jsonFiles(pipelineRoot);
  let normalizedPipelineSmoke;
  if (pipelineFiles.length !== 1) {
    invalid(reasons, "pipeline-report-count", "pipeline-smoke-report", String(pipelineFiles.length));
  } else {
    try {
      const pipelineSmoke = JSON.parse(await readFile(pipelineFiles[0], "utf8"));
      const records = pipelineSmoke.records;
      const recordKeys = Array.isArray(records)
        ? records.map((record) => `${record?.scenarioId ?? ""}\u0000${record?.workflowId ?? ""}\u0000${record?.variant ?? ""}`)
        : [];
      const completeCensus = Array.isArray(records)
        && records.length === expectedKeys.length
        && new Set(recordKeys).size === recordKeys.length
        && JSON.stringify([...recordKeys].sort()) === JSON.stringify(expectedKeys)
        && Array.isArray(pipelineSmoke.invocationKeys)
        && JSON.stringify([...pipelineSmoke.invocationKeys].sort()) === JSON.stringify(expectedKeys);
      const valid = env.PIPELINE_SMOKE_RESULT === "success"
        && pipelineSmoke?.passed === true
        && pipelineSmoke.durationBudgetMs === 175000
        && Number.isInteger(pipelineSmoke.durationMs)
        && pipelineSmoke.durationMs >= 0
        && pipelineSmoke.durationMs <= 175000
        && completeCensus
        && !records.some((record) => record?.verdict !== "pass" || record?.expectedTerminal !== record?.observedTerminal || record?.wedge);
      if (!valid) invalid(reasons, "invalid-pipeline-smoke-report", "pipeline-smoke-report");
      else {
        normalizedPipelineSmoke = {
          report: path.relative(evidenceRoot, pipelineFiles[0]),
          conclusion: env.PIPELINE_SMOKE_RESULT,
          durationMs: pipelineSmoke.durationMs,
          durationBudgetMs: pipelineSmoke.durationBudgetMs,
          invocationCount: records.length,
        };
      }
    } catch {
      invalid(reasons, "malformed-pipeline-smoke-json", "pipeline-smoke-report");
    }
  }

  /*
  FNXC:PostMergeFullSuiteEvidence 2026-10-05-13:00:
  A reached collector must retain an absence record after a producer is cancelled or malformed,
  but that record is diagnostic only. Qualification still requires all four genuine timing
  artifacts and a valid Pipeline smoke report, so this boundary never manufactures approval.
  */
  const evidence = reasons.length === 0
    ? {
      version: 3,
      run: runIdentity(env),
      producers: producerConclusions(env),
      jobs,
      shards,
      pipelineSmoke: normalizedPipelineSmoke,
    }
    : {
      version: 4,
      status: "incomplete",
      run: runIdentity(env),
      producers: producerConclusions(env),
      jobs,
      expectedArtifacts,
      shards,
      ...(normalizedPipelineSmoke ? { pipelineSmoke: normalizedPipelineSmoke } : {}),
      failureReasons: reasons,
      qualification: { eligible: false },
    };

  await mkdir(path.dirname(outputFile), { recursive: true });
  await writeFile(outputFile, `${JSON.stringify(evidence, null, 2)}\n`);
  const summaryPath = env.GITHUB_STEP_SUMMARY;
  if (typeof summaryPath === "string" && summaryPath.length > 0) {
    /*
    FNXC:PostMergeFullSuiteEvidence 2026-12-08-06:44 (KB-042):
    The summary is presentation, not evidence: a summary-write failure (unwritable path, disk
    error) is swallowed so it can never alter the collector's outcome or exit code. Written after
    the manifest and before the throw so the incomplete path still renders its diagnostic.
    */
    await writeFile(summaryPath, renderEvidenceSummary(evidence), { flag: "a" }).catch(() => {});
  }
  if (reasons.length > 0) throw new EvidenceValidationError(reasons);
  return evidence;
}

async function main() {
  try {
    const evidence = await collectPostMergeFullSuiteEvidence();
    console.log(`Retained ${evidence.shards.length} shard artifacts and ${evidence.pipelineSmoke.invocationCount} Pipeline smoke records; test-shards=${process.env.TEST_SHARDS_RESULT}, pipeline-smoke=${process.env.PIPELINE_SMOKE_RESULT}; jobs=${evidence.jobs?.included === true ? "included" : `not-included (${evidence.jobs?.reason ?? "unavailable"})`}.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
