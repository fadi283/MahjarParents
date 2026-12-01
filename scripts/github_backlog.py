#!/usr/bin/env python3
"""Idempotent GitHub Issues & Sub-issues sync CLI for Mahjar Parents.

Uses only the Python standard library so it runs in both local environments
and GitHub Actions without third-party dependencies.
"""

from __future__ import annotations

import argparse
from collections import defaultdict, deque
import json
import os
from pathlib import Path
import re
import sys
from typing import Any
import urllib.error
import urllib.request

PROJECT_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_LABELS_PATH = PROJECT_ROOT / ".github" / "labels.json"
DEFAULT_MANIFEST_PATH = PROJECT_ROOT / "docs" / "backlog-seed.json"
DEFAULT_REPO = "fadi283/MahjarParents"

TYPE_PREFIXES: dict[str, str] = {
    "epic": "[EPIC] ",
    "story": "[STORY] ",
    "task": "[TASK] ",
    "bug": "[BUG] ",
}
VALID_STATES = {"open", "closed"}
KEY_MARKER_RE = re.compile(r"<!--\s*mahjar-backlog-key:\s*([a-zA-Z0-9._-]+)\s*-->")
NUMERIC_PARENT_RE = re.compile(r"^#(\d+)$")


def load_allowed_labels(labels_path: Path = DEFAULT_LABELS_PATH) -> set[str]:
    """Load allowed label names from .github/labels.json."""
    data = json.loads(labels_path.read_text(encoding="utf-8"))
    return {entry["name"] for entry in data if isinstance(entry, dict) and entry.get("name")}


def _detect_cycle(items: list[dict[str, Any]], keys_in_batch: set[str]) -> bool:
    """Return True if parent references among items in the batch contain a cycle."""
    children_by_parent: dict[str, list[str]] = defaultdict(list)
    indegree: dict[str, int] = {item["key"]: 0 for item in items}

    for item in items:
        key = item["key"]
        parent = item.get("parent")
        if isinstance(parent, str) and parent in keys_in_batch:
            children_by_parent[parent].append(key)
            indegree[key] += 1

    queue = deque(k for k, deg in indegree.items() if deg == 0)
    visited = 0
    while queue:
        current = queue.popleft()
        visited += 1
        for child in children_by_parent.get(current, ()):
            indegree[child] -= 1
            if indegree[child] == 0:
                queue.append(child)
    return visited != len(items)


def validate_manifest(
    items: list[dict[str, Any]],
    allowed_labels: set[str] | None = None,
    allow_numeric_parent: bool = False,
) -> list[str]:
    """Validate backlog manifest structure, labels, parent links, and cycles."""
    errors: list[str] = []
    if not isinstance(items, list):
        return ["Manifest must be a JSON array of work items."]

    seen_keys: set[str] = set()
    valid_items: list[dict[str, Any]] = []

    for idx, item in enumerate(items):
        if not isinstance(item, dict):
            errors.append(f"Item at index {idx} must be a JSON object.")
            continue

        key = item.get("key")
        if not isinstance(key, str) or not key.strip():
            errors.append(f"Item at index {idx} is missing a non-empty string 'key'.")
            continue

        if key in seen_keys:
            errors.append(f"Duplicate key detected: {key}")
            continue
        seen_keys.add(key)
        valid_items.append(item)

        item_type = item.get("type")
        if item_type not in TYPE_PREFIXES:
            errors.append(
                f"{key}: invalid 'type' {item_type!r}; expected one of {sorted(TYPE_PREFIXES)}."
            )
        else:
            title = item.get("title", "")
            expected_prefix = TYPE_PREFIXES[item_type]
            if not isinstance(title, str) or not title.startswith(expected_prefix):
                errors.append(f"{key}: title must start with {expected_prefix!r}.")

        state = item.get("state")
        if state not in VALID_STATES:
            errors.append(f"{key}: invalid 'state' {state!r}; expected 'open' or 'closed'.")

        body = item.get("body")
        if not isinstance(body, str) or not body.strip():
            errors.append(f"{key}: 'body' must be a non-empty string.")

        labels = item.get("labels")
        if not isinstance(labels, list) or not labels:
            errors.append(f"{key}: 'labels' must be a non-empty list.")
        elif allowed_labels is not None:
            unknown = sorted(set(labels) - allowed_labels)
            if unknown:
                errors.append(f"{key}: unknown labels {unknown}.")

    for item in valid_items:
        key = item["key"]
        parent = item.get("parent")
        if parent is None:
            continue
        if not isinstance(parent, str) or not parent.strip():
            errors.append(f"{key}: 'parent' must be a non-empty string when provided.")
            continue
        if parent == key:
            errors.append(f"{key}: item cannot reference itself as parent (cycle).")
            continue
        if parent in seen_keys:
            continue
        if allow_numeric_parent and NUMERIC_PARENT_RE.fullmatch(parent.strip()):
            continue
        errors.append(f"{key}: parent {parent!r} was not found in manifest.")

    if valid_items and len(valid_items) == len(seen_keys) and _detect_cycle(valid_items, seen_keys):
        errors.append("Parent hierarchy contains a cycle.")

    return errors


def topological_sort(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Order work items so parents appear before children, preserving sibling order."""
    by_key = {item["key"]: item for item in items}
    order_index = {item["key"]: idx for idx, item in enumerate(items)}
    children: dict[str, list[str]] = defaultdict(list)
    indegree: dict[str, int] = {item["key"]: 0 for item in items}

    for item in items:
        key = item["key"]
        parent = item.get("parent")
        if isinstance(parent, str) and parent in by_key:
            children[parent].append(key)
            indegree[key] += 1

    ready = sorted((k for k, deg in indegree.items() if deg == 0), key=lambda k: order_index[k])
    queue = deque(ready)
    ordered: list[dict[str, Any]] = []

    while queue:
        current = queue.popleft()
        ordered.append(by_key[current])
        newly_ready: list[str] = []
        for child in children.get(current, ()):
            indegree[child] -= 1
            if indegree[child] == 0:
                newly_ready.append(child)
        if newly_ready:
            # Maintain original declaration order among available items
            merged = sorted(list(queue) + newly_ready, key=lambda k: order_index[k])
            queue = deque(merged)

    if len(ordered) != len(items):
        raise ValueError("Cannot topologically sort manifest with a parent cycle.")
    return ordered


class GitHubClient:
    """Minimal GitHub REST API v3 client using urllib.request."""

    def __init__(self, repo: str, token: str, api_base: str = "https://api.github.com") -> None:
        self.repo = repo.strip("/")
        self.token = token
        self.api_base = api_base.rstrip("/")

    def _request(self, method: str, path: str, payload: dict[str, Any] | None = None) -> Any:
        url = f"{self.api_base}{path}"
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {
            "Authorization": f"Bearer {self.token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "mahjar-parents-backlog-sync",
        }
        if data is not None:
            headers["Content-Type"] = "application/json"

        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}

    def list_issues(self) -> list[dict[str, Any]]:
        """List all repository issues (excluding pull requests)."""
        issues: list[dict[str, Any]] = []
        page = 1
        while True:
            batch = self._request(
                "GET", f"/repos/{self.repo}/issues?state=all&per_page=100&page={page}"
            )
            if not batch:
                break
            for entry in batch:
                if "pull_request" not in entry:
                    issues.append(entry)
            if len(batch) < 100:
                break
            page += 1
        return issues

    def create_issue(self, title: str, body: str, labels: list[str]) -> dict[str, Any]:
        """Create a new GitHub issue."""
        return self._request(
            "POST",
            f"/repos/{self.repo}/issues",
            {"title": title, "body": body, "labels": labels},
        )

    def update_issue(self, number: int, payload: dict[str, Any]) -> dict[str, Any]:
        """Update an existing GitHub issue."""
        return self._request("PATCH", f"/repos/{self.repo}/issues/{number}", payload)

    def add_sub_issue(self, parent_number: int, child_issue_id: int) -> bool:
        """Link child issue (by GitHub database id) to parent issue number."""
        try:
            self._request(
                "POST",
                f"/repos/{self.repo}/issues/{parent_number}/sub_issues",
                {"sub_issue_id": child_issue_id},
            )
            return True
        except urllib.error.HTTPError as exc:
            error_body = ""
            try:
                error_body = exc.read().decode("utf-8", errors="replace").lower()
            except Exception:
                pass
            if exc.code == 422 and any(
                token in error_body for token in ("already", "duplicate", "sub-issue", "sub_issue")
            ):
                return False
            raise


def _index_existing_issues(
    issues: list[dict[str, Any]],
) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    by_key: dict[str, dict[str, Any]] = {}
    by_title: dict[str, dict[str, Any]] = {}
    for issue in issues:
        body = issue.get("body") or ""
        match = KEY_MARKER_RE.search(body)
        if match:
            by_key[match.group(1)] = issue
        title = issue.get("title")
        if isinstance(title, str) and title not in by_title:
            by_title[title] = issue
    return by_key, by_title


def _with_key_marker(body: str, key: str) -> str:
    if KEY_MARKER_RE.search(body):
        return body
    return f"{body.rstrip()}\n\n<!-- mahjar-backlog-key: {key} -->"


def sync_items(
    items: list[dict[str, Any]],
    client: Any = None,
    *,
    dry_run: bool = False,
    allowed_labels: set[str] | None = None,
    allow_numeric_parent: bool = False,
) -> dict[str, Any]:
    """Validate, sort, and idempotently sync work items to GitHub Issues."""
    errors = validate_manifest(
        items,
        allowed_labels=allowed_labels,
        allow_numeric_parent=allow_numeric_parent,
    )
    if errors:
        raise ValueError("Invalid backlog manifest:\n- " + "\n- ".join(errors))

    ordered = topological_sort(items)

    existing_by_key: dict[str, dict[str, Any]] = {}
    existing_by_title: dict[str, dict[str, Any]] = {}
    if client is not None:
        existing_issues = client.list_issues()
        existing_by_key, existing_by_title = _index_existing_issues(existing_issues)

    summary: dict[str, Any] = {
        "dry_run": dry_run,
        "total": len(ordered),
        "created": 0,
        "skipped": 0,
        "linked": 0,
        "closed": 0,
        "actions": [],
        "issues_by_key": {},
    }

    for item in ordered:
        key = item["key"]
        existing = existing_by_key.get(key) or existing_by_title.get(item["title"])

        if dry_run:
            if existing is None:
                summary["created"] += 1
                summary["actions"].append(f"CREATE [{item['state']}] {key}: {item['title']}")
                if item.get("parent"):
                    summary["linked"] += 1
                    summary["actions"].append(f"  LINK {key} -> parent {item['parent']}")
                if item["state"] == "closed":
                    summary["closed"] += 1
            else:
                summary["skipped"] += 1
                summary["issues_by_key"][key] = existing
                summary["actions"].append(
                    f"SKIP existing #{existing['number']} ({key}): {item['title']}"
                )
            continue

        if client is None:
            raise ValueError("A GitHubClient instance is required when dry_run=False.")

        if existing is None:
            issue = client.create_issue(
                title=item["title"],
                body=_with_key_marker(item["body"], key),
                labels=item["labels"],
            )
            summary["created"] += 1
            summary["actions"].append(f"CREATED #{issue['number']} ({key}): {item['title']}")
        else:
            issue = existing
            summary["skipped"] += 1
            summary["actions"].append(f"EXISTING #{issue['number']} ({key}): {item['title']}")

        summary["issues_by_key"][key] = issue

        parent_ref = item.get("parent")
        if parent_ref:
            parent_number: int | None = None
            if parent_ref in summary["issues_by_key"]:
                parent_number = int(summary["issues_by_key"][parent_ref]["number"])
            else:
                num_match = NUMERIC_PARENT_RE.fullmatch(str(parent_ref).strip())
                if num_match:
                    parent_number = int(num_match.group(1))
            if parent_number is None:
                raise ValueError(f"Could not resolve parent {parent_ref!r} for {key}.")

            if client.add_sub_issue(parent_number, int(issue["id"])):
                summary["linked"] += 1
                summary["actions"].append(f"  LINKED #{issue['number']} -> #{parent_number}")

        if item["state"] == "closed" and issue.get("state") != "closed":
            updated = client.update_issue(
                int(issue["number"]),
                {"state": "closed", "state_reason": "completed"},
            )
            summary["issues_by_key"][key] = updated
            summary["closed"] += 1
            summary["actions"].append(f"  CLOSED #{issue['number']} ({key})")

    return summary


def _slugify_key(title: str, index: int) -> str:
    cleaned = re.sub(r"^\[[A-Z]+\]\s*", "", title).lower()
    slug = re.sub(r"[^a-z0-9]+", "-", cleaned).strip("-")[:48]
    return slug or f"item-{index + 1}"


def normalize_create_payload(raw_data: Any) -> list[dict[str, Any]]:
    """Normalize a single issue dict or list of dicts for `create` subcommand."""
    raw_items = [raw_data] if isinstance(raw_data, dict) else raw_data
    if not isinstance(raw_items, list):
        raise ValueError("Create input must be a JSON object or array of objects.")

    normalized: list[dict[str, Any]] = []
    for idx, entry in enumerate(raw_items):
        if not isinstance(entry, dict):
            raise ValueError(f"Create entry at index {idx} must be a JSON object.")
        item = dict(entry)
        item.setdefault("state", "open")
        if not item.get("key") and isinstance(item.get("title"), str):
            item["key"] = _slugify_key(item["title"], idx)
        normalized.append(item)
    return normalized


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Idempotently sync Mahjar Parents Epics, Stories, Tasks, and Bugs to GitHub."
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    sync_cmd = subparsers.add_parser("sync", help="Sync a backlog JSON manifest to GitHub Issues.")
    sync_cmd.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST_PATH)
    sync_cmd.add_argument("--repo", default=DEFAULT_REPO)
    sync_cmd.add_argument("--labels", type=Path, default=DEFAULT_LABELS_PATH)
    sync_cmd.add_argument("--dry-run", action="store_true")
    sync_cmd.add_argument("--token-env", default="GITHUB_TOKEN")

    create_cmd = subparsers.add_parser(
        "create", help="Create new AI-drafted Epic/Story/Task/Bug JSON items."
    )
    create_cmd.add_argument(
        "--input",
        required=True,
        help="Path to JSON file (single item or array), or '-' to read from stdin.",
    )
    create_cmd.add_argument("--repo", default=DEFAULT_REPO)
    create_cmd.add_argument("--labels", type=Path, default=DEFAULT_LABELS_PATH)
    create_cmd.add_argument("--dry-run", action="store_true")
    create_cmd.add_argument("--token-env", default="GITHUB_TOKEN")

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    allowed_labels = load_allowed_labels(args.labels)

    if args.command == "sync":
        items = json.loads(args.manifest.read_text(encoding="utf-8"))
        allow_numeric_parent = False
    else:
        raw_text = (
            sys.stdin.read()
            if args.input == "-"
            else Path(args.input).read_text(encoding="utf-8")
        )
        items = normalize_create_payload(json.loads(raw_text))
        allow_numeric_parent = True

    token = os.environ.get(args.token_env, "").strip()
    if not token and not args.dry_run:
        print(
            f"Error: environment variable {args.token_env} is required for live GitHub sync. "
            "Pass --dry-run to preview offline.",
            file=sys.stderr,
        )
        return 1

    client = GitHubClient(repo=args.repo, token=token) if token else None
    summary = sync_items(
        items,
        client=client,
        dry_run=args.dry_run,
        allowed_labels=allowed_labels,
        allow_numeric_parent=allow_numeric_parent,
    )

    mode_label = "DRY-RUN" if args.dry_run else "LIVE"
    print(
        f"[{mode_label}] repo={args.repo} total={summary['total']} "
        f"created={summary['created']} skipped={summary['skipped']} "
        f"linked={summary['linked']} closed={summary['closed']}"
    )
    for line in summary["actions"]:
        print(line)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
