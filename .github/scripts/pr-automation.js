#!/usr/bin/env node
"use strict";

const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const AUTO_PR_START = "<!-- mahjar-auto-pr:start -->";
const AUTO_PR_END = "<!-- mahjar-auto-pr:end -->";

const DEFAULT_DEFINED_LABELS = new Set([
  "type:epic",
  "type:story",
  "type:task",
  "type:bug",
  "priority:p0",
  "priority:p1",
  "priority:p2",
  "priority:p3",
  "status:triage",
  "status:ready",
  "status:in-progress",
  "status:in-review",
  "status:blocked",
  "area:frontend",
  "area:backend",
  "area:security",
  "area:performance",
  "area:ci-cd",
  "area:docs",
  "ci-failure",
  "no-issue",
  "skip-tests",
]);

function loadDefinedLabels(repoRoot) {
  try {
    const labelsPath = path.join(repoRoot || process.cwd(), ".github", "labels.json");
    if (fs.existsSync(labelsPath)) {
      const parsed = JSON.parse(fs.readFileSync(labelsPath, "utf8"));
      if (Array.isArray(parsed) && parsed.length > 0) {
        return new Set(parsed.map((entry) => String(entry && entry.name ? entry.name : "").trim()).filter(Boolean));
      }
    }
  } catch {
    // Fallback to built-in taxonomy when labels.json is unavailable.
  }
  return new Set(DEFAULT_DEFINED_LABELS);
}

function stripAutoPrSection(body) {
  if (!body) return "";
  const escapedStart = AUTO_PR_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedEnd = AUTO_PR_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const blockRegex = new RegExp(`\\n?${escapedStart}[\\s\\S]*?${escapedEnd}\\n?`, "g");
  return String(body).replace(blockRegex, "\n").trim();
}

function inferAreaLabels(filePaths) {
  const areaLabels = new Set();
  for (const rawPath of filePaths || []) {
    const p = String(rawPath || "").replace(/\\/g, "/").trim();
    if (!p) continue;
    if (/^(backend\/|pytest\.ini$|Dockerfile$|Procfile$|render\.yaml$)/.test(p)) {
      areaLabels.add("area:backend");
    }
    if (/^(frontend\/|api\/|vercel\.json$|netlify\.toml$)/.test(p)) {
      areaLabels.add("area:frontend");
    }
    if (
      /^backend\/.*security/.test(p) ||
      p === "frontend/src/utils/adminValidation.js" ||
      /^backend\/tests\/.*\/test_.*security/.test(p)
    ) {
      areaLabels.add("area:security");
    }
    if (
      p === "backend/load_benchmark.py" ||
      /^backend\/tests\/performance\//.test(p) ||
      p === "backend/gunicorn.conf.py"
    ) {
      areaLabels.add("area:performance");
    }
    if (/^(\.github\/|\.githooks\/|scripts\/)/.test(p)) {
      areaLabels.add("area:ci-cd");
    }
    if (/^(docs\/|.*\.md$)/.test(p)) {
      areaLabels.add("area:docs");
    }
  }
  return [...areaLabels].sort();
}

function extractIssueNumbers({ texts = [], branchName = "", prNumber = null, owner = "", repo = "" } = {}) {
  const numbers = new Set();
  const addNum = (raw) => {
    const num = Number(raw);
    if (!Number.isInteger(num) || num <= 0) return;
    if (prNumber && num === Number(prNumber)) return;
    numbers.add(num);
  };

  const keywordIssueRegex =
    /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?)\s*:?\s*(?:#(\d+)|https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/issues\/(\d+))/gi;
  const urlIssueRegex = /https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/issues\/(\d+)/gi;

  for (const rawText of texts || []) {
    const text = String(rawText || "");
    for (const match of text.matchAll(keywordIssueRegex)) {
      if (match[1]) {
        addNum(match[1]);
      } else if (match[2] && match[3] && match[4]) {
        if (
          (!owner || match[2].toLowerCase() === owner.toLowerCase()) &&
          (!repo || match[3].toLowerCase() === repo.toLowerCase())
        ) {
          addNum(match[4]);
        }
      }
    }
    for (const match of text.matchAll(urlIssueRegex)) {
      if (
        (!owner || match[1].toLowerCase() === owner.toLowerCase()) &&
        (!repo || match[2].toLowerCase() === repo.toLowerCase())
      ) {
        addNum(match[3]);
      }
    }
  }

  const branch = String(branchName || "").trim();
  if (branch) {
    // Match e.g. feat/24-draft, fix/12-bug, issue-32-something (avoid matching dotted versions like 4.6.1)
    const branchRegex = /(?:^|\/|-)(\d+)(?=-|$)/g;
    for (const match of branch.matchAll(branchRegex)) {
      const idx = match.index || 0;
      const prevChar = idx > 0 ? branch[idx - 1] : "";
      if (prevChar === ".") continue;
      addNum(match[1]);
    }
  }

  return [...numbers].sort((a, b) => a - b);
}

function extractBacklogKeysFromPatch(patchText) {
  const keys = [];
  const seen = new Set();
  for (const line of String(patchText || "").split(/\r?\n/)) {
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const match = line.match(/"key"\s*:\s*"([^"]+)"/);
    if (match && match[1]) {
      const key = match[1].trim().toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }
  }
  return keys;
}

function extractBacklogKeysFromTexts(texts) {
  const keys = [];
  const seen = new Set();
  const keyRegex = /\b(?:epic-\d+|story-\d+\.\d+|task-\d+\.\d+\.\d+|bug-[\w.-]+)\b/gi;
  for (const rawText of texts || []) {
    const text = String(rawText || "");
    for (const match of text.matchAll(keyRegex)) {
      const key = match[0].toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }
  }
  return keys;
}

function normalizeTitle(title) {
  return String(title || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function extractIssueBacklogKey(issue) {
  const body = String((issue && issue.body) || "");
  const markerMatch = body.match(/<!--\s*mahjar-backlog-key\s*:\s*([^\s>]+)\s*-->/i);
  return markerMatch ? markerMatch[1].trim().toLowerCase() : "";
}

function matchBacklogTasksToIssues(backlogTasks, openIssues) {
  const byKey = new Map();
  const byTitle = new Map();

  for (const issue of openIssues || []) {
    if (!issue || issue.pull_request) continue;
    const key = extractIssueBacklogKey(issue);
    if (key) byKey.set(key, issue);
    const norm = normalizeTitle(issue.title);
    if (norm) byTitle.set(norm, issue);
  }

  const matchedIssues = [];
  const matchedNumbers = new Set();
  const pendingBacklogTasks = [];

  for (const task of backlogTasks || []) {
    if (!task) continue;
    const key = String(task.key || "").trim().toLowerCase();
    const normTitle = normalizeTitle(task.title);
    const found = (key && byKey.get(key)) || (normTitle && byTitle.get(normTitle)) || null;
    if (found) {
      if (!matchedNumbers.has(found.number)) {
        matchedNumbers.add(found.number);
        matchedIssues.push(found);
      }
    } else {
      pendingBacklogTasks.push(task);
    }
  }

  return { matchedIssues, pendingBacklogTasks };
}

function collectLabelNames(items) {
  const names = [];
  for (const item of items || []) {
    for (const lbl of (item && item.labels) || []) {
      const name = typeof lbl === "string" ? lbl : lbl && lbl.name ? lbl.name : "";
      if (name) names.push(name.trim());
    }
  }
  return names;
}

function inferTypeAndPriorityLabels({
  linkedIssues = [],
  backlogTasks = [],
  branchName = "",
  prTitle = "",
  commitMessages = [],
  areaLabels = [],
  existingLabels = [],
  definedLabels = null,
} = {}) {
  const allowed = definedLabels instanceof Set ? definedLabels : loadDefinedLabels();
  const existingSet = new Set(
    (existingLabels || []).map((lbl) => (typeof lbl === "string" ? lbl : lbl && lbl.name ? lbl.name : "")).filter(Boolean)
  );

  const sourceLabels = [
    ...collectLabelNames(linkedIssues),
    ...collectLabelNames(backlogTasks),
  ];

  let typeLabel = [...existingSet].find((l) => l.startsWith("type:") && allowed.has(l)) || "";
  if (!typeLabel) {
    typeLabel = sourceLabels.find((l) => l.startsWith("type:") && allowed.has(l)) || "";
  }

  const branchLower = String(branchName || "").toLowerCase();
  const contextText = [branchName, prTitle, ...(commitMessages || [])].join(" ").toLowerCase();

  if (!typeLabel) {
    if (/^(fix|bug|hotfix)\//.test(branchLower) || /\b(fix|bug|hotfix|regression)\b/.test(contextText)) {
      typeLabel = "type:bug";
    } else if (/^epic\//.test(branchLower)) {
      typeLabel = "type:epic";
    } else if (/^story\//.test(branchLower)) {
      typeLabel = "type:story";
    } else {
      typeLabel = "type:task";
    }
  }

  let priorityLabel = [...existingSet].find((l) => l.startsWith("priority:") && allowed.has(l)) || "";
  if (!priorityLabel) {
    const priorities = sourceLabels.filter((l) => /^priority:p[0-3]$/.test(l) && allowed.has(l));
    if (priorities.length > 0) {
      priorities.sort();
      priorityLabel = priorities[0];
    }
  }
  if (!priorityLabel) {
    if (/\b(p0|critical|outage|security-incident)\b/.test(contextText)) {
      priorityLabel = "priority:p0";
    } else if (typeLabel === "type:bug" || /\b(p1|urgent|high-priority)\b/.test(contextText)) {
      priorityLabel = "priority:p1";
    } else if (/\b(p3|minor|low-priority)\b/.test(contextText)) {
      priorityLabel = "priority:p3";
    } else {
      priorityLabel = "priority:p2";
    }
  }

  const allSet = new Set();
  for (const candidate of [typeLabel, priorityLabel, ...(areaLabels || [])]) {
    if (candidate && allowed.has(candidate)) {
      allSet.add(candidate);
    }
  }
  const allLabels = [...allSet];
  const missingLabels = allLabels.filter((lbl) => !existingSet.has(lbl));

  return {
    typeLabel,
    priorityLabel,
    allLabels,
    missingLabels,
  };
}

function summarizeTaskBody(body) {
  const lines = String(body || "").split(/\r?\n/);
  let inDescriptionSection = false;
  const collected = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("<!--")) {
      if (inDescriptionSection && collected.length > 0) break;
      continue;
    }
    if (/^###\s+(Task Description|User Story|Summary|Description)/i.test(line)) {
      inDescriptionSection = true;
      continue;
    }
    if (/^#{1,6}\s+/.test(line)) {
      if (inDescriptionSection && collected.length > 0) break;
      inDescriptionSection = false;
      continue;
    }
    if (/^-\s+\[[ xX]\]/.test(line)) {
      if (collected.length > 0) break;
      continue;
    }
    collected.push(line);
    if (collected.join(" ").length >= 220) break;
  }

  const summary = collected.join(" ").replace(/\s+/g, " ").trim();
  if (!summary) return "";
  return summary.length > 240 ? `${summary.slice(0, 237).trimEnd()}...` : summary;
}

function buildAutoPrSection({
  prTitle = "",
  branchName = "",
  linkedIssues = [],
  pendingBacklogTasks = [],
  appliedLabels = [],
  commitSubjects = [],
  changedFiles = [],
  hasNoIssueLabel = false,
} = {}) {
  const lines = [AUTO_PR_START, "### Automated Task Description", ""];

  if (branchName) {
    lines.push(`- **Branch:** \`${branchName}\``);
  }
  if (prTitle) {
    lines.push(`- **PR Title:** ${prTitle}`);
  }

  if (linkedIssues.length > 0) {
    for (const issue of linkedIssues) {
      const summary = summarizeTaskBody(issue.body);
      const summarySuffix = summary ? ` — ${summary}` : "";
      lines.push(`- **Task (#${issue.number}):** ${issue.title}${summarySuffix}`);
    }
  }

  if (pendingBacklogTasks.length > 0) {
    for (const task of pendingBacklogTasks) {
      const summary = summarizeTaskBody(task.body);
      const summarySuffix = summary ? ` — ${summary}` : "";
      lines.push(`- **Backlog (${task.key}):** ${task.title}${summarySuffix}`);
    }
  }

  if (linkedIssues.length === 0 && pendingBacklogTasks.length === 0 && commitSubjects.length > 0) {
    lines.push(`- **Changes:** ${commitSubjects.slice(0, 5).join("; ")}`);
  }

  if (changedFiles.length > 0) {
    const previewFiles = changedFiles.slice(0, 6).map((f) => `\`${f}\``).join(", ");
    const extraCount = changedFiles.length > 6 ? ` (+${changedFiles.length - 6} more)` : "";
    lines.push(`- **Files (${changedFiles.length}):** ${previewFiles}${extraCount}`);
  }

  lines.push("", "### Applied Labels", "");
  if (appliedLabels.length > 0) {
    lines.push(appliedLabels.map((lbl) => `\`${lbl}\``).join(" · "));
  } else {
    lines.push("_None detected_");
  }

  lines.push("", "### Linked Issues", "");
  if (linkedIssues.length > 0) {
    lines.push(linkedIssues.map((issue) => `Refs #${issue.number}`).join(", "));
  } else if (hasNoIssueLabel) {
    lines.push("`no-issue` exemption active.");
  } else if (pendingBacklogTasks.length > 0) {
    lines.push(
      `Pending GitHub Issue sync for: ${pendingBacklogTasks.map((t) => `\`${t.key}\``).join(", ")} (sync \`docs/backlog-seed.json\` or add \`Refs #<n>\` once created).`
    );
  } else {
    lines.push("No linked GitHub Issue found yet — add `Refs #<n>` or apply the `no-issue` label.");
  }

  lines.push("", "### Tasks Moving to `In Review` on Merge", "");
  if (linkedIssues.length > 0) {
    for (const issue of linkedIssues) {
      lines.push(`- **#${issue.number}** — ${issue.title} → \`status:in-review\` (\`In Review\`)`);
    }
  }
  if (pendingBacklogTasks.length > 0) {
    for (const task of pendingBacklogTasks) {
      lines.push(
        `- **\`${task.key}\`** — ${task.title} _(pending GitHub Issue sync before \`status:in-review\` transition)_`
      );
    }
  }
  if (linkedIssues.length === 0 && pendingBacklogTasks.length === 0) {
    lines.push("- _No GitHub Issues linked to transition to `In Review` on merge._");
  }

  lines.push(AUTO_PR_END);
  return lines.join("\n");
}

function mergeAutoPrSection(existingBody, autoSection, linkedIssues = []) {
  const original = String(existingBody || "");
  let updated = original;

  if (linkedIssues.length > 0) {
    const refsLine = linkedIssues.map((issue) => `Refs #${issue.number}`).join(", ");
    updated = updated.replace(/^Refs\s+#\s*$/gm, refsLine);
  }

  const escapedStart = AUTO_PR_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedEnd = AUTO_PR_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const blockRegex = new RegExp(`${escapedStart}[\\s\\S]*?${escapedEnd}`, "g");

  if (blockRegex.test(updated)) {
    updated = updated.replace(blockRegex, autoSection);
  } else {
    const trimmed = updated.trimEnd();
    updated = trimmed ? `${trimmed}\n\n${autoSection}\n` : `${autoSection}\n`;
  }

  return {
    body: updated,
    changed: updated !== original,
  };
}

function runGit(repoRoot, args) {
  try {
    return execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return "";
  }
}

function resolveGitBaseRef(repoRoot, preferredBase = "main") {
  for (const candidate of [preferredBase, `origin/${preferredBase}`, "HEAD~1"]) {
    if (!candidate) continue;
    const verified = runGit(repoRoot, ["rev-parse", "--verify", "--quiet", candidate]);
    if (verified) return candidate;
  }
  return "";
}

function loadBacklogSeed(repoRoot) {
  try {
    const seedPath = path.join(repoRoot, "docs", "backlog-seed.json");
    if (!fs.existsSync(seedPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(seedPath, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function generateLocalPrReport({ repoRoot = process.cwd(), baseRef = "main" } = {}) {
  const branchName = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]) || "HEAD";
  const resolvedBase = resolveGitBaseRef(repoRoot, baseRef);

  const commitSubjectsRaw = resolvedBase
    ? runGit(repoRoot, ["log", "--format=%s", `${resolvedBase}..HEAD`])
    : runGit(repoRoot, ["log", "-n", "10", "--format=%s"]);
  const commitSubjects = commitSubjectsRaw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const committedFilesRaw = resolvedBase
    ? runGit(repoRoot, ["diff", "--name-only", `${resolvedBase}...HEAD`])
    : "";
  const workingChangedRaw = runGit(repoRoot, ["status", "--porcelain"]);
  const workingFiles = workingChangedRaw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => line.slice(3).trim().replace(/^.* -> /, ""));

  const changedFiles = [
    ...new Set([
      ...committedFilesRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
      ...workingFiles,
    ]),
  ].sort();

  const seedPatchCommitted = resolvedBase
    ? runGit(repoRoot, ["diff", `${resolvedBase}...HEAD`, "--", "docs/backlog-seed.json"])
    : "";
  const seedPatchWorking = runGit(repoRoot, ["diff", "HEAD", "--", "docs/backlog-seed.json"]);
  const seedPatch = `${seedPatchCommitted}\n${seedPatchWorking}`;

  const seedItems = loadBacklogSeed(repoRoot);
  const patchKeys = extractBacklogKeysFromPatch(seedPatch);
  const textKeys = extractBacklogKeysFromTexts([branchName, ...commitSubjects]);
  const allKeys = [...new Set([...patchKeys, ...textKeys])];

  let backlogTasks = seedItems.filter((item) =>
    allKeys.includes(String(item && item.key ? item.key : "").toLowerCase())
  );
  if (backlogTasks.length === 0) {
    backlogTasks = seedItems.filter(
      (item) =>
        item &&
        item.state === "open" &&
        Array.isArray(item.labels) &&
        item.labels.includes("status:in-progress")
    );
  }

  const issueNumbers = extractIssueNumbers({
    texts: commitSubjects,
    branchName,
  });
  const linkedIssues = issueNumbers.map((num) => ({
    number: num,
    title: `GitHub Issue #${num}`,
    body: "",
    labels: [],
  }));

  const areaLabels = inferAreaLabels(changedFiles);
  const definedLabels = loadDefinedLabels(repoRoot);
  const inferred = inferTypeAndPriorityLabels({
    linkedIssues,
    backlogTasks,
    branchName,
    prTitle: commitSubjects[0] || branchName,
    commitMessages: commitSubjects,
    areaLabels,
    existingLabels: [],
    definedLabels,
  });

  const prTitle =
    (backlogTasks[0] && backlogTasks[0].title) ||
    commitSubjects[0] ||
    branchName;

  const autoSection = buildAutoPrSection({
    prTitle,
    branchName,
    linkedIssues,
    pendingBacklogTasks: backlogTasks,
    appliedLabels: inferred.allLabels,
    commitSubjects,
    changedFiles,
    hasNoIssueLabel: false,
  });

  return {
    branchName,
    baseRef: resolvedBase || baseRef,
    prTitle,
    labels: inferred.allLabels,
    linkedIssues,
    pendingBacklogTasks: backlogTasks,
    changedFiles,
    commitSubjects,
    markdown: autoSection,
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let baseRef = "main";
  let asJson = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--base" && args[i + 1]) {
      baseRef = args[i + 1];
      i += 1;
    } else if (args[i] === "--json") {
      asJson = true;
    }
  }

  const report = generateLocalPrReport({ repoRoot: process.cwd(), baseRef });
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`PR Title Suggestion: ${report.prTitle}`);
    console.log(`Branch: ${report.branchName} (base: ${report.baseRef})`);
    console.log(`Recommended Labels: ${report.labels.join(", ") || "none"}`);
    console.log("");
    console.log(report.markdown);
  }
}

module.exports = {
  AUTO_PR_START,
  AUTO_PR_END,
  loadDefinedLabels,
  stripAutoPrSection,
  inferAreaLabels,
  extractIssueNumbers,
  extractBacklogKeysFromPatch,
  extractBacklogKeysFromTexts,
  matchBacklogTasksToIssues,
  inferTypeAndPriorityLabels,
  summarizeTaskBody,
  buildAutoPrSection,
  mergeAutoPrSection,
  generateLocalPrReport,
};
