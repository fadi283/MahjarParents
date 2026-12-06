# Mahjar Parents — Project Management & CI/CD Governance

This repository uses **native GitHub Issues, Sub-issues, GitHub Projects v2, and GitHub Actions** as a 100% free, zero-external-tool system to manage Epics, Stories, Tasks, and Bugs directly inside CI/CD.

---

## 1. Work Item Hierarchy (Epics → Stories → Tasks / Bugs)

Use GitHub **Issue Forms** (`.github/ISSUE_TEMPLATE/`) together with **Sub-issues** (`Add sub-issue` in the GitHub UI) to organize work:

1. **Epic (`[EPIC]`)** — Large product milestone or capability (for example, `Epic 4: Draft & Scheduled Publishing`).
   - ↳ **Story (`[STORY]`)** — User-facing capability for parents or committee admins with testable acceptance criteria.
     - ↳ **Task (`[TASK]`)** — Scoped technical, DevOps, security, or documentation work item.
     - ↳ **Bug (`[BUG]`)** — Defect, regression, security vulnerability, or CI/CD failure.

Blank issues are disabled via `.github/ISSUE_TEMPLATE/config.yml` so every work item captures priority, area, and acceptance criteria consistently.

---

## 2. Label Taxonomy (`.github/labels.json`)

Labels are managed declaratively in `.github/labels.json` and synchronized automatically by `.github/workflows/sync-labels.yml`.

| Category | Labels | Purpose |
| :--- | :--- | :--- |
| **Type** | `type:epic`, `type:story`, `type:task`, `type:bug` | Work item classification |
| **Priority** | `priority:p0`, `priority:p1`, `priority:p2`, `priority:p3` | Urgency (`P0` Critical → `P3` Low) |
| **Status** | `status:triage`, `status:ready`, `status:in-progress`, `status:in-review`, `status:blocked` | Triage, execution, and post-merge review state |
| **Area** | `area:frontend`, `area:backend`, `area:security`, `area:performance`, `area:ci-cd`, `area:docs` | Codebase & architecture area |
| **Governance** | `ci-failure`, `no-issue`, `skip-tests` | Automated CI bug tracking / PR linking exemption / skip tests & deploy for backlog or docs-only changes |

---

## 3. CI/CD & PR Governance Integration

Three workflows integrate issue tracking with `.github/workflows/ci-cd.yml`:

1. **Label Sync (`sync-labels.yml`)**
   - Runs when `.github/labels.json` changes on `main` or manually via `workflow_dispatch`.
   - Idempotently creates missing labels and updates colors/descriptions without deleting existing labels.
2. **Project & PR Governance (`project-governance.yml`)**
   - **PR Governance (`PR Governance`):**
     - Uses `.github/scripts/pr-automation.js` to automatically generate/update an idempotent task description block (`<!-- mahjar-auto-pr:start -->` ... `<!-- mahjar-auto-pr:end -->`), fill empty `Refs #` placeholders when issues are matched from the branch/commits/`docs/backlog-seed.json`, and list **Tasks Moving to `In Review` on Merge** explicitly in the PR body (preview locally anytime with `npm run pr:describe`).
     - Automatically applies `type:*` (`type:task`, `type:bug`, `type:story`, `type:epic`), `priority:*` (`priority:p0`–`p3`), and `area:*` labels based on linked issues, `docs/backlog-seed.json`, branch/commit context, and changed file paths (`backend/`, `frontend/`, security files, performance benchmarks, `.github/`, `docs/`).
     - Requires every Pull Request to reference an issue in its body (e.g., `Refs #12`, `Closes #12`, `Fixes #12`) or carry the `no-issue` label for trivial chores.
   - **Issue Auto-Triage (`Issue Auto-Triage`):**
     - Reads the `Priority`/`Severity` and `Area`/`Affected Areas` selections from submitted Issue Forms and applies `priority:*` and `area:*` labels automatically.
   - **Project Board Auto-Add (`Add Item to GitHub Project`):**
     - When repository variable `GH_PROJECT_URL` and secret `PROJECT_AUTOMATION_TOKEN` are configured, every new Issue and PR is added automatically to your GitHub Projects v2 board.
   - **Post-Merge Review Transition (`Move Linked Issues to In Review`):**
     - When a PR is merged, any linked issues (`Refs #N`, `Closes #N`, etc. in PR body, title, or commits) are kept open (`state: "open"` if GitHub auto-closed them), updated to `status:in-review` (clearing `status:triage`, `status:ready`, and `status:in-progress`), and moved to the **`In Review`** column on the GitHub Projects v2 board when `GH_PROJECT_URL` and `PROJECT_AUTOMATION_TOKEN` are configured.
3. **CI Failure Auto-Bug Tracker (`ci-failure-bug.yml`)**
   - Listens to `Mahjar Parents Free-Tier CI/CD` (`ci-cd.yml`) completions on `main` (`push` and weekly `schedule`).
   - On failure: opens a `[BUG] CI/CD failure on main` issue labeled `type:bug`, `ci-failure`, `priority:p1`, `area:ci-cd` (or comments on the existing open `ci-failure` issue to avoid duplicates).
   - On recovery: posts a recovery comment with the passing run link and commit SHA so the maintainer can verify and close it.

---

## 4. Two-Minute GitHub UI Setup Checklist (`fadi283/MahjarParents`)

After pushing these files to `main`:

1. **Sync Labels:**
   - Go to **Actions → Sync Repository Labels → Run workflow** (or let the `push` to `main` trigger it automatically).
2. **Create a GitHub Projects v2 Board:**
   - Open your GitHub repository → **Projects → New project → Board**.
   - Recommended Status columns: `Backlog`, `Ready`, `In Progress`, `In Review`, `Done`.
   - Add recommended views:
     - **Board** (grouped by `Status`)
     - **Table** (grouped by `Parent issue` / `Type` / `Priority`)
     - **Roadmap** (timeline for Epics and target dates)
   - Enable built-in Project Workflows (**Project → `⋯` → Workflows**):
     - `Item added to project` → set `Status` to `Backlog`
     - `Item closed` → set `Status` to `Done`
     - Disable `Pull request merged` → `Done` (if enabled) so merged PRs move linked tasks to `In Review` via `project-governance.yml` and closing the verified issue moves it to `Done`
3. **Enable Auto-Add to Project (Optional):**
   - Create a Fine-grained or Classic Personal Access Token (PAT) with `project` scope and save it in **Settings → Secrets and variables → Actions → Repository secrets** as `PROJECT_AUTOMATION_TOKEN`.
   - Add your project URL (e.g. `https://github.com/users/fadi283/projects/1`) in **Repository variables** as `GH_PROJECT_URL`.
4. **Enable Branch Protection on `main`:**
   - Go to **Settings → Branches → Add branch protection rule** for `main`.
   - Check **Require a pull request before merging** and **Require status checks to pass before merging**.
   - Select both required checks:
     - `CI Quality Gate`
     - `PR Governance`

---

## 5. AI-Assisted Backlog & Archive Sync

You can import historical Epics/Stories (`Epics 1–3`, closed) and active planned items (`Epic 4`, open) from `docs/backlog-seed.json`, as well as ask Antigravity to generate new Epics, Stories, Tasks, and Bugs directly:

1. **Import Archive & Active Backlog (Zero Local Token Needed):**
   - Ensure `Sync Repository Labels` has run first so all 20 labels exist.
   - On your `Mahjar Parents Backlog` Project v2 board, ensure **Workflows → `Auto-add to project`** (`is:issue,pr`) and **`Item closed` → `Done`** are enabled.
   - Open **Actions → Sync Backlog & Archive to GitHub Issues → Run workflow**:
     - First run with `dry_run: true` (default) to preview all 21 planned items in the workflow logs.
     - Then run with `dry_run: false` to idempotently create, link sub-issues, and close archived Epics 1–3.
2. **Create New Work Items via AI (`mahjar-github-pm` skill + `scripts/github_backlog.py`):**
   - Ask Antigravity in plain language (e.g., *"Create an Epic and 3 Stories for parent notifications"*).
   - Antigravity drafts the structured JSON using `.github/labels.json`, previews it offline with:
     ```bash
     python3 scripts/github_backlog.py create --input <draft.json> --repo fadi283/MahjarParents --dry-run
     ```
   - Publish either directly from your terminal (with `GITHUB_TOKEN` exported) or via `sync-backlog.yml` after merging to `main`.
   - Every synced issue embeds a hidden `<!-- mahjar-backlog-key: ... -->` marker so re-running `sync` never creates duplicates.
3. **Skip Tests & Deploys for Backlog-Only Updates (`[skip-tests]` / `skip-tests`):**
   - Adding or editing backlog items (`docs/backlog-*.json`, GitHub Epics/Stories/Tasks/Bugs) does not require writing or running code tests.
   - Commit backlog-only changes with `[skip-tests]` (for example, `docs(backlog): add story 4.4 [skip-tests]`) and apply the `skip-tests` PR label (along with `no-issue` when no tracking issue exists yet).
   - Both local hooks (`.githooks/pre-commit`, `.githooks/pre-push`) and `.github/workflows/ci-cd.yml` automatically skip backend/frontend/performance test suites and deploy hooks for docs/backlog changes or `[skip-tests]`/`skip-tests`, while `CI Quality Gate` still passes immediately for branch protection.
