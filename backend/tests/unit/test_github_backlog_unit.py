import importlib.util
import json
from pathlib import Path
import re
import urllib.error
import io

import pytest

PROJECT_ROOT = Path(__file__).resolve().parents[3]
MANIFEST_PATH = PROJECT_ROOT / "docs" / "backlog-seed.json"
LABELS_PATH = PROJECT_ROOT / ".github" / "labels.json"
SCRIPT_PATH = PROJECT_ROOT / "scripts" / "github_backlog.py"
WORKFLOW_PATH = PROJECT_ROOT / ".github" / "workflows" / "sync-backlog.yml"
SKILL_PATH = PROJECT_ROOT / ".agents" / "skills" / "mahjar-github-pm" / "SKILL.md"

EXPECTED_PREFIXES = {
    "epic": "[EPIC] ",
    "story": "[STORY] ",
    "task": "[TASK] ",
    "bug": "[BUG] ",
}


def _load_backlog_module():
    assert SCRIPT_PATH.is_file(), f"Missing script: {SCRIPT_PATH}"
    spec = importlib.util.spec_from_file_location("github_backlog", SCRIPT_PATH)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(module)
    return module


class _FakeGitHubClient:
    """In-memory mock of GitHubClient for offline idempotency & sub-issue tests."""

    def __init__(self, initial_issues=None, duplicate_sub_issue_on_repeat=True):
        self.issues = list(initial_issues or [])
        self._next_number = max((i["number"] for i in self.issues), default=0) + 1
        self._next_id = max((i["id"] for i in self.issues), default=1000) + 1
        self.sub_issue_links: set[tuple[int, int]] = set()
        self.calls: list[tuple[str, dict]] = []
        self.duplicate_sub_issue_on_repeat = duplicate_sub_issue_on_repeat

    def list_issues(self):
        self.calls.append(("list_issues", {}))
        return [dict(item) for item in self.issues]

    def create_issue(self, title, body, labels):
        self.calls.append(("create_issue", {"title": title, "labels": list(labels)}))
        issue = {
            "id": self._next_id,
            "number": self._next_number,
            "title": title,
            "body": body,
            "labels": [{"name": l} for l in labels],
            "state": "open",
        }
        self._next_id += 1
        self._next_number += 1
        self.issues.append(issue)
        return dict(issue)

    def update_issue(self, number, payload):
        self.calls.append(("update_issue", {"number": number, **payload}))
        for item in self.issues:
            if item["number"] == number:
                item.update(payload)
                return dict(item)
        raise AssertionError(f"Issue #{number} not found")

    def add_sub_issue(self, parent_number, child_issue_id):
        self.calls.append(
            (
                "add_sub_issue",
                {"parent_number": parent_number, "sub_issue_id": child_issue_id},
            )
        )
        # Ensure caller passed database ID, not a small issue number
        matching = [i for i in self.issues if i["id"] == child_issue_id]
        assert matching, f"sub_issue_id={child_issue_id} must be a valid GitHub database id"

        pair = (parent_number, child_issue_id)
        if pair in self.sub_issue_links:
            if self.duplicate_sub_issue_on_repeat:
                return False
        self.sub_issue_links.add(pair)
        return True


@pytest.mark.unit
class TestBacklogSeedManifest:
    """Validate docs/backlog-seed.json structure, hierarchy, and labels."""

    def test_seed_manifest_contains_23_valid_items_for_epics_1_through_4(self):
        assert MANIFEST_PATH.is_file(), "Missing docs/backlog-seed.json"
        items = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
        assert isinstance(items, list)
        assert len(items) == 23

        allowed_labels = {
            entry["name"] for entry in json.loads(LABELS_PATH.read_text(encoding="utf-8"))
        }

        keys: set[str] = set()
        by_key: dict[str, dict] = {}
        for item in items:
            key = item.get("key", "")
            item_type = item.get("type", "")
            state = item.get("state", "")
            title = item.get("title", "")
            labels = item.get("labels", [])
            body = item.get("body", "")

            assert isinstance(key, str) and key.strip()
            assert key not in keys, f"Duplicate key: {key}"
            keys.add(key)
            by_key[key] = item

            assert item_type in EXPECTED_PREFIXES
            assert title.startswith(EXPECTED_PREFIXES[item_type]), (
                f"{key} title must start with {EXPECTED_PREFIXES[item_type]!r}"
            )
            assert state in {"open", "closed"}
            assert isinstance(body, str) and body.strip()
            assert isinstance(labels, list) and labels
            unknown = set(labels) - allowed_labels
            assert not unknown, f"{key} uses unknown labels: {sorted(unknown)}"
            assert f"type:{item_type}" in labels

        for item in items:
            parent = item.get("parent")
            if parent is not None:
                assert parent in by_key, f"{item['key']} references unknown parent {parent!r}"

        closed_epics = [i for i in items if i["type"] == "epic" and i["state"] == "closed"]
        closed_stories = [i for i in items if i["type"] == "story" and i["state"] == "closed"]
        open_epics = [i for i in items if i["type"] == "epic" and i["state"] == "open"]
        open_stories = [i for i in items if i["type"] == "story" and i["state"] == "open"]
        open_tasks = [i for i in items if i["type"] == "task" and i["state"] == "open"]

        assert len(closed_epics) == 3
        assert len(closed_stories) == 8
        for story in closed_stories:
            assert "- [x]" in story["body"], f"Closed archived story {story['key']} must list '- [x]' tasks"

        assert len(open_epics) == 1
        assert len(open_stories) == 3
        assert len(open_tasks) == 8
        assert by_key["task-4.3.3"]["parent"] == "story-4.3"
        assert by_key["task-4.3.4"]["parent"] == "story-4.3"


@pytest.mark.unit
class TestGitHubBacklogCLI:
    """Unit tests for scripts/github_backlog.py validation, topological sort, and sync."""

    def test_validate_manifest_accepts_seed_and_rejects_invalid_inputs(self):
        mod = _load_backlog_module()
        allowed = mod.load_allowed_labels(LABELS_PATH)
        seed_items = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
        assert mod.validate_manifest(seed_items, allowed_labels=allowed) == []

        # Unknown label rejected
        bad_label = [
            {
                "key": "t-1",
                "type": "task",
                "state": "open",
                "title": "[TASK] Example",
                "labels": ["type:task", "nonexistent:label"],
                "body": "Work",
            }
        ]
        assert any("nonexistent:label" in err for err in mod.validate_manifest(bad_label, allowed_labels=allowed))

        # Duplicate key rejected
        dup_keys = [
            {
                "key": "dup",
                "type": "epic",
                "state": "open",
                "title": "[EPIC] One",
                "labels": ["type:epic"],
                "body": "Body 1",
            },
            {
                "key": "dup",
                "type": "story",
                "state": "open",
                "title": "[STORY] Two",
                "labels": ["type:story"],
                "body": "Body 2",
            },
        ]
        assert any("Duplicate" in err for err in mod.validate_manifest(dup_keys, allowed_labels=allowed))

        # Missing parent rejected
        missing_parent = [
            {
                "key": "s-1",
                "type": "story",
                "parent": "epic-missing",
                "state": "open",
                "title": "[STORY] Orphan",
                "labels": ["type:story"],
                "body": "Body",
            }
        ]
        assert any("epic-missing" in err for err in mod.validate_manifest(missing_parent, allowed_labels=allowed))

        # Cycle rejected
        cyclic = [
            {
                "key": "a",
                "type": "epic",
                "parent": "b",
                "state": "open",
                "title": "[EPIC] A",
                "labels": ["type:epic"],
                "body": "A",
            },
            {
                "key": "b",
                "type": "story",
                "parent": "a",
                "state": "open",
                "title": "[STORY] B",
                "labels": ["type:story"],
                "body": "B",
            },
        ]
        assert any("cycle" in err.lower() for err in mod.validate_manifest(cyclic, allowed_labels=allowed))

    def test_topological_sort_orders_parents_before_children(self):
        mod = _load_backlog_module()
        unordered = [
            {
                "key": "task-1",
                "type": "task",
                "parent": "story-1",
                "state": "open",
                "title": "[TASK] Child task",
                "labels": ["type:task"],
                "body": "Task",
            },
            {
                "key": "story-1",
                "type": "story",
                "parent": "epic-1",
                "state": "open",
                "title": "[STORY] Child story",
                "labels": ["type:story"],
                "body": "Story",
            },
            {
                "key": "epic-1",
                "type": "epic",
                "state": "open",
                "title": "[EPIC] Root epic",
                "labels": ["type:epic"],
                "body": "Epic",
            },
        ]
        sorted_keys = [item["key"] for item in mod.topological_sort(unordered)]
        assert sorted_keys == ["epic-1", "story-1", "task-1"]

    def test_sync_items_dry_run_and_idempotent_create_link_close(self):
        mod = _load_backlog_module()
        allowed = mod.load_allowed_labels(LABELS_PATH)
        items = [
            {
                "key": "epic-1",
                "type": "epic",
                "state": "closed",
                "title": "[EPIC] Completed Epic",
                "labels": ["type:epic", "priority:p1"],
                "body": "Archived epic.",
            },
            {
                "key": "story-1",
                "type": "story",
                "parent": "epic-1",
                "state": "closed",
                "title": "[STORY] Completed Story",
                "labels": ["type:story", "priority:p1"],
                "body": "- [x] Done task",
            },
            {
                "key": "task-1",
                "type": "task",
                "parent": "story-1",
                "state": "open",
                "title": "[TASK] Active Task",
                "labels": ["type:task", "priority:p2"],
                "body": "Open task.",
            },
        ]

        client = _FakeGitHubClient()

        # 1. Dry-run makes zero mutations
        dry_summary = mod.sync_items(items, client=client, dry_run=True, allowed_labels=allowed)
        assert dry_summary["dry_run"] is True
        assert dry_summary["created"] == 3
        assert [c[0] for c in client.calls] == ["list_issues"]
        assert client.issues == []

        # 2. Live sync creates, links sub-issues using database id, and closes archived items
        client.calls.clear()
        live_summary = mod.sync_items(items, client=client, dry_run=False, allowed_labels=allowed)
        assert live_summary["created"] == 3
        assert live_summary["linked"] == 2
        assert live_summary["closed"] == 2

        epic_issue = live_summary["issues_by_key"]["epic-1"]
        story_issue = live_summary["issues_by_key"]["story-1"]
        task_issue = live_summary["issues_by_key"]["task-1"]

        assert "<!-- mahjar-backlog-key: epic-1 -->" in epic_issue["body"]
        assert epic_issue["state"] == "closed"
        assert story_issue["state"] == "closed"
        assert task_issue["state"] == "open"

        # Verify sub-issue links used integer database id (1002, 1003), not number (2, 3)
        assert (epic_issue["number"], story_issue["id"]) in client.sub_issue_links
        assert (story_issue["number"], task_issue["id"]) in client.sub_issue_links

        # Verify PATCH payload included state_reason='completed'
        patch_calls = [c[1] for c in client.calls if c[0] == "update_issue"]
        assert len(patch_calls) == 2
        assert all(p["state"] == "closed" and p["state_reason"] == "completed" for p in patch_calls)

        # 3. Re-running sync is idempotent (creates 0, closes 0)
        client.calls.clear()
        repeat_summary = mod.sync_items(items, client=client, dry_run=False, allowed_labels=allowed)
        assert repeat_summary["created"] == 0
        assert repeat_summary["skipped"] == 3
        assert repeat_summary["closed"] == 0
        assert not any(c[0] == "create_issue" for c in client.calls)
        assert not any(c[0] == "update_issue" for c in client.calls)

    def test_create_batch_supports_existing_numeric_parent_issue(self):
        mod = _load_backlog_module()
        allowed = mod.load_allowed_labels(LABELS_PATH)
        existing_epic = {
            "id": 9001,
            "number": 12,
            "title": "[EPIC] Existing Parent",
            "body": "Already on GitHub",
            "labels": [{"name": "type:epic"}],
            "state": "open",
        }
        client = _FakeGitHubClient(initial_issues=[existing_epic])

        new_story = [
            {
                "key": "ai-story-1",
                "type": "story",
                "parent": "#12",
                "state": "open",
                "title": "[STORY] AI Generated Story",
                "labels": ["type:story", "priority:p2", "area:frontend"],
                "body": "Story linked to existing Epic #12.",
            }
        ]
        summary = mod.sync_items(
            new_story,
            client=client,
            dry_run=False,
            allowed_labels=allowed,
            allow_numeric_parent=True,
        )
        assert summary["created"] == 1
        assert summary["linked"] == 1
        created = summary["issues_by_key"]["ai-story-1"]
        assert (12, created["id"]) in client.sub_issue_links

    def test_add_sub_issue_handles_422_duplicate_gracefully(self, monkeypatch):
        mod = _load_backlog_module()
        client = mod.GitHubClient(repo="fadi283/MahjarParents", token="dummy-token")

        def fake_request(method, path, payload=None):
            raise urllib.error.HTTPError(
                url=f"https://api.github.com{path}",
                code=422,
                msg="Unprocessable Entity",
                hdrs={},
                fp=io.BytesIO(b'{"message": "Sub issue may not be a duplicate: already exists"}'),
            )

        monkeypatch.setattr(client, "_request", fake_request)
        assert client.add_sub_issue(12, 9002) is False


@pytest.mark.unit
class TestBacklogWorkflowAndSkill:
    """Verify sync-backlog.yml workflow and mahjar-github-pm skill."""

    def test_sync_backlog_workflow_configured_with_safe_defaults(self):
        assert WORKFLOW_PATH.is_file(), "Missing .github/workflows/sync-backlog.yml"
        text = WORKFLOW_PATH.read_text(encoding="utf-8")
        assert re.search(r"^permissions:", text, re.MULTILINE)
        assert "issues: write" in text
        assert "workflow_dispatch" in text
        assert "docs/backlog-seed.json" in text
        assert "default: true" in text
        assert "scripts/github_backlog.py" in text

    def test_mahjar_github_pm_skill_exists_with_frontmatter(self):
        agents_dir = PROJECT_ROOT / ".agents"
        if not agents_dir.exists():
            pytest.skip(".agents/ is gitignored and absent in clean CI checkouts")
        assert SKILL_PATH.is_file(), "Missing .agents/skills/mahjar-github-pm/SKILL.md"
        text = SKILL_PATH.read_text(encoding="utf-8")
        assert text.startswith("---\n")
        assert "name: mahjar-github-pm" in text
        assert "description:" in text
        assert "scripts/github_backlog.py" in text
        assert ".github/labels.json" in text
