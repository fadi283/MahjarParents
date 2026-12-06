import json
import os
from pathlib import Path
import re
import shutil
import subprocess

import pytest

PROJECT_ROOT = Path(__file__).resolve().parents[3]
GITHUB_DIR = PROJECT_ROOT / ".github"
ISSUE_TEMPLATE_DIR = GITHUB_DIR / "ISSUE_TEMPLATE"
WORKFLOWS_DIR = GITHUB_DIR / "workflows"

REQUIRED_LABELS = {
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
}

TEMPLATE_EXPECTED_PREFIXES = {
    "epic.yml": "[EPIC]",
    "story.yml": "[STORY]",
    "task.yml": "[TASK]",
    "bug.yml": "[BUG]",
}


def _resolve_bash_executable() -> str:
    """Resolve Git Bash on Windows (avoiding WSL System32\\bash.exe) or POSIX bash."""
    if os.name == "nt":
        git_bash = Path(r"C:\Program Files\Git\bin\bash.exe")
        if git_bash.is_file():
            return str(git_bash)
        found = shutil.which("bash")
        return found or "bash"
    return "bash"


def _extract_top_level_labels(template_text: str) -> list[str]:
    """Parse the top-level `labels:` YAML array from an issue template using stdlib."""
    inline_match = re.search(r"^labels:\s*\[([^\]]*)\]", template_text, re.MULTILINE)
    if inline_match:
        raw_items = inline_match.group(1).split(",")
        return [item.strip().strip("\"'") for item in raw_items if item.strip()]

    block_match = re.search(
        r"^labels:\s*\n((?:\s+-\s+.+\n?)+)", template_text, re.MULTILINE
    )
    if block_match:
        return [
            line.strip().lstrip("-").strip().strip("\"'")
            for line in block_match.group(1).splitlines()
            if line.strip().startswith("-")
        ]
    return []


@pytest.mark.unit
class TestGitHubGovernanceSetup:
    """Unit tests verifying native GitHub Issues, Projects, and CI/CD governance files."""

    def test_labels_json_defines_complete_unique_taxonomy(self):
        labels_path = GITHUB_DIR / "labels.json"
        assert labels_path.is_file(), "Missing .github/labels.json"

        labels = json.loads(labels_path.read_text(encoding="utf-8"))
        assert isinstance(labels, list) and len(labels) >= len(REQUIRED_LABELS)

        seen_lower: set[str] = set()
        for entry in labels:
            assert isinstance(entry, dict)
            name = entry.get("name", "")
            color = entry.get("color", "")
            description = entry.get("description", "")

            assert isinstance(name, str) and name.strip()
            assert isinstance(color, str) and re.fullmatch(r"[0-9a-fA-F]{6}", color), (
                f"Label {name!r} has invalid 6-char hex color: {color!r}"
            )
            assert isinstance(description, str) and description.strip()

            lowered = name.lower()
            assert lowered not in seen_lower, f"Duplicate label detected: {name}"
            seen_lower.add(lowered)

        missing = REQUIRED_LABELS - seen_lower
        assert not missing, f"Missing required labels in .github/labels.json: {sorted(missing)}"

    def test_issue_templates_exist_and_align_with_labels(self):
        config_path = ISSUE_TEMPLATE_DIR / "config.yml"
        assert config_path.is_file(), "Missing .github/ISSUE_TEMPLATE/config.yml"
        config_text = config_path.read_text(encoding="utf-8")
        assert re.search(r"^blank_issues_enabled:\s*false\b", config_text, re.MULTILINE)

        labels_data = json.loads((GITHUB_DIR / "labels.json").read_text(encoding="utf-8"))
        defined_labels = {item["name"] for item in labels_data}

        for filename, prefix in TEMPLATE_EXPECTED_PREFIXES.items():
            template_path = ISSUE_TEMPLATE_DIR / filename
            assert template_path.is_file(), f"Missing issue template: {filename}"
            text = template_path.read_text(encoding="utf-8")

            for required_key in ("name:", "description:", "title:", "labels:", "body:"):
                assert re.search(rf"^{re.escape(required_key)}", text, re.MULTILINE), (
                    f"{filename} missing top-level key {required_key}"
                )

            assert not re.search(r"^type:", text, re.MULTILINE), (
                f"{filename} must not define top-level `type:` for personal repo compatibility"
            )

            title_match = re.search(r"^title:\s*(.+)$", text, re.MULTILINE)
            assert title_match and prefix in title_match.group(1), (
                f"{filename} title must include prefix {prefix}"
            )

            template_labels = _extract_top_level_labels(text)
            assert template_labels, f"{filename} must define at least one default label"
            unknown = set(template_labels) - defined_labels
            assert not unknown, f"{filename} references undefined labels: {sorted(unknown)}"

    def test_pull_request_template_includes_required_checks(self):
        pr_template_path = GITHUB_DIR / "pull_request_template.md"
        assert pr_template_path.is_file(), "Missing .github/pull_request_template.md"

        text = pr_template_path.read_text(encoding="utf-8")
        assert "Refs #" in text
        assert "In Review" in text
        assert "no-issue" in text
        assert "TDD" in text
        assert "RTL" in text
        assert re.search(r"(raw audio/video|A/V)", text, re.IGNORECASE)

    def test_governance_workflows_and_ci_failure_binding(self):
        sync_labels = WORKFLOWS_DIR / "sync-labels.yml"
        governance = WORKFLOWS_DIR / "project-governance.yml"
        ci_bug = WORKFLOWS_DIR / "ci-failure-bug.yml"
        ci_cd = WORKFLOWS_DIR / "ci-cd.yml"

        for wf in (sync_labels, governance, ci_bug, ci_cd):
            assert wf.is_file(), f"Missing workflow: {wf.name}"

        sync_text = sync_labels.read_text(encoding="utf-8")
        assert re.search(r"^permissions:", sync_text, re.MULTILINE)
        assert ".github/labels.json" in sync_text
        assert "workflow_dispatch" in sync_text

        gov_text = governance.read_text(encoding="utf-8")
        assert re.search(r"^permissions:", gov_text, re.MULTILINE)
        assert "no-issue" in gov_text
        assert "pull_request" in gov_text
        assert "issues" in gov_text
        assert "area:" in gov_text
        assert "priority:" in gov_text
        for line in gov_text.splitlines():
            if re.match(r"^\s*if:", line):
                assert "secrets." not in line, (
                    f"Workflow `if:` must not reference secrets directly: {line}"
                )

        ci_cd_text = ci_cd.read_text(encoding="utf-8")
        ci_name_match = re.search(r"^name:\s*(.+)$", ci_cd_text, re.MULTILINE)
        assert ci_name_match, "Could not parse workflow name from ci-cd.yml"
        ci_workflow_name = ci_name_match.group(1).strip().strip("\"'")

        bug_text = ci_bug.read_text(encoding="utf-8")
        assert re.search(r"^permissions:", bug_text, re.MULTILINE)
        assert "issues: write" in bug_text
        assert "workflow_run" in bug_text
        assert ci_workflow_name in bug_text, (
            f"ci-failure-bug.yml must target exact ci-cd.yml name {ci_workflow_name!r}"
        )
        assert "type:bug" in bug_text
        assert "ci-failure" in bug_text
        assert "main" in bug_text
        assert "success" in bug_text and "failure" in bug_text

    def test_project_governance_moves_linked_issues_to_in_review_on_merge(self):
        gov_text = (WORKFLOWS_DIR / "project-governance.yml").read_text(encoding="utf-8")
        assert re.search(r"types:\s*\[[^\]]*\bclosed\b[^\]]*\]", gov_text), (
            "project-governance.yml pull_request trigger must include 'closed'"
        )
        assert "github.event.action == 'closed'" in gov_text
        assert "github.event.pull_request.merged == true" in gov_text
        assert "status:in-review" in gov_text
        for old_status in ("status:triage", "status:ready", "status:in-progress"):
            assert old_status in gov_text
        assert 'state: "open"' in gov_text or "state: 'open'" in gov_text
        assert "updateProjectV2ItemFieldValue" in gov_text
        assert "GH_PROJECT_URL" in gov_text
        assert "PROJECT_AUTOMATION_TOKEN" in gov_text
        for line in gov_text.splitlines():
            if re.match(r"^\s*if:", line):
                assert "secrets." not in line, (
                    f"Workflow `if:` must not reference secrets directly: {line}"
                )

    def test_project_management_documentation_exists(self):
        doc_path = PROJECT_ROOT / "docs" / "PROJECT_MANAGEMENT.md"
        assert doc_path.is_file(), "Missing docs/PROJECT_MANAGEMENT.md"

        doc_text = doc_path.read_text(encoding="utf-8")
        for keyword in ("Epic", "Story", "Task", "Bug", "GitHub Projects", "CI/CD"):
            assert keyword in doc_text, f"docs/PROJECT_MANAGEMENT.md missing section for {keyword}"

    def test_skip_tests_tag_and_docs_filtering_configured_in_hooks_and_ci(self, tmp_path):
        ci_cd_text = (WORKFLOWS_DIR / "ci-cd.yml").read_text(encoding="utf-8")
        assert "skip-tests" in ci_cd_text
        assert r"\[skip[- ]tests\]" in ci_cd_text
        assert re.search(r"^\s+deploy:\s*\$\{\{\s*steps\.filter\.outputs\.deploy\s*\}\}", ci_cd_text, re.MULTILINE)
        assert "needs.changes.outputs.deploy == 'true'" in ci_cd_text
        assert "github.event_name == 'push'" in ci_cd_text and "fetch-depth:" in ci_cd_text

        # Ensure PR title / labels are passed via env: instead of raw shell interpolation inside run:
        run_blocks = re.findall(r"run:\s*\|\n((?:\s{10,}.*\n?)*)", ci_cd_text)
        for block in run_blocks:
            assert "${{ github.event.pull_request.title }}" not in block

        hooks_dir = PROJECT_ROOT / ".githooks"
        pre_commit = hooks_dir / "pre-commit"
        pre_push = hooks_dir / "pre-push"
        assert pre_commit.is_file(), "Missing .githooks/pre-commit"
        assert pre_push.is_file(), "Missing .githooks/pre-push"

        bash_exe = _resolve_bash_executable()

        for hook in (pre_commit, pre_push):
            syntax = subprocess.run(
                [bash_exe, "-n", str(hook)],
                capture_output=True,
                text=True,
                check=False,
            )
            assert syntax.returncode == 0, f"Syntax check failed for {hook}: {syntax.stderr}"
            hook_text = hook.read_text(encoding="utf-8")
            assert "MAHJAR_SKIP_TESTS" in hook_text

        pre_push_text = pre_push.read_text(encoding="utf-8")
        assert r"\[skip[- ]tests\]" in pre_push_text

        # Behavioral test in an isolated temporary git repository
        repo_dir = tmp_path / "repo"
        repo_dir.mkdir()
        subprocess.run(["git", "init"], cwd=repo_dir, check=True, capture_output=True, text=True)
        subprocess.run(["git", "config", "user.name", "Test User"], cwd=repo_dir, check=True)
        subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=repo_dir, check=True)

        (repo_dir / "backend").mkdir()
        dummy_py = repo_dir / "backend" / "dummy.py"
        dummy_py.write_text("print('hi')\n", encoding="utf-8")
        subprocess.run(["git", "add", "backend/dummy.py"], cwd=repo_dir, check=True)
        subprocess.run(
            ["git", "commit", "-m", "docs(backlog): test [skip-tests]"],
            cwd=repo_dir,
            check=True,
            capture_output=True,
            text=True,
        )

        push_res = subprocess.run(
            [bash_exe, str(pre_push)],
            cwd=repo_dir,
            capture_output=True,
            text=True,
            check=False,
        )
        assert push_res.returncode == 0, push_res.stderr
        assert "[skip-tests]" in push_res.stdout

        dummy_py.write_text("print('changed')\n", encoding="utf-8")
        subprocess.run(["git", "add", "backend/dummy.py"], cwd=repo_dir, check=True)
        commit_env = {**os.environ, "MAHJAR_SKIP_TESTS": "1"}
        commit_res = subprocess.run(
            [bash_exe, str(pre_commit)],
            cwd=repo_dir,
            env=commit_env,
            capture_output=True,
            text=True,
            check=False,
        )
        assert commit_res.returncode == 0, commit_res.stderr

    def test_pr_automation_script_logic_labels_and_in_review_summary(self):
        script_path = GITHUB_DIR / "scripts" / "pr-automation.js"
        assert script_path.is_file(), "Missing .github/scripts/pr-automation.js"

        syntax = subprocess.run(
            ["node", "--check", str(script_path)],
            capture_output=True,
            text=True,
            check=False,
        )
        assert syntax.returncode == 0, syntax.stderr

        defined_labels = sorted(
            {
                item["name"]
                for item in json.loads((GITHUB_DIR / "labels.json").read_text(encoding="utf-8"))
            }
        )

        node_verify = f"""
const assert = require("assert");
const prAuto = require({json.dumps(str(script_path))});
const definedLabels = new Set({json.dumps(defined_labels)});

// 1. Area labels from changed file paths
const areas = prAuto.inferAreaLabels([
  "backend/app.py",
  "frontend/src/App.jsx",
  "backend/platform_security.py",
  "backend/load_benchmark.py",
  ".github/workflows/project-governance.yml",
  "docs/PROJECT_MANAGEMENT.md",
]);
for (const expected of [
  "area:backend",
  "area:frontend",
  "area:security",
  "area:performance",
  "area:ci-cd",
  "area:docs",
]) {{
  assert(areas.includes(expected), "Missing area label: " + expected);
}}

// 2. Issue extraction ignores PR number, dotted versions, and previous auto-PR blocks
const prevBody = [
  "Manual summary",
  prAuto.AUTO_PR_START,
  "Refs #999",
  prAuto.AUTO_PR_END,
].join("\\n");
const stripped = prAuto.stripAutoPrSection(prevBody);
assert(!stripped.includes("999"), "stripAutoPrSection must remove auto-generated block");

const extracted = prAuto.extractIssueNumbers({{
  texts: [
    stripped,
    "feat(forms): Refs #24 and Closes #27 and https://github.com/fadi283/MahjarParents/issues/32",
    "Task 4.6.1 and PR #40",
  ],
  branchName: "feat/24-draft-status",
  prNumber: 40,
  owner: "fadi283",
  repo: "MahjarParents",
}});
assert.deepStrictEqual(extracted.sort((a, b) => a - b), [24, 27, 32]);

// 3. Backlog key extraction from patch & texts + matching against open issues
const patchText = [
  "@@ -250,0 +251,9 @@",
  '+    "key": "task-4.6.1",',
  '+    "key": "task-4.5.3",',
].join("\\n");
const patchKeys = prAuto.extractBacklogKeysFromPatch(patchText);
assert.deepStrictEqual(patchKeys, ["task-4.6.1", "task-4.5.3"]);

const backlogTasks = [
  {{
    key: "task-4.5.1",
    title: "[TASK] Task 4.5.1: Move Linked Issues to In Review Automatically After PR Merge",
    labels: ["type:task", "priority:p2", "area:ci-cd"],
    body: "### Task Description\\nMove linked issues automatically to In Review after merge.",
  }},
  {{
    key: "task-4.6.1",
    title: "[TASK] Task 4.6.1: Default Local Dev Auto-Reload & Windows .venv Pytest Discovery",
    labels: ["type:task", "priority:p2", "area:backend", "area:ci-cd"],
    body: "### Task Description\\nEnable local Flask auto-reload and Windows pytest discovery.",
  }},
];
const openIssues = [
  {{
    number: 51,
    title: "[TASK] Task 4.5.1: Move Linked Issues to In Review Automatically After PR Merge",
    body: "<!-- mahjar-backlog-key: task-4.5.1 -->\\nBody",
    labels: [{{ name: "type:task" }}, {{ name: "priority:p2" }}, {{ name: "status:in-progress" }}],
  }},
];
const matched = prAuto.matchBacklogTasksToIssues(backlogTasks, openIssues);
assert.strictEqual(matched.matchedIssues.length, 1);
assert.strictEqual(matched.matchedIssues[0].number, 51);
assert.strictEqual(matched.pendingBacklogTasks.length, 1);
assert.strictEqual(matched.pendingBacklogTasks[0].key, "task-4.6.1");

// 4. Type and priority inference + strict .github/labels.json compliance
const fixLabels = prAuto.inferTypeAndPriorityLabels({{
  linkedIssues: [],
  backlogTasks: [],
  branchName: "fix/login-rate-limit",
  prTitle: "fix: tighten login rate limit",
  commitMessages: ["fix: tighten login rate limit"],
  areaLabels: ["area:backend", "area:security"],
  existingLabels: [],
}});
assert.strictEqual(fixLabels.typeLabel, "type:bug");
assert.strictEqual(fixLabels.priorityLabel, "priority:p1");
for (const lbl of fixLabels.allLabels) {{
  assert(definedLabels.has(lbl), "Undefined label emitted: " + lbl);
}}

const choreLabels = prAuto.inferTypeAndPriorityLabels({{
  linkedIssues: [],
  backlogTasks: [],
  branchName: "chore/windows-dev-autoreload-and-pytest",
  prTitle: "chore: windows dev autoreload",
  commitMessages: ["chore: setup windows dev"],
  areaLabels: ["area:backend", "area:ci-cd"],
  existingLabels: [],
}});
assert.strictEqual(choreLabels.typeLabel, "type:task");
assert.strictEqual(choreLabels.priorityLabel, "priority:p2");
for (const lbl of choreLabels.allLabels) {{
  assert(definedLabels.has(lbl), "Undefined label emitted: " + lbl);
}}

const inheritedLabels = prAuto.inferTypeAndPriorityLabels({{
  linkedIssues: openIssues,
  backlogTasks: matched.pendingBacklogTasks,
  branchName: "feat/anything",
  prTitle: "Implement task 4.5.1",
  commitMessages: [],
  areaLabels: ["area:ci-cd"],
  existingLabels: ["area:ci-cd"],
}});
assert.strictEqual(inheritedLabels.typeLabel, "type:task");
assert.strictEqual(inheritedLabels.priorityLabel, "priority:p2");
assert(!inheritedLabels.missingLabels.includes("area:ci-cd"));

// 5. Auto PR section generation + template Refs # filling + idempotent merge
const autoSection = prAuto.buildAutoPrSection({{
  prTitle: "chore: windows dev experience and PR automation",
  branchName: "chore/windows-dev-autoreload-and-pytest",
  linkedIssues: openIssues,
  pendingBacklogTasks: matched.pendingBacklogTasks,
  appliedLabels: inheritedLabels.allLabels,
  commitSubjects: ["chore: enable autoreload", "feat: add PR automation"],
  changedFiles: ["backend/app.py", ".github/scripts/pr-automation.js"],
  hasNoIssueLabel: false,
}});
assert(autoSection.includes(prAuto.AUTO_PR_START));
assert(autoSection.includes(prAuto.AUTO_PR_END));
assert(autoSection.includes("In Review"));
assert(autoSection.includes("#51"));
assert(autoSection.includes("task-4.6.1"));
assert(autoSection.includes("Refs #51"));

const templateBody = "## Linked Issue\\n\\nRefs #\\n\\n## Summary of Changes\\n\\n- My manual note\\n";
const firstMerge = prAuto.mergeAutoPrSection(templateBody, autoSection, openIssues);
assert.strictEqual(firstMerge.changed, true);
assert(firstMerge.body.includes("Refs #51"));
assert(!/^Refs #\\s*$/m.test(firstMerge.body));
assert(firstMerge.body.includes("- My manual note"));

const secondMerge = prAuto.mergeAutoPrSection(firstMerge.body, autoSection, openIssues);
assert.strictEqual(secondMerge.changed, false);
assert.strictEqual(secondMerge.body, firstMerge.body);
console.log("NODE_PR_AUTO_OK");
"""
        res = subprocess.run(
            ["node", "-e", node_verify],
            cwd=str(PROJECT_ROOT),
            capture_output=True,
            text=True,
            check=False,
        )
        assert res.returncode == 0, f"STDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}"
        assert "NODE_PR_AUTO_OK" in res.stdout

    def test_pr_automation_cli_generates_local_summary(self):
        script_path = GITHUB_DIR / "scripts" / "pr-automation.js"
        assert script_path.is_file(), "Missing .github/scripts/pr-automation.js"

        res = subprocess.run(
            ["node", str(script_path), "--base", "main"],
            cwd=str(PROJECT_ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        assert res.returncode == 0, res.stderr
        assert "In Review" in res.stdout
        assert "area:" in res.stdout
        assert "type:" in res.stdout
        assert "chore/windows-dev-autoreload-and-pytest" in res.stdout or "Branch:" in res.stdout

    def test_project_governance_auto_populates_pr_description_and_labels(self):
        gov_text = (WORKFLOWS_DIR / "project-governance.yml").read_text(encoding="utf-8")
        assert "actions/checkout@" in gov_text
        assert ".github/scripts/pr-automation.js" in gov_text
        assert "github.rest.pulls.update" in gov_text
        assert "inferTypeAndPriorityLabels" in gov_text
        assert "buildAutoPrSection" in gov_text
        assert "mergeAutoPrSection" in gov_text
        assert "no-issue" in gov_text
        assert "status:in-review" in gov_text
