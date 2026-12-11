"use strict";
import * as core from "@actions/core";
import { Octokit } from "@octokit/rest";
import { throttling } from "@octokit/plugin-throttling";
import { retry } from "@octokit/plugin-retry";
/**
 * Convert input string to boolean.
 * - Treats empty / undefined input as false.
 * - Returns true for values not in the falsyValues list.
 * @param {string|undefined} input
 * @param {string[]} falsyValues
 * @returns {boolean}
 */
const parseBoolean = (input, falsyValues = ["", "0", "no", "n", "false"]) => {
  /* prettier-ignore */
  const normalized = String(input ?? "false").trim().toLowerCase();
  return !falsyValues.includes(normalized);
};
/**
 * Split a comma- or pipe-separated pattern into trimmed items.
 * If pattern is empty/undefined returns an empty array.
 * @param {string|undefined} pattern
 * @returns {string[]}
 */
/* prettier-ignore */
const splitPattern = pattern => (pattern ?? "").split(/[,|]/).map(s => s.trim()).filter(Boolean);
/**
 * Parse a non-negative integer input, falling back when empty.
 * Throws on non-numeric, fractional, or negative values.
 */
const parseNonNegativeInt = (raw, fallback, name) => {
  const text = String(raw ?? "").trim();
  const value = Number(text === "" ? fallback : text);
  if (!Number.isInteger(value) || value < 0)
    throw new Error(`Invalid ${name}: "${raw}", expected a non-negative integer`);
  return value;
};
const DELETE_CONCURRENCY = 8;
/**
 * Run fn over items with at most `limit` concurrent executions.
 * Returns Promise.allSettled-style results in input order.
 */
async function withConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = { status: "fulfilled", value: await fn(items[i], i) };
      } catch (reason) {
        results[i] = { status: "rejected", reason };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, () => worker()));
  return results;
}
/**
 * Bulk-delete runs using Octokit. Uses Promise.allSettled so failures don't abort the whole batch.
 * @param {Array} runs
 * @param {string} context
 * @param {boolean} dryRun
 * @param {Octokit} octokit
 * @param {string} owner
 * @param {string} repo
 */
async function deleteRuns(runs, context, dryRun, octokit, owner, repo) {
  const summary = { deleted: 0, skipped: 0, failed: 0 };
  if (!runs?.length) {
    core.debug(`[${context}] No runs to delete.`);
    return summary;
  }
  const results = await withConcurrency(runs, DELETE_CONCURRENCY, async run => {
    if (dryRun) {
      core.info(`[dry-run] 🚀 Simulate deletion: Run ${run.id} (${context})`);
      return { status: "skipped", runId: run.id };
    }
    try {
      await octokit.rest.actions.deleteWorkflowRun({ owner, repo, run_id: run.id });
      core.info(`✅ Successfully deleted: Run ${run.id} (${context})`);
      return { status: "deleted", runId: run.id };
    } catch (err) {
      // A run deleted between listing and deletion returns 404; that is idempotent success.
      if (err?.status === 404) {
        core.info(`ℹ️ Already gone (404): Run ${run.id} (${context})`);
        return { status: "deleted", runId: run.id };
      }
      core.error(`❌ Failed to delete: Run ${run.id} (${context}) - ${err?.message ?? String(err)}`);
      return { status: "failed", runId: run.id, error: err };
    }
  });
  for (const res of results) {
    const status = res.status === "fulfilled" ? res.value?.status : null;
    if (status === "deleted") summary.deleted++;
    else if (status === "skipped") summary.skipped++;
    else summary.failed++;
  }
  core.info(`🗑️ Deletion summary for ${context}: deleted=${summary.deleted}, skipped=${summary.skipped}, failed=${summary.failed}`);
  return summary;
}
/**
 * Decide whether a run should be deleted according to the given options.
 * Logs a reason for skipping.
 * @param {Object} run
 * @param {Object} options
 * @returns {boolean}
 */
function shouldDeleteRun(run, options) {
  const { checkPullRequestExist, openPullRequestNumbers, checkBranchExistence, branchNames, allowedConclusions, retainDays = 0, skipAgeCheck = false } = options;
  if (run.status !== "completed") {
    core.debug(`💬 Skip: Run ${run.id} status=${run.status}`);
    return false;
  }
  // Skip runs attached to open pull requests (if requested).
  if (checkPullRequestExist && Array.isArray(run.pull_requests) && run.pull_requests.length > 0) {
    // When open PR numbers are not resolved, fall back to protecting any linked PR.
    const hasOpenPr = openPullRequestNumbers ? run.pull_requests.some(pr => openPullRequestNumbers.has(pr?.number)) : true;
    if (hasOpenPr) {
      core.debug(`💬 Skip: Run ${run.id} linked to open PR(s)`);
      return false;
    }
  }
  // Skip if branch still exists
  const headBranch = run.head_branch ?? "";
  const branchExists = branchNames instanceof Set ? branchNames.has(headBranch) : branchNames?.includes?.(headBranch);
  if (checkBranchExistence && headBranch && branchExists) {
    core.debug(`💬 Skip: Run ${run.id} branch ${headBranch} still exists`);
    return false;
  }
  // Conclusion filter (if provided). If allowedConclusions is empty, that means "ALL".
  if (allowedConclusions.length > 0) {
    const runConclusion = String(run.conclusion ?? "").toLowerCase();
    if (!allowedConclusions.includes(runConclusion)) {
      core.debug(`💬 Skip: Run ${run.id} conclusion="${run.conclusion}" not allowed`);
      return false;
    }
  }
  // Age filter only when requested
  if (!skipAgeCheck && retainDays > 0) {
    if (!run.created_at) {
      core.debug(`💬 Skip age check: Run ${run.id} has no created_at`);
      return false;
    }
    const createdTime = new Date(run.created_at).getTime();
    if (Number.isNaN(createdTime)) {
      core.debug(`💬 Skip: Run ${run.id} has invalid created_at`);
      return false;
    }
    const ageDays = (Date.now() - createdTime) / 86400000;
    if (ageDays < retainDays) {
      core.debug(`💬 Skip: Run ${run.id} is ${ageDays.toFixed(1)} days old (< ${retainDays} days)`);
      return false;
    }
  }
  return true;
}
/**
 * Group runs by date and filter runs to retain per day
 * @param {Array} runs
 * @param {number} keepMinimumRuns
 * @param {number} retainDays
 * @returns {Object} { runsToDelete: Array, runsToRetain: Array }
 */
function filterRunsByDailyRetention(runs, keepMinimumRuns, retainDays) {
  if (keepMinimumRuns <= 0 || retainDays <= 0) {
    return {
      runsToDelete: runs,
      runsToRetain: []
    };
  }
  const cutoffTime = Date.now() - retainDays * 86400000;
  const runsByDate = {};
  const expiredRuns = []; // older than retainDays → delete
  const runsToRetain = []; // unknown-age runs are retained, never deleted on a guess
  runs.forEach(run => {
    const runTime = run?.created_at ? new Date(run.created_at).getTime() : NaN;
    if (Number.isNaN(runTime)) {
      runsToRetain.push(run);
      return;
    }
    if (runTime < cutoffTime) {
      expiredRuns.push(run);
      return;
    }
    // Normalize date key via ISO to avoid locale variations; reuse runTime instead of reparsing
    const dateKey = new Date(runTime).toISOString().split("T")[0]; // YYYY-MM-DD
    if (!runsByDate[dateKey])
      runsByDate[dateKey] = [];
    runsByDate[dateKey].push({ run, runTime });
  });
  const runsToDelete = [...expiredRuns];
  Object.values(runsByDate).forEach(dateRuns => {
    dateRuns.sort((a, b) => b.runTime - a.runTime); // newest first
    runsToRetain.push(...dateRuns.slice(0, keepMinimumRuns).map(entry => entry.run));
    runsToDelete.push(...dateRuns.slice(keepMinimumRuns).map(entry => entry.run));
  });
  return { runsToDelete, runsToRetain };
}
async function run() {
  try {
    // ---------------------- 1. Parse Input Parameters ----------------------
    const token = core.getInput("token");
    if (!token)
      throw new Error("Missing required input: token");
    const baseUrl = core.getInput("baseUrl");
    const repositoryInput = core.getInput("repository");
    if (!repositoryInput)
      throw new Error('Missing required input: repository (expected "owner/repo")');
    const [repoOwner, repoName] = repositoryInput.split("/");
    if (!repoOwner || !repoName)
      throw new Error(`Invalid repository: "${repositoryInput}". Use "owner/repo".`);
    const retainDays = parseNonNegativeInt(core.getInput("retain_days"), 30, "retain_days");
    const keepMinimumRuns = parseNonNegativeInt(core.getInput("keep_minimum_runs"), 6, "keep_minimum_runs");
    const useDailyRetention = parseBoolean(core.getInput("use_daily_retention"));
    const deleteWorkflowPattern = core.getInput("delete_workflow_pattern") || "";
    const deleteWorkflowByStatePattern = core.getInput("delete_workflow_by_state_pattern") || "ALL";
    const deleteRunByConclusionPattern = core.getInput("delete_run_by_conclusion_pattern") || "ALL";
    const dryRun = parseBoolean(core.getInput("dry_run"));
    const checkBranchExistence = parseBoolean(core.getInput("check_branch_existence"));
    const checkPullRequestExist = parseBoolean(core.getInput("check_pullrequest_exist"));
    // ---------------------- 2. Initialize Octokit Client ----------------------
    // throttling handles rate limits; retry handles transient server (5xx) and
    // network errors so a single blip mid-enumeration doesn't fail the whole run.
    const MyOctokit = Octokit.plugin(throttling, retry);
    const octokit = new MyOctokit({
      auth: token,
      baseUrl,
      throttle: {
        onRateLimit: (retryAfter, options) => {
          core.warning(`Rate limit: ${options.method} ${options.url} — wait ${retryAfter}s`);
          return true;
        },
        onSecondaryRateLimit: () => {
          core.warning("Secondary rate limit hit");
          return true;
        },
      },
    });
    // ---------------------- 3. Fetch Workflows ----------------------
    let workflows;
    try {
      workflows = await octokit.paginate(octokit.rest.actions.listRepoWorkflows, {
        owner: repoOwner,
        repo: repoName,
        per_page: 100,
      });
    } catch (err) {
      throw new Error(`Failed to list workflows: ${err?.message ?? String(err)}`);
    }
    const workflowIdSet = new Set(workflows.map(w => w.id));
    // ---------------------- 4. Fetch Branches (if needed) ----------------------
    let branchNames = new Set();
    if (checkBranchExistence) {
      try {
      const { data: repository } = await octokit.rest.repos.get({ owner: repoOwner, repo: repoName });
      const defaultBranch = repository.default_branch;
      branchNames = new Set((
        await octokit.paginate(octokit.rest.repos.listBranches, {
          owner: repoOwner,
          repo: repoName,
          per_page: 100,
        })).map(b => b.name).filter(name => name !== defaultBranch));
      core.info(`💬 Found ${branchNames.size} branches (excluding default branch "${defaultBranch}")`);
      } catch (err) {
        throw new Error(`Failed to fetch branches: ${err?.message ?? String(err)}`);
      }
    }
    // ---------------------- 5. Filter Workflows ----------------------
    let filteredWorkflows = workflows;
    if (deleteWorkflowPattern) {
      const patterns = splitPattern(deleteWorkflowPattern).map(p => p.toLowerCase());
      if (patterns.length > 0) {
        core.info(`🔍 Filtering by patterns: ${patterns.join(", ")}`);
        filteredWorkflows = filteredWorkflows.filter(({
          name,
          path
        }) => {
          const filename = (path || "").replace(/^\.github\/workflows\//, "");
          const nameLower = String(name || "").toLowerCase();
          const filenameLower = String(filename || "").toLowerCase();
          return patterns.some(p => nameLower.includes(p) || filenameLower.includes(p));
        });
      }
    }
    if (deleteWorkflowByStatePattern.toUpperCase() !== "ALL") {
      const states = splitPattern(deleteWorkflowByStatePattern).map(s => s.toLowerCase());
      core.info(`🔍 Filtering by state: ${states.join(", ")}`);
      filteredWorkflows = filteredWorkflows.filter(({
        state
      }) => states.includes(String(state ?? "").toLowerCase()));
    }
    core.info(`Processing ${filteredWorkflows.length} workflow(s)`);
    // ---------------------- 6. Delete Orphan Runs ----------------------
    let allRuns;
    try {
      allRuns = await octokit.paginate(octokit.rest.actions.listWorkflowRunsForRepo, {
        owner: repoOwner,
        repo: repoName,
        per_page: 100,
      });
    } catch (err) {
      throw new Error(`Failed to list workflow runs: ${err?.message ?? String(err)}`);
    }
    // Group the already-fetched repo-wide runs per workflow to avoid refetching per workflow below.
    const runsByWorkflow = new Map();
    for (const workflowRun of allRuns) {
      const list = runsByWorkflow.get(workflowRun.workflow_id);
      if (list) list.push(workflowRun);
      else runsByWorkflow.set(workflowRun.workflow_id, [workflowRun]);
    }
    const totals = { deleted: 0, skipped: 0, failed: 0, retained: 0 };
    const addSummary = summary => {
      totals.deleted += summary.deleted;
      totals.skipped += summary.skipped;
      totals.failed += summary.failed;
    };
    let workflowFailures = 0;
    const orphanRuns = allRuns.filter(run => !workflowIdSet.has(run.workflow_id));
    if (orphanRuns.length > 0) {
      core.startGroup(`Processing: orphan runs`);
      core.info(`👻 Found ${orphanRuns.length} orphan runs`);
      addSummary(await deleteRuns(orphanRuns, "orphan runs", dryRun, octokit, repoOwner, repoName));
      core.endGroup();
    }
    // ---------------------- 7. Process Each Workflow ----------------------
    const allowedConclusions = deleteRunByConclusionPattern.toUpperCase() === "ALL" ? [] : splitPattern(deleteRunByConclusionPattern).map(c => c.toLowerCase());
    const pullRequestOpenCache = new Map(); // pull_number -> whether the PR is open
    for (const workflow of filteredWorkflows) {
      core.startGroup(`Processing: ${workflow.name} (ID: ${workflow.id})`);
      try {
        const runs = runsByWorkflow.get(workflow.id) ?? [];
        // Resolve linked PR states; only runs attached to open PRs are protected.
        const openPullRequestNumbers = new Set();
        if (checkPullRequestExist) {
          const pullNumbers = new Set();
          for (const workflowRun of runs) {
            if (workflowRun.status !== "completed")
              continue;
            for (const pr of workflowRun.pull_requests ?? []) {
              if (typeof pr?.number === "number")
                pullNumbers.add(pr.number);
            }
          }
          const uncached = [...pullNumbers].filter(number => !pullRequestOpenCache.has(number));
          await withConcurrency(uncached, DELETE_CONCURRENCY, async number => {
            try {
              const { data } = await octokit.rest.pulls.get({ owner: repoOwner, repo: repoName, pull_number: number });
              pullRequestOpenCache.set(number, data.state === "open");
            } catch (err) {
              // Fail safe: an unknown PR state is treated as open so its runs are kept.
              core.warning(`⚠️ Failed to fetch PR #${number} (${err?.message ?? err}), treating it as open`);
              pullRequestOpenCache.set(number, true);
            }
          });
          for (const number of pullNumbers) {
            if (pullRequestOpenCache.get(number))
              openPullRequestNumbers.add(number);
          }
        }
        // Pre-filter (branch, PR, conclusion, etc.)
        const candidates = runs.filter(run =>
          shouldDeleteRun(run, {
            checkPullRequestExist,
            openPullRequestNumbers,
            checkBranchExistence,
            branchNames,
            allowedConclusions,
            retainDays: useDailyRetention ? 0 : retainDays, // age handled later in daily mode
            skipAgeCheck: useDailyRetention,
          }),);
        let runsToDelete = [];
        let runsToRetain = [];
        if (useDailyRetention) {
          const { runsToDelete: del, runsToRetain: ret } = filterRunsByDailyRetention(candidates, keepMinimumRuns, retainDays);
          runsToDelete = del;
          runsToRetain = ret;
          core.info(`🔄 Daily retention: Keeping up to ${keepMinimumRuns} runs/day for last ${retainDays} days`);
        } else {
          const validCandidates = [];
          for (const candidate of candidates) {
            if (Number.isNaN(new Date(candidate.created_at).getTime())) runsToRetain.push(candidate);
            else validCandidates.push(candidate);
          }
          validCandidates.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
          const keep = keepMinimumRuns > 0 ? validCandidates.slice(-keepMinimumRuns) : [];
          runsToRetain.push(...keep);
          runsToDelete = keepMinimumRuns > 0 ? validCandidates.slice(0, validCandidates.length - keep.length) : validCandidates;
        }
        totals.retained += runsToRetain.length;
        if (runsToDelete.length > 0) {
          core.info(`🚀 Deleting ${runsToDelete.length} run(s)`);
          addSummary(await deleteRuns(runsToDelete, workflow.name, dryRun, octokit, repoOwner, repoName));
        } else {
          core.info("💬 No runs to delete");
        }
      } catch (err) {
        workflowFailures++;
        core.error(`❌ Failed to process workflow ${workflow.name} (ID: ${workflow.id}): ${err?.message ?? String(err)}`);
      } finally {
        core.endGroup();
      }
    }
    core.setOutput("deleted_count", String(totals.deleted));
    core.setOutput("skipped_count", String(totals.skipped));
    core.setOutput("failed_count", String(totals.failed));
    core.setOutput("workflow_failed_count", String(workflowFailures));
    core.setOutput("retained_count", String(totals.retained));
    if (totals.failed > 0 || workflowFailures > 0)
      core.warning(`⚠️ Cleanup finished with ${totals.failed} failed deletion(s) and ${workflowFailures} failed workflow(s) (deleted=${totals.deleted}, skipped=${totals.skipped}, retained=${totals.retained})`);
    try {
      core.summary.addHeading("Delete Workflow Runs Summary", 2)
        .addEOL()
        .addTable([
          ["Metric", "Count"],
          ["Deleted", String(totals.deleted)],
          ["Skipped (dry-run)", String(totals.skipped)],
          ["Failed", String(totals.failed)],
          ["Failed workflows", String(workflowFailures)],
          ["Retained", String(totals.retained)],
        ]);
      await core.summary.write();
    } catch (err) {
      core.warning(`Failed to write job summary: ${err?.message ?? String(err)}`);
    }
    core.info(totals.failed > 0 || workflowFailures > 0 ? "⚠️ Cleanup completed with failures (see outputs above)" : "✅ Cleanup completed successfully!");
  } catch (error) {
    core.setFailed(`❌ Action failed: ${error?.message ?? String(error)}`);
  }
}
// Start
run();
