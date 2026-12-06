"""Thread-safe JSON and SQLite CMS stores for committee, posts, media links, and forms."""

from __future__ import annotations

import copy
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import threading
import time
from typing import Any, Callable
from urllib.parse import unquote, urlsplit

from media_pipeline import MediaValidationError, SAFE_ASSET_FILENAME_RE

ALLOWED_FORM_TYPES = ("feedback", "help_request", "event_registration")

DEFAULT_GOOGLE_FORMS = [
    {
        "id": 1,
        "formType": "feedback",
        "title": "نموذج إبداء الرأي والمقترحات العامة",
        "description": "نرحب بآرائكم ومقترحاتكم لتطوير البيئة التعليمية والأنشطة المدرسية.",
        "canonicalUrl": "https://docs.google.com/forms/d/e/1FAIpQLScMahjarFeedbackDefault01/viewform",
        "embedUrl": "https://docs.google.com/forms/d/e/1FAIpQLScMahjarFeedbackDefault01/viewform?embedded=true",
        "provider": "google_forms",
        "formId": "1FAIpQLScMahjarFeedbackDefault01",
        "active": True,
        "displayOrder": 1,
    },
    {
        "id": 2,
        "formType": "help_request",
        "title": "نموذج طرح مشكلة عامة أو طلب مساعدة",
        "description": "لتقديم الملاحظات العامة حول محيط المدرسة أو طلب مساندة من اللجنة.",
        "canonicalUrl": "https://docs.google.com/forms/d/e/1FAIpQLScMahjarHelpRequestDefault02/viewform",
        "embedUrl": "https://docs.google.com/forms/d/e/1FAIpQLScMahjarHelpRequestDefault02/viewform?embedded=true",
        "provider": "google_forms",
        "formId": "1FAIpQLScMahjarHelpRequestDefault02",
        "active": True,
        "displayOrder": 2,
    },
    {
        "id": 3,
        "formType": "event_registration",
        "title": "استمارة التسجيل والمشاركة في الفعاليات المدرسية",
        "description": "سجّلوا للمشاركة أو التطوع في الفعاليات والأنشطة القادمة للمدرسة.",
        "canonicalUrl": "https://docs.google.com/forms/d/e/1FAIpQLScMahjarEventRegDefault03/viewform",
        "embedUrl": "https://docs.google.com/forms/d/e/1FAIpQLScMahjarEventRegDefault03/viewform?embedded=true",
        "provider": "google_forms",
        "formId": "1FAIpQLScMahjarEventRegDefault03",
        "active": True,
        "displayOrder": 3,
    },
]


class CMSStore:
    """In-memory and optional atomic JSON-persisted store for CMS entities."""

    def __init__(
        self,
        default_committee: list[dict[str, Any]],
        default_posts: list[dict[str, Any]],
        default_forms: list[dict[str, Any]] | None = None,
        data_file: str | Path | None = None,
    ):
        self._lock = threading.RLock()
        self._data_file = Path(data_file) if data_file else None
        self._data = self._load_or_seed(
            default_committee,
            default_posts,
            DEFAULT_GOOGLE_FORMS if default_forms is None else default_forms,
        )

    def _load_or_seed(
        self,
        default_committee: list[dict[str, Any]],
        default_posts: list[dict[str, Any]],
        default_forms: list[dict[str, Any]],
    ) -> dict[str, Any]:
        if self._data_file and self._data_file.is_file():
            with self._data_file.open("r", encoding="utf-8") as fh:
                loaded = json.load(fh)
            committee = loaded.get("committee", [])
            if not any("isDirectContact" in m for m in committee):
                for m in committee:
                    m["isDirectContact"] = m.get("fullName") == "طه علي اغباريه"
            posts = loaded.get("posts", [])
            for p in posts:
                p["likeCount"] = max(0, int(p.get("likeCount", p.get("like_count", 0)) or 0))
                p["viewCount"] = max(0, int(p.get("viewCount", p.get("view_count", 0)) or 0))
            raw_post_likes = loaded.get("post_likes", {})
            post_likes: dict[str, list[str]] = {}
            if isinstance(raw_post_likes, dict):
                for pid_key, visitors in raw_post_likes.items():
                    if isinstance(visitors, list):
                        deduped = list(dict.fromkeys(str(v) for v in visitors if isinstance(v, str) and v))
                        if deduped:
                            post_likes[str(pid_key)] = deduped
            media_links = loaded.get("media_links", [])
            forms = loaded.get("forms", [])
            next_ids = loaded.get("next_ids", {})
            return {
                "committee": committee,
                "posts": posts,
                "post_likes": post_likes,
                "media_links": media_links,
                "forms": forms,
                "next_ids": {
                    "committee": int(
                        next_ids.get("committee")
                        or (max((int(r["id"]) for r in committee), default=0) + 1)
                    ),
                    "posts": int(
                        next_ids.get("posts")
                        or (max((int(r["id"]) for r in posts), default=0) + 1)
                    ),
                    "media_links": int(
                        next_ids.get("media_links")
                        or (max((int(r["id"]) for r in media_links), default=0) + 1)
                    ),
                    "forms": int(
                        next_ids.get("forms")
                        or (max((int(r["id"]) for r in forms), default=0) + 1)
                    ),
                },
            }

        seeded_committee = copy.deepcopy(default_committee)
        seeded_posts: list[dict[str, Any]] = []
        seeded_media_links: list[dict[str, Any]] = []
        next_link_id = 1

        for raw_post in copy.deepcopy(default_posts):
            embedded = raw_post.pop("mediaLinks", None) or []
            post_id = raw_post["id"]
            raw_post["likeCount"] = max(0, int(raw_post.get("likeCount", raw_post.get("like_count", 0)) or 0))
            raw_post["viewCount"] = max(0, int(raw_post.get("viewCount", raw_post.get("view_count", 0)) or 0))
            seeded_posts.append(raw_post)
            for link in embedded:
                if isinstance(link, dict):
                    entry = copy.deepcopy(link)
                    entry["id"] = next_link_id
                    entry["postId"] = post_id
                    seeded_media_links.append(entry)
                    next_link_id += 1

        seeded_forms = copy.deepcopy(default_forms)
        return {
            "committee": seeded_committee,
            "posts": seeded_posts,
            "post_likes": {},
            "media_links": seeded_media_links,
            "forms": seeded_forms,
            "next_ids": {
                "committee": max((int(r["id"]) for r in seeded_committee), default=0) + 1,
                "posts": max((int(r["id"]) for r in seeded_posts), default=0) + 1,
                "media_links": next_link_id,
                "forms": max((int(r["id"]) for r in seeded_forms), default=0) + 1,
            },
        }

    def _persist(self) -> None:
        if not self._data_file:
            return
        self._data_file.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_path = tempfile.mkstemp(
            dir=self._data_file.parent,
            prefix=".tmp_cms_",
            suffix=".json",
        )
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as tmp_file:
                json.dump(self._data, tmp_file, ensure_ascii=False, indent=2)
            os.replace(tmp_path, self._data_file)
        except Exception:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)
            raise

    def _allocate_id(self, collection: str) -> int:
        allocated = int(self._data["next_ids"][collection])
        self._data["next_ids"][collection] = allocated + 1
        return allocated

    def _hydrate_post(self, post: dict[str, Any]) -> dict[str, Any]:
        hydrated = copy.deepcopy(post)
        post_id = hydrated["id"]
        hydrated["likeCount"] = max(0, int(hydrated.get("likeCount", hydrated.get("like_count", 0)) or 0))
        hydrated["viewCount"] = max(0, int(hydrated.get("viewCount", hydrated.get("view_count", 0)) or 0))
        hydrated["mediaLinks"] = [
            copy.deepcopy(link)
            for link in self._data["media_links"]
            if link.get("postId") == post_id
        ]
        return hydrated

    def _replace_post_media_links(
        self, post_id: int, links: list[dict[str, Any]]
    ) -> None:
        self._data["media_links"] = [
            link for link in self._data["media_links"] if link.get("postId") != post_id
        ]
        for link in links:
            entry = copy.deepcopy(link)
            entry["id"] = self._allocate_id("media_links")
            entry["postId"] = post_id
            self._data["media_links"].append(entry)

    # --- Committee CRUD ---

    def list_committee(self) -> list[dict[str, Any]]:
        with self._lock:
            return copy.deepcopy(self._data["committee"])

    def get_committee_member(self, member_id: int) -> dict[str, Any] | None:
        with self._lock:
            for member in self._data["committee"]:
                if member["id"] == member_id:
                    return copy.deepcopy(member)
            return None

    def create_committee_member(self, record: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            entry = copy.deepcopy(record)
            if entry.get("displayOrder") is None:
                existing_orders = [
                    int(m["displayOrder"])
                    for m in self._data["committee"]
                    if isinstance(m.get("displayOrder"), int)
                    and not isinstance(m.get("displayOrder"), bool)
                ]
                entry["displayOrder"] = (
                    max(existing_orders + [len(self._data["committee"])]) + 1
                )
            entry["id"] = self._allocate_id("committee")
            self._data["committee"].append(entry)
            self._persist()
            return copy.deepcopy(entry)

    def update_committee_member(
        self, member_id: int, updates: dict[str, Any]
    ) -> dict[str, Any] | None:
        with self._lock:
            for member in self._data["committee"]:
                if member["id"] == member_id:
                    member.update(copy.deepcopy(updates))
                    self._persist()
                    return copy.deepcopy(member)
            return None

    def delete_committee_member(self, member_id: int) -> bool:
        with self._lock:
            before = len(self._data["committee"])
            self._data["committee"] = [
                m for m in self._data["committee"] if m["id"] != member_id
            ]
            if len(self._data["committee"]) == before:
                return False
            self._persist()
            return True

    def reorder_committee(self, ordered_ids: list[int]) -> list[dict[str, Any]] | None:
        with self._lock:
            by_id = {int(member["id"]): member for member in self._data["committee"]}
            for mid in ordered_ids:
                if int(mid) not in by_id:
                    return None
            seen_ids = {int(mid) for mid in ordered_ids}
            ordered_members = [by_id[int(mid)] for mid in ordered_ids] + [
                member
                for member in self._data["committee"]
                if int(member["id"]) not in seen_ids
            ]
            for order_idx, member in enumerate(ordered_members, start=1):
                member["displayOrder"] = order_idx
            self._persist()
            return copy.deepcopy(ordered_members)

    # --- Posts CRUD ---

    def list_posts(self) -> list[dict[str, Any]]:
        with self._lock:
            return [self._hydrate_post(post) for post in self._data["posts"]]

    def get_post(self, post_id: int) -> dict[str, Any] | None:
        with self._lock:
            for post in self._data["posts"]:
                if post["id"] == post_id:
                    return self._hydrate_post(post)
            return None

    def create_post(
        self, record: dict[str, Any], media_links: list[dict[str, Any]] | None = None
    ) -> dict[str, Any]:
        with self._lock:
            entry = copy.deepcopy(record)
            entry.pop("mediaLinks", None)
            if entry.get("displayOrder") is None and any(
                p.get("displayOrder") is not None for p in self._data["posts"]
            ):
                for existing_post in self._data["posts"]:
                    if existing_post.get("displayOrder") is not None:
                        existing_post["displayOrder"] = int(existing_post["displayOrder"]) + 1
                entry["displayOrder"] = 1
            post_id = self._allocate_id("posts")
            entry["id"] = post_id
            entry["likeCount"] = max(0, int(entry.get("likeCount", 0) or 0))
            entry["viewCount"] = max(0, int(entry.get("viewCount", 0) or 0))
            self._data["posts"].append(entry)
            if media_links:
                self._replace_post_media_links(post_id, media_links)
            self._persist()
            return self._hydrate_post(entry)

    def update_post(
        self,
        post_id: int,
        updates: dict[str, Any],
        media_links: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any] | None:
        with self._lock:
            for post in self._data["posts"]:
                if post["id"] == post_id:
                    clean_updates = copy.deepcopy(updates)
                    clean_updates.pop("mediaLinks", None)
                    post.update(clean_updates)
                    if media_links is not None:
                        self._replace_post_media_links(post_id, media_links)
                    self._persist()
                    return self._hydrate_post(post)
            return None

    def delete_post(self, post_id: int) -> bool:
        with self._lock:
            before = len(self._data["posts"])
            self._data["posts"] = [
                p for p in self._data["posts"] if p["id"] != post_id
            ]
            if len(self._data["posts"]) == before:
                return False
            self._data["media_links"] = [
                link
                for link in self._data["media_links"]
                if link.get("postId") != post_id
            ]
            self._data.setdefault("post_likes", {}).pop(str(post_id), None)
            self._persist()
            return True

    def set_post_like(
        self, post_id: int, visitor_id: str, action: str = "toggle"
    ) -> dict[str, Any] | None:
        with self._lock:
            target = next((p for p in self._data["posts"] if p["id"] == post_id), None)
            if target is None:
                return None
            post_likes = self._data.setdefault("post_likes", {})
            key = str(post_id)
            visitors = list(post_likes.get(key, []))
            already_liked = visitor_id in visitors
            current_count = max(0, int(target.get("likeCount", 0) or 0))

            should_like = (not already_liked) if action == "toggle" else (action == "like")
            changed = False
            if should_like and not already_liked:
                visitors.append(visitor_id)
                post_likes[key] = visitors
                current_count += 1
                changed = True
            elif not should_like and already_liked:
                visitors = [v for v in visitors if v != visitor_id]
                if visitors:
                    post_likes[key] = visitors
                else:
                    post_likes.pop(key, None)
                current_count = max(0, current_count - 1)
                changed = True

            target["likeCount"] = current_count
            if changed:
                self._persist()
            return {
                "postId": post_id,
                "liked": should_like,
                "likeCount": current_count,
            }

    def get_post_likes_summary(self, visitor_id: str | None = None) -> dict[str, Any]:
        with self._lock:
            likes = {
                str(p["id"]): max(0, int(p.get("likeCount", 0) or 0))
                for p in self._data["posts"]
            }
            liked_post_ids: list[int] = []
            if visitor_id:
                post_likes = self._data.get("post_likes", {})
                existing_ids = {int(p["id"]) for p in self._data["posts"]}
                for pid_str, visitors in post_likes.items():
                    if visitor_id in visitors and pid_str.isdigit() and int(pid_str) in existing_ids:
                        liked_post_ids.append(int(pid_str))
                liked_post_ids.sort()
            return {"likes": likes, "likedPostIds": liked_post_ids}

    def increment_post_view(self, post_id: int) -> int | None:
        with self._lock:
            target = next((p for p in self._data["posts"] if p["id"] == post_id), None)
            if target is None:
                return None
            next_count = max(0, int(target.get("viewCount", 0) or 0)) + 1
            target["viewCount"] = next_count
            self._persist()
            return next_count

    def reorder_posts(self, ordered_ids: list[int]) -> list[dict[str, Any]] | None:
        with self._lock:
            by_id = {int(post["id"]): post for post in self._data["posts"]}
            for pid in ordered_ids:
                if int(pid) not in by_id:
                    return None
            seen_ids = {int(pid) for pid in ordered_ids}
            ordered_posts = [by_id[int(pid)] for pid in ordered_ids] + [
                post
                for post in self._data["posts"]
                if int(post["id"]) not in seen_ids
            ]
            for order_idx, post in enumerate(ordered_posts, start=1):
                post["displayOrder"] = order_idx
            self._persist()
            return [self._hydrate_post(post) for post in ordered_posts]

    # --- Media Links CRUD ---

    def list_media_links(self, post_id: int | None = None) -> list[dict[str, Any]]:
        with self._lock:
            if post_id is None:
                return copy.deepcopy(self._data["media_links"])
            return [
                copy.deepcopy(link)
                for link in self._data["media_links"]
                if link.get("postId") == post_id
            ]

    def get_media_link(self, link_id: int) -> dict[str, Any] | None:
        with self._lock:
            for link in self._data["media_links"]:
                if link["id"] == link_id:
                    return copy.deepcopy(link)
            return None

    def create_media_link(self, record: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            entry = copy.deepcopy(record)
            entry["id"] = self._allocate_id("media_links")
            self._data["media_links"].append(entry)
            self._persist()
            return copy.deepcopy(entry)

    def update_media_link(
        self, link_id: int, updates: dict[str, Any]
    ) -> dict[str, Any] | None:
        with self._lock:
            for link in self._data["media_links"]:
                if link["id"] == link_id:
                    link.update(copy.deepcopy(updates))
                    self._persist()
                    return copy.deepcopy(link)
            return None

    def delete_media_link(self, link_id: int) -> bool:
        with self._lock:
            before = len(self._data["media_links"])
            self._data["media_links"] = [
                link for link in self._data["media_links"] if link["id"] != link_id
            ]
            if len(self._data["media_links"]) == before:
                return False
            self._persist()
            return True

    # --- Google Forms CRUD ---

    def list_forms(self) -> list[dict[str, Any]]:
        with self._lock:
            forms = copy.deepcopy(self._data["forms"])
            forms.sort(key=lambda item: (int(item.get("displayOrder") or 9999), int(item["id"])))
            return forms

    def get_form(self, form_id: int) -> dict[str, Any] | None:
        with self._lock:
            for form in self._data["forms"]:
                if form["id"] == form_id:
                    return copy.deepcopy(form)
            return None

    def create_form(self, record: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            entry = copy.deepcopy(record)
            if entry.get("displayOrder") is None:
                for existing_form in self._data["forms"]:
                    raw_order = existing_form.get("displayOrder")
                    if isinstance(raw_order, int) and not isinstance(raw_order, bool):
                        existing_form["displayOrder"] = int(raw_order) + 1
                entry["displayOrder"] = 1
            entry["id"] = self._allocate_id("forms")
            self._data["forms"].append(entry)
            self._persist()
            return copy.deepcopy(entry)

    def update_form(
        self, form_id: int, updates: dict[str, Any]
    ) -> dict[str, Any] | None:
        with self._lock:
            for form in self._data["forms"]:
                if form["id"] == form_id:
                    form.update(copy.deepcopy(updates))
                    self._persist()
                    return copy.deepcopy(form)
            return None

    def delete_form(self, form_id: int) -> bool:
        with self._lock:
            before = len(self._data["forms"])
            self._data["forms"] = [
                f for f in self._data["forms"] if f["id"] != form_id
            ]
            if len(self._data["forms"]) == before:
                return False
            self._persist()
            return True

    def reorder_forms(self, ordered_ids: list[int]) -> list[dict[str, Any]] | None:
        with self._lock:
            current_forms = self.list_forms()
            by_id = {int(form["id"]): form for form in self._data["forms"]}
            for fid in ordered_ids:
                if int(fid) not in by_id:
                    return None
            seen_ids = {int(fid) for fid in ordered_ids}
            ordered_forms = [by_id[int(fid)] for fid in ordered_ids] + [
                by_id[int(form["id"])]
                for form in current_forms
                if int(form["id"]) not in seen_ids
            ]
            for order_idx, form in enumerate(ordered_forms, start=1):
                form["displayOrder"] = order_idx
            self._persist()
            return self.list_forms()

    def export_snapshot(self) -> dict[str, Any]:
        """Return a deep-copied snapshot of all collections and sequence counters."""
        with self._lock:
            return copy.deepcopy(self._data)

    def storage_info(self) -> dict[str, Any]:
        """Return non-secret storage diagnostics for health/readiness reporting."""
        with self._lock:
            size_bytes = (
                self._data_file.stat().st_size
                if self._data_file and self._data_file.is_file()
                else 0
            )
            return {
                "backend": "json",
                "persisted": bool(self._data_file),
                "sizeBytes": int(size_bytes),
                "counts": {
                    "committee": len(self._data["committee"]),
                    "posts": len(self._data["posts"]),
                    "mediaLinks": len(self._data["media_links"]),
                    "forms": len(self._data["forms"]),
                },
            }


class SQLiteCMSStore:
    """Thread-safe SQLite-backed CMS store with WAL mode and JSON-store parity."""

    def __init__(
        self,
        default_committee: list[dict[str, Any]],
        default_posts: list[dict[str, Any]],
        default_forms: list[dict[str, Any]] | None = None,
        db_path: str | Path = ":memory:",
    ):
        self._lock = threading.RLock()
        raw_path = str(db_path).strip() if db_path is not None else ":memory:"
        self._is_memory = raw_path == ":memory:" or not raw_path
        self._db_path = None if self._is_memory else Path(raw_path)
        self._conn = self._open_connection()
        self._initialize_schema_and_seed(
            default_committee,
            default_posts,
            DEFAULT_GOOGLE_FORMS if default_forms is None else default_forms,
        )

    def _open_connection(self) -> sqlite3.Connection:
        if self._db_path is not None:
            self._db_path.parent.mkdir(parents=True, exist_ok=True)
            target = str(self._db_path)
        else:
            target = ":memory:"
        conn = sqlite3.connect(target, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA busy_timeout = 5000")
        if not self._is_memory:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.execute("PRAGMA synchronous = NORMAL")
        return conn

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    def _initialize_schema_and_seed(
        self,
        default_committee: list[dict[str, Any]],
        default_posts: list[dict[str, Any]],
        default_forms: list[dict[str, Any]],
    ) -> None:
        with self._lock:
            with self._conn:
                self._conn.executescript(
                    """
                    CREATE TABLE IF NOT EXISTS metadata (
                        key TEXT PRIMARY KEY,
                        value TEXT NOT NULL
                    );
                    CREATE TABLE IF NOT EXISTS sequences (
                        collection TEXT PRIMARY KEY,
                        next_id INTEGER NOT NULL
                    );
                    CREATE TABLE IF NOT EXISTS committee (
                        id INTEGER PRIMARY KEY,
                        full_name TEXT NOT NULL,
                        role TEXT NOT NULL,
                        responsibility_summary TEXT NOT NULL DEFAULT '',
                        email TEXT NOT NULL DEFAULT '',
                        phone TEXT NOT NULL DEFAULT '',
                        avatar_url TEXT NOT NULL DEFAULT '',
                        display_order INTEGER,
                        is_direct_contact INTEGER NOT NULL DEFAULT 0
                    );
                    CREATE TABLE IF NOT EXISTS posts (
                        id INTEGER PRIMARY KEY,
                        title TEXT NOT NULL,
                        summary TEXT NOT NULL,
                        category TEXT NOT NULL,
                        published_at TEXT NOT NULL DEFAULT '',
                        event_date TEXT NOT NULL DEFAULT '',
                        image_url TEXT NOT NULL DEFAULT '',
                        display_order INTEGER NULL,
                        like_count INTEGER NOT NULL DEFAULT 0,
                        view_count INTEGER NOT NULL DEFAULT 0
                    );
                    CREATE TABLE IF NOT EXISTS post_likes (
                        post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
                        visitor_id TEXT NOT NULL,
                        PRIMARY KEY (post_id, visitor_id)
                    );
                    CREATE INDEX IF NOT EXISTS idx_post_likes_visitor_id
                        ON post_likes(visitor_id);
                    CREATE TABLE IF NOT EXISTS media_links (
                        id INTEGER PRIMARY KEY,
                        post_id INTEGER NULL REFERENCES posts(id) ON DELETE CASCADE,
                        media_type TEXT NOT NULL,
                        provider TEXT NOT NULL,
                        canonical_url TEXT NOT NULL,
                        embed_url TEXT NOT NULL,
                        original_url TEXT NOT NULL DEFAULT '',
                        render_mode TEXT NOT NULL DEFAULT 'iframe',
                        aspect_width INTEGER NULL,
                        aspect_height INTEGER NULL,
                        hosted_externally INTEGER NOT NULL DEFAULT 1,
                        title TEXT NOT NULL DEFAULT ''
                    );
                    CREATE INDEX IF NOT EXISTS idx_media_links_post_id
                        ON media_links(post_id);
                    CREATE TABLE IF NOT EXISTS forms (
                        id INTEGER PRIMARY KEY,
                        form_type TEXT NOT NULL,
                        title TEXT NOT NULL,
                        description TEXT NOT NULL DEFAULT '',
                        canonical_url TEXT NOT NULL,
                        embed_url TEXT NOT NULL,
                        provider TEXT NOT NULL DEFAULT 'google_forms',
                        form_id TEXT NOT NULL DEFAULT '',
                        active INTEGER NOT NULL DEFAULT 1,
                        display_order INTEGER
                    );
                    """
                )
                committee_cols = {
                    r["name"]
                    for r in self._conn.execute("PRAGMA table_info(committee)")
                }
                if "is_direct_contact" not in committee_cols:
                    self._conn.execute(
                        "ALTER TABLE committee ADD COLUMN "
                        "is_direct_contact INTEGER NOT NULL DEFAULT 0"
                    )
                    self._conn.execute(
                        "UPDATE committee SET is_direct_contact = 1 "
                        "WHERE full_name = ?",
                        ("طه علي اغباريه",),
                    )
                media_cols = {
                    r["name"]
                    for r in self._conn.execute("PRAGMA table_info(media_links)")
                }
                if "render_mode" not in media_cols:
                    self._conn.execute(
                        "ALTER TABLE media_links ADD COLUMN "
                        "render_mode TEXT NOT NULL DEFAULT 'iframe'"
                    )
                if "aspect_width" not in media_cols:
                    self._conn.execute(
                        "ALTER TABLE media_links ADD COLUMN "
                        "aspect_width INTEGER NULL"
                    )
                if "aspect_height" not in media_cols:
                    self._conn.execute(
                        "ALTER TABLE media_links ADD COLUMN "
                        "aspect_height INTEGER NULL"
                    )
                post_cols = {
                    r["name"]
                    for r in self._conn.execute("PRAGMA table_info(posts)")
                }
                if "display_order" not in post_cols:
                    self._conn.execute(
                        "ALTER TABLE posts ADD COLUMN display_order INTEGER NULL"
                    )
                if "like_count" not in post_cols:
                    self._conn.execute(
                        "ALTER TABLE posts ADD COLUMN like_count INTEGER NOT NULL DEFAULT 0"
                    )
                if "view_count" not in post_cols:
                    self._conn.execute(
                        "ALTER TABLE posts ADD COLUMN view_count INTEGER NOT NULL DEFAULT 0"
                    )
                row = self._conn.execute(
                    "SELECT value FROM metadata WHERE key = 'seeded'"
                ).fetchone()
                if row is not None:
                    return

                temp_seed = CMSStore(
                    default_committee,
                    default_posts,
                    default_forms,
                    data_file=None,
                ).export_snapshot()
                self._write_snapshot_unlocked(temp_seed)

    def _write_snapshot_unlocked(self, snapshot: dict[str, Any]) -> None:
        self._conn.execute("DELETE FROM post_likes")
        self._conn.execute("DELETE FROM media_links")
        self._conn.execute("DELETE FROM posts")
        self._conn.execute("DELETE FROM committee")
        self._conn.execute("DELETE FROM forms")
        self._conn.execute("DELETE FROM sequences")

        committee = snapshot.get("committee", [])
        for member in committee:
            self._conn.execute(
                """
                INSERT INTO committee (
                    id, full_name, role, responsibility_summary,
                    email, phone, avatar_url, display_order, is_direct_contact
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    int(member["id"]),
                    member.get("fullName", ""),
                    member.get("role", ""),
                    member.get("responsibilitySummary", ""),
                    member.get("email", ""),
                    member.get("phone", ""),
                    member.get("avatarUrl", ""),
                    member.get("displayOrder"),
                    1 if member.get("isDirectContact") else 0,
                ),
            )

        posts = snapshot.get("posts", [])
        for post in posts:
            self._conn.execute(
                """
                INSERT INTO posts (
                    id, title, summary, category, published_at, event_date, image_url,
                    display_order, like_count, view_count
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    int(post["id"]),
                    post.get("title", ""),
                    post.get("summary", ""),
                    post.get("category", "general"),
                    post.get("publishedAt", ""),
                    post.get("eventDate", ""),
                    post.get("imageUrl", ""),
                    post.get("displayOrder"),
                    max(0, int(post.get("likeCount", post.get("like_count", 0)) or 0)),
                    max(0, int(post.get("viewCount", post.get("view_count", 0)) or 0)),
                ),
            )

        raw_post_likes = snapshot.get("post_likes", {})
        if isinstance(raw_post_likes, dict):
            valid_post_ids = {int(p["id"]) for p in posts}
            for pid_key, visitors in raw_post_likes.items():
                if not str(pid_key).isdigit() or not isinstance(visitors, list):
                    continue
                pid_int = int(pid_key)
                if pid_int not in valid_post_ids:
                    continue
                for vid in visitors:
                    if isinstance(vid, str) and vid:
                        self._conn.execute(
                            "INSERT OR IGNORE INTO post_likes (post_id, visitor_id) VALUES (?, ?)",
                            (pid_int, vid),
                        )

        media_links = snapshot.get("media_links", [])
        for link in media_links:
            self._conn.execute(
                """
                INSERT INTO media_links (
                    id, post_id, media_type, provider, canonical_url,
                    embed_url, original_url, render_mode, aspect_width, aspect_height,
                    hosted_externally, title
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    int(link["id"]),
                    link.get("postId"),
                    link.get("mediaType", "video"),
                    link.get("provider", ""),
                    link.get("canonicalUrl", ""),
                    link.get("embedUrl", ""),
                    link.get("originalUrl", ""),
                    link.get("renderMode", "iframe"),
                    link.get("aspectWidth"),
                    link.get("aspectHeight"),
                    1 if link.get("hostedExternally", True) else 0,
                    link.get("title", ""),
                ),
            )

        forms = snapshot.get("forms", [])
        for form in forms:
            self._conn.execute(
                """
                INSERT INTO forms (
                    id, form_type, title, description, canonical_url,
                    embed_url, provider, form_id, active, display_order
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    int(form["id"]),
                    form.get("formType", "feedback"),
                    form.get("title", ""),
                    form.get("description", ""),
                    form.get("canonicalUrl", ""),
                    form.get("embedUrl", ""),
                    form.get("provider", "google_forms"),
                    form.get("formId", ""),
                    1 if form.get("active", True) else 0,
                    form.get("displayOrder"),
                ),
            )

        next_ids = snapshot.get("next_ids", {})
        defaults = {
            "committee": max((int(r["id"]) for r in committee), default=0) + 1,
            "posts": max((int(r["id"]) for r in posts), default=0) + 1,
            "media_links": max((int(r["id"]) for r in media_links), default=0) + 1,
            "forms": max((int(r["id"]) for r in forms), default=0) + 1,
        }
        for collection, fallback in defaults.items():
            next_val = int(next_ids.get(collection) or fallback)
            self._conn.execute(
                "INSERT INTO sequences (collection, next_id) VALUES (?, ?)",
                (collection, max(next_val, fallback)),
            )

        self._conn.execute(
            "INSERT OR REPLACE INTO metadata (key, value) VALUES ('seeded', '1')"
        )

    def _allocate_id(self, collection: str) -> int:
        row = self._conn.execute(
            "SELECT next_id FROM sequences WHERE collection = ?",
            (collection,),
        ).fetchone()
        if row is None:
            next_id = 1
            self._conn.execute(
                "INSERT INTO sequences (collection, next_id) VALUES (?, ?)",
                (collection, 2),
            )
            return next_id
        allocated = int(row["next_id"])
        self._conn.execute(
            "UPDATE sequences SET next_id = ? WHERE collection = ?",
            (allocated + 1, collection),
        )
        return allocated

    @staticmethod
    def _row_to_committee(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "fullName": row["full_name"],
            "role": row["role"],
            "responsibilitySummary": row["responsibility_summary"],
            "email": row["email"],
            "phone": row["phone"],
            "avatarUrl": row["avatar_url"],
            "displayOrder": row["display_order"],
            "isDirectContact": bool(row["is_direct_contact"]),
        }

    @staticmethod
    def _row_to_media_link(row: sqlite3.Row) -> dict[str, Any]:
        result: dict[str, Any] = {
            "id": row["id"],
            "postId": row["post_id"],
            "mediaType": row["media_type"],
            "provider": row["provider"],
            "canonicalUrl": row["canonical_url"],
            "embedUrl": row["embed_url"],
            "originalUrl": row["original_url"],
            "renderMode": row["render_mode"],
            "hostedExternally": bool(row["hosted_externally"]),
            "title": row["title"],
        }
        if row["aspect_width"] is not None:
            result["aspectWidth"] = row["aspect_width"]
        if row["aspect_height"] is not None:
            result["aspectHeight"] = row["aspect_height"]
        return result

    @staticmethod
    def _row_to_post(
        row: sqlite3.Row, media_links: list[dict[str, Any]]
    ) -> dict[str, Any]:
        return {
            "id": row["id"],
            "title": row["title"],
            "summary": row["summary"],
            "category": row["category"],
            "publishedAt": row["published_at"],
            "eventDate": row["event_date"],
            "imageUrl": row["image_url"],
            "displayOrder": row["display_order"],
            "likeCount": max(0, int(row["like_count"] or 0)),
            "viewCount": max(0, int(row["view_count"] or 0)),
            "mediaLinks": media_links,
        }

    @staticmethod
    def _row_to_form(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "formType": row["form_type"],
            "title": row["title"],
            "description": row["description"],
            "canonicalUrl": row["canonical_url"],
            "embedUrl": row["embed_url"],
            "provider": row["provider"],
            "formId": row["form_id"],
            "active": bool(row["active"]),
            "displayOrder": row["display_order"],
        }

    def _replace_post_media_links_unlocked(
        self, post_id: int, links: list[dict[str, Any]]
    ) -> None:
        self._conn.execute("DELETE FROM media_links WHERE post_id = ?", (post_id,))
        for link in links:
            link_id = self._allocate_id("media_links")
            self._conn.execute(
                """
                INSERT INTO media_links (
                    id, post_id, media_type, provider, canonical_url,
                    embed_url, original_url, render_mode, aspect_width, aspect_height,
                    hosted_externally, title
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    link_id,
                    post_id,
                    link.get("mediaType", "video"),
                    link.get("provider", ""),
                    link.get("canonicalUrl", ""),
                    link.get("embedUrl", ""),
                    link.get("originalUrl", ""),
                    link.get("renderMode", "iframe"),
                    link.get("aspectWidth"),
                    link.get("aspectHeight"),
                    1 if link.get("hostedExternally", True) else 0,
                    link.get("title", ""),
                ),
            )

    def _hydrate_post_unlocked(self, post_row: sqlite3.Row) -> dict[str, Any]:
        link_rows = self._conn.execute(
            "SELECT * FROM media_links WHERE post_id = ? ORDER BY id ASC",
            (post_row["id"],),
        ).fetchall()
        links = [self._row_to_media_link(r) for r in link_rows]
        return self._row_to_post(post_row, links)

    # --- Committee CRUD ---

    def list_committee(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM committee ORDER BY id ASC"
            ).fetchall()
            return [self._row_to_committee(r) for r in rows]

    def get_committee_member(self, member_id: int) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM committee WHERE id = ?", (member_id,)
            ).fetchone()
            return self._row_to_committee(row) if row is not None else None

    def create_committee_member(self, record: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            with self._conn:
                display_order = record.get("displayOrder")
                if display_order is None:
                    row = self._conn.execute(
                        "SELECT MAX(display_order) AS max_order, COUNT(*) AS cnt FROM committee"
                    ).fetchone()
                    max_order = int(row["max_order"] or 0) if row is not None else 0
                    cnt = int(row["cnt"] or 0) if row is not None else 0
                    display_order = max(max_order, cnt) + 1
                member_id = self._allocate_id("committee")
                self._conn.execute(
                    """
                    INSERT INTO committee (
                        id, full_name, role, responsibility_summary,
                        email, phone, avatar_url, display_order, is_direct_contact
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        member_id,
                        record.get("fullName", ""),
                        record.get("role", ""),
                        record.get("responsibilitySummary", ""),
                        record.get("email", ""),
                        record.get("phone", ""),
                        record.get("avatarUrl", ""),
                        display_order,
                        1 if record.get("isDirectContact") else 0,
                    ),
                )
            return self.get_committee_member(member_id)  # type: ignore[return-value]

    def update_committee_member(
        self, member_id: int, updates: dict[str, Any]
    ) -> dict[str, Any] | None:
        with self._lock:
            existing = self.get_committee_member(member_id)
            if existing is None:
                return None
            merged = {**existing, **copy.deepcopy(updates)}
            with self._conn:
                self._conn.execute(
                    """
                    UPDATE committee
                    SET full_name = ?, role = ?, responsibility_summary = ?,
                        email = ?, phone = ?, avatar_url = ?, display_order = ?,
                        is_direct_contact = ?
                    WHERE id = ?
                    """,
                    (
                        merged.get("fullName", ""),
                        merged.get("role", ""),
                        merged.get("responsibilitySummary", ""),
                        merged.get("email", ""),
                        merged.get("phone", ""),
                        merged.get("avatarUrl", ""),
                        merged.get("displayOrder"),
                        1 if merged.get("isDirectContact") else 0,
                        member_id,
                    ),
                )
            return self.get_committee_member(member_id)

    def delete_committee_member(self, member_id: int) -> bool:
        with self._lock:
            with self._conn:
                cur = self._conn.execute(
                    "DELETE FROM committee WHERE id = ?", (member_id,)
                )
                return cur.rowcount > 0

    def reorder_committee(self, ordered_ids: list[int]) -> list[dict[str, Any]] | None:
        with self._lock:
            existing_rows = self._conn.execute(
                "SELECT id FROM committee ORDER BY COALESCE(display_order, 9999) ASC, id ASC"
            ).fetchall()
            existing_ids = [int(row["id"]) for row in existing_rows]
            existing_set = set(existing_ids)
            for mid in ordered_ids:
                if int(mid) not in existing_set:
                    return None
            normalized_ids = [int(mid) for mid in ordered_ids]
            seen = set(normalized_ids)
            full_ids = normalized_ids + [
                mid for mid in existing_ids if mid not in seen
            ]
            with self._conn:
                for order_idx, mid in enumerate(full_ids, start=1):
                    self._conn.execute(
                        "UPDATE committee SET display_order = ? WHERE id = ?",
                        (order_idx, mid),
                    )
            return self.list_committee()

    # --- Posts CRUD ---

    def list_posts(self) -> list[dict[str, Any]]:
        with self._lock:
            post_rows = self._conn.execute(
                "SELECT * FROM posts ORDER BY id ASC"
            ).fetchall()
            link_rows = self._conn.execute(
                "SELECT * FROM media_links WHERE post_id IS NOT NULL ORDER BY id ASC"
            ).fetchall()
            links_by_post: dict[int, list[dict[str, Any]]] = {}
            for link_row in link_rows:
                pid = int(link_row["post_id"])
                links_by_post.setdefault(pid, []).append(
                    self._row_to_media_link(link_row)
                )
            return [
                self._row_to_post(row, links_by_post.get(int(row["id"]), []))
                for row in post_rows
            ]

    def get_post(self, post_id: int) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM posts WHERE id = ?", (post_id,)
            ).fetchone()
            if row is None:
                return None
            return self._hydrate_post_unlocked(row)

    def create_post(
        self, record: dict[str, Any], media_links: list[dict[str, Any]] | None = None
    ) -> dict[str, Any]:
        with self._lock:
            with self._conn:
                display_order = record.get("displayOrder")
                if display_order is None:
                    has_ordered = self._conn.execute(
                        "SELECT 1 FROM posts WHERE display_order IS NOT NULL LIMIT 1"
                    ).fetchone()
                    if has_ordered is not None:
                        self._conn.execute(
                            "UPDATE posts SET display_order = display_order + 1 WHERE display_order IS NOT NULL"
                        )
                        display_order = 1
                post_id = self._allocate_id("posts")
                self._conn.execute(
                    """
                    INSERT INTO posts (
                        id, title, summary, category, published_at, event_date, image_url,
                        display_order, like_count, view_count
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        post_id,
                        record.get("title", ""),
                        record.get("summary", ""),
                        record.get("category", "general"),
                        record.get("publishedAt", ""),
                        record.get("eventDate", ""),
                        record.get("imageUrl", ""),
                        display_order,
                        max(0, int(record.get("likeCount", 0) or 0)),
                        max(0, int(record.get("viewCount", 0) or 0)),
                    ),
                )
                if media_links:
                    self._replace_post_media_links_unlocked(post_id, media_links)
            return self.get_post(post_id)  # type: ignore[return-value]

    def update_post(
        self,
        post_id: int,
        updates: dict[str, Any],
        media_links: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any] | None:
        with self._lock:
            existing = self.get_post(post_id)
            if existing is None:
                return None
            clean_updates = copy.deepcopy(updates)
            clean_updates.pop("mediaLinks", None)
            merged = {**existing, **clean_updates}
            with self._conn:
                self._conn.execute(
                    """
                    UPDATE posts
                    SET title = ?, summary = ?, category = ?,
                        published_at = ?, event_date = ?, image_url = ?, display_order = ?
                    WHERE id = ?
                    """,
                    (
                        merged.get("title", ""),
                        merged.get("summary", ""),
                        merged.get("category", "general"),
                        merged.get("publishedAt", ""),
                        merged.get("eventDate", ""),
                        merged.get("imageUrl", ""),
                        merged.get("displayOrder"),
                        post_id,
                    ),
                )
                if media_links is not None:
                    self._replace_post_media_links_unlocked(post_id, media_links)
            return self.get_post(post_id)

    def delete_post(self, post_id: int) -> bool:
        with self._lock:
            with self._conn:
                self._conn.execute("DELETE FROM post_likes WHERE post_id = ?", (post_id,))
                cur = self._conn.execute("DELETE FROM posts WHERE id = ?", (post_id,))
                return cur.rowcount > 0

    def set_post_like(
        self, post_id: int, visitor_id: str, action: str = "toggle"
    ) -> dict[str, Any] | None:
        with self._lock:
            with self._conn:
                post_row = self._conn.execute(
                    "SELECT like_count FROM posts WHERE id = ?", (post_id,)
                ).fetchone()
                if post_row is None:
                    return None
                current_count = max(0, int(post_row["like_count"] or 0))
                existing_like = self._conn.execute(
                    "SELECT 1 FROM post_likes WHERE post_id = ? AND visitor_id = ?",
                    (post_id, visitor_id),
                ).fetchone()
                already_liked = existing_like is not None
                should_like = (not already_liked) if action == "toggle" else (action == "like")

                if should_like and not already_liked:
                    self._conn.execute(
                        "INSERT INTO post_likes (post_id, visitor_id) VALUES (?, ?)",
                        (post_id, visitor_id),
                    )
                    current_count += 1
                    self._conn.execute(
                        "UPDATE posts SET like_count = ? WHERE id = ?",
                        (current_count, post_id),
                    )
                elif not should_like and already_liked:
                    self._conn.execute(
                        "DELETE FROM post_likes WHERE post_id = ? AND visitor_id = ?",
                        (post_id, visitor_id),
                    )
                    current_count = max(0, current_count - 1)
                    self._conn.execute(
                        "UPDATE posts SET like_count = ? WHERE id = ?",
                        (current_count, post_id),
                    )

                return {
                    "postId": post_id,
                    "liked": should_like,
                    "likeCount": current_count,
                }

    def get_post_likes_summary(self, visitor_id: str | None = None) -> dict[str, Any]:
        with self._lock:
            post_rows = self._conn.execute(
                "SELECT id, like_count FROM posts ORDER BY id ASC"
            ).fetchall()
            likes = {
                str(row["id"]): max(0, int(row["like_count"] or 0))
                for row in post_rows
            }
            liked_post_ids: list[int] = []
            if visitor_id:
                like_rows = self._conn.execute(
                    "SELECT post_id FROM post_likes WHERE visitor_id = ? ORDER BY post_id ASC",
                    (visitor_id,),
                ).fetchall()
                liked_post_ids = [int(r["post_id"]) for r in like_rows]
            return {"likes": likes, "likedPostIds": liked_post_ids}

    def increment_post_view(self, post_id: int) -> int | None:
        with self._lock:
            with self._conn:
                cur = self._conn.execute(
                    "UPDATE posts SET view_count = view_count + 1 WHERE id = ?",
                    (post_id,),
                )
                if cur.rowcount == 0:
                    return None
                row = self._conn.execute(
                    "SELECT view_count FROM posts WHERE id = ?", (post_id,)
                ).fetchone()
                return max(0, int(row["view_count"] or 0)) if row is not None else None

    def reorder_posts(self, ordered_ids: list[int]) -> list[dict[str, Any]] | None:
        with self._lock:
            existing_rows = self._conn.execute(
                "SELECT id FROM posts ORDER BY id ASC"
            ).fetchall()
            existing_ids = [int(row["id"]) for row in existing_rows]
            existing_set = set(existing_ids)
            for pid in ordered_ids:
                if int(pid) not in existing_set:
                    return None
            normalized_ids = [int(pid) for pid in ordered_ids]
            seen = set(normalized_ids)
            full_ids = normalized_ids + [
                pid for pid in existing_ids if pid not in seen
            ]
            with self._conn:
                for order_idx, pid in enumerate(full_ids, start=1):
                    self._conn.execute(
                        "UPDATE posts SET display_order = ? WHERE id = ?",
                        (order_idx, pid),
                    )
            return self.list_posts()

    # --- Media Links CRUD ---

    def list_media_links(self, post_id: int | None = None) -> list[dict[str, Any]]:
        with self._lock:
            if post_id is None:
                rows = self._conn.execute(
                    "SELECT * FROM media_links ORDER BY id ASC"
                ).fetchall()
            else:
                rows = self._conn.execute(
                    "SELECT * FROM media_links WHERE post_id = ? ORDER BY id ASC",
                    (post_id,),
                ).fetchall()
            return [self._row_to_media_link(r) for r in rows]

    def get_media_link(self, link_id: int) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM media_links WHERE id = ?", (link_id,)
            ).fetchone()
            return self._row_to_media_link(row) if row is not None else None

    def create_media_link(self, record: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            with self._conn:
                link_id = self._allocate_id("media_links")
                self._conn.execute(
                    """
                    INSERT INTO media_links (
                        id, post_id, media_type, provider, canonical_url,
                        embed_url, original_url, render_mode, aspect_width, aspect_height,
                        hosted_externally, title
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        link_id,
                        record.get("postId"),
                        record.get("mediaType", "video"),
                        record.get("provider", ""),
                        record.get("canonicalUrl", ""),
                        record.get("embedUrl", ""),
                        record.get("originalUrl", ""),
                        record.get("renderMode", "iframe"),
                        record.get("aspectWidth"),
                        record.get("aspectHeight"),
                        1 if record.get("hostedExternally", True) else 0,
                        record.get("title", ""),
                    ),
                )
            return self.get_media_link(link_id)  # type: ignore[return-value]

    def update_media_link(
        self, link_id: int, updates: dict[str, Any]
    ) -> dict[str, Any] | None:
        with self._lock:
            existing = self.get_media_link(link_id)
            if existing is None:
                return None
            merged = {**existing, **copy.deepcopy(updates)}
            with self._conn:
                self._conn.execute(
                    """
                    UPDATE media_links
                    SET post_id = ?, media_type = ?, provider = ?, canonical_url = ?,
                        embed_url = ?, original_url = ?, render_mode = ?,
                        aspect_width = ?, aspect_height = ?,
                        hosted_externally = ?, title = ?
                    WHERE id = ?
                    """,
                    (
                        merged.get("postId"),
                        merged.get("mediaType", "video"),
                        merged.get("provider", ""),
                        merged.get("canonicalUrl", ""),
                        merged.get("embedUrl", ""),
                        merged.get("originalUrl", ""),
                        merged.get("renderMode", "iframe"),
                        merged.get("aspectWidth"),
                        merged.get("aspectHeight"),
                        1 if merged.get("hostedExternally", True) else 0,
                        merged.get("title", ""),
                        link_id,
                    ),
                )
            return self.get_media_link(link_id)

    def delete_media_link(self, link_id: int) -> bool:
        with self._lock:
            with self._conn:
                cur = self._conn.execute(
                    "DELETE FROM media_links WHERE id = ?", (link_id,)
                )
                return cur.rowcount > 0

    # --- Google Forms CRUD ---

    def list_forms(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT * FROM forms
                ORDER BY COALESCE(display_order, 9999) ASC, id ASC
                """
            ).fetchall()
            return [self._row_to_form(r) for r in rows]

    def get_form(self, form_id: int) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM forms WHERE id = ?", (form_id,)
            ).fetchone()
            return self._row_to_form(row) if row is not None else None

    def create_form(self, record: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            with self._conn:
                display_order = record.get("displayOrder")
                if display_order is None:
                    self._conn.execute(
                        "UPDATE forms SET display_order = display_order + 1 WHERE display_order IS NOT NULL"
                    )
                    display_order = 1
                form_id = self._allocate_id("forms")
                self._conn.execute(
                    """
                    INSERT INTO forms (
                        id, form_type, title, description, canonical_url,
                        embed_url, provider, form_id, active, display_order
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        form_id,
                        record.get("formType", "feedback"),
                        record.get("title", ""),
                        record.get("description", ""),
                        record.get("canonicalUrl", ""),
                        record.get("embedUrl", ""),
                        record.get("provider", "google_forms"),
                        record.get("formId", ""),
                        1 if record.get("active", True) else 0,
                        display_order,
                    ),
                )
            return self.get_form(form_id)  # type: ignore[return-value]

    def update_form(
        self, form_id: int, updates: dict[str, Any]
    ) -> dict[str, Any] | None:
        with self._lock:
            existing = self.get_form(form_id)
            if existing is None:
                return None
            merged = {**existing, **copy.deepcopy(updates)}
            with self._conn:
                self._conn.execute(
                    """
                    UPDATE forms
                    SET form_type = ?, title = ?, description = ?, canonical_url = ?,
                        embed_url = ?, provider = ?, form_id = ?, active = ?, display_order = ?
                    WHERE id = ?
                    """,
                    (
                        merged.get("formType", "feedback"),
                        merged.get("title", ""),
                        merged.get("description", ""),
                        merged.get("canonicalUrl", ""),
                        merged.get("embedUrl", ""),
                        merged.get("provider", "google_forms"),
                        merged.get("formId", ""),
                        1 if merged.get("active", True) else 0,
                        merged.get("displayOrder"),
                        form_id,
                    ),
                )
            return self.get_form(form_id)

    def delete_form(self, form_id: int) -> bool:
        with self._lock:
            with self._conn:
                cur = self._conn.execute(
                    "DELETE FROM forms WHERE id = ?", (form_id,)
                )
                return cur.rowcount > 0

    def reorder_forms(self, ordered_ids: list[int]) -> list[dict[str, Any]] | None:
        with self._lock:
            existing_rows = self._conn.execute(
                "SELECT id FROM forms ORDER BY COALESCE(display_order, 9999) ASC, id ASC"
            ).fetchall()
            existing_ids = [int(row["id"]) for row in existing_rows]
            existing_set = set(existing_ids)
            for fid in ordered_ids:
                if int(fid) not in existing_set:
                    return None
            normalized_ids = [int(fid) for fid in ordered_ids]
            seen = set(normalized_ids)
            full_ids = normalized_ids + [
                fid for fid in existing_ids if fid not in seen
            ]
            with self._conn:
                for order_idx, fid in enumerate(full_ids, start=1):
                    self._conn.execute(
                        "UPDATE forms SET display_order = ? WHERE id = ?",
                        (order_idx, fid),
                    )
            return self.list_forms()

    def export_snapshot(self) -> dict[str, Any]:
        """Return a deep-copied JSON-compatible snapshot of all collections and sequence counters."""
        with self._lock:
            posts = [
                {k: v for k, v in p.items() if k != "mediaLinks"}
                for p in self.list_posts()
            ]
            seq_rows = self._conn.execute(
                "SELECT collection, next_id FROM sequences"
            ).fetchall()
            next_ids = {row["collection"]: int(row["next_id"]) for row in seq_rows}
            like_rows = self._conn.execute(
                "SELECT post_id, visitor_id FROM post_likes ORDER BY post_id ASC, visitor_id ASC"
            ).fetchall()
            post_likes: dict[str, list[str]] = {}
            for row in like_rows:
                post_likes.setdefault(str(row["post_id"]), []).append(row["visitor_id"])
            return {
                "committee": self.list_committee(),
                "posts": posts,
                "post_likes": post_likes,
                "media_links": self.list_media_links(),
                "forms": self.list_forms(),
                "next_ids": next_ids,
            }

    def storage_info(self) -> dict[str, Any]:
        """Return non-secret storage diagnostics for health/readiness reporting."""
        with self._lock:
            size_bytes = 0
            if self._db_path is not None:
                if self._db_path.is_file():
                    size_bytes += self._db_path.stat().st_size
                for suffix in ("-wal", "-shm"):
                    sidecar = Path(f"{self._db_path}{suffix}")
                    if sidecar.is_file():
                        size_bytes += sidecar.stat().st_size

            counts = {
                "committee": int(
                    self._conn.execute("SELECT COUNT(*) FROM committee").fetchone()[0]
                ),
                "posts": int(
                    self._conn.execute("SELECT COUNT(*) FROM posts").fetchone()[0]
                ),
                "mediaLinks": int(
                    self._conn.execute("SELECT COUNT(*) FROM media_links").fetchone()[0]
                ),
                "forms": int(
                    self._conn.execute("SELECT COUNT(*) FROM forms").fetchone()[0]
                ),
            }
            return {
                "backend": "sqlite",
                "persisted": not self._is_memory,
                "sizeBytes": int(size_bytes),
                "counts": counts,
            }


def load_dotenv_defaults(
    backend_dir: str | Path,
    project_root: str | Path | None = None,
) -> dict[str, str]:
    """Read key-value defaults from .env.local/.env files without mutating os.environ."""
    values: dict[str, str] = {}
    b_dir = Path(backend_dir)
    p_root = Path(project_root) if project_root is not None else b_dir.parent
    for env_path in (
        p_root / ".env.local",
        p_root / ".env",
        b_dir / ".env.local",
        b_dir / ".env",
    ):
        if not env_path.is_file():
            continue
        with env_path.open("r", encoding="utf-8") as fh:
            for raw_line in fh:
                line = raw_line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                if line.startswith("export "):
                    line = line[len("export "):].strip()
                key, value = line.split("=", 1)
                key = key.strip()
                value = value.strip()
                if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                    value = value[1:-1]
                if key and key not in values:
                    values[key] = value
    return values


def _is_postgres_database_url(database_url: str) -> bool:
    scheme = urlsplit(database_url.strip()).scheme.lower()
    return scheme in ("postgres", "postgresql")


def _normalize_postgres_url(database_url: str) -> str:
    cleaned = database_url.strip()
    if cleaned.startswith("postgres://"):
        return "postgresql://" + cleaned[len("postgres://"):]
    return cleaned


def _parse_sqlite_database_url(database_url: str) -> str:
    raw = database_url.strip()
    if raw == "sqlite:///:memory:":
        return ":memory:"
    parsed = urlsplit(raw)
    if parsed.scheme.lower() != "sqlite":
        raise ValueError(
            f"Unsupported database URL scheme '{parsed.scheme}'. Supported schemes: sqlite:///, postgresql://, postgres://."
        )
    if parsed.netloc and parsed.netloc not in ("", "localhost"):
        raise ValueError("Remote host is not supported in sqlite:/// URLs.")
    path = unquote(parsed.path or "")
    if raw.startswith("sqlite:////"):
        return path
    if raw.startswith("sqlite:///"):
        # Relative path after sqlite:///
        return path.lstrip("/") if not path.startswith("//") else path
    if path in ("/:memory:", ":memory:", ""):
        return ":memory:"
    return path


class PostgresCMSStore:
    """Thread-safe PostgreSQL CMS and media-asset store for persistent zero-cost hosting (e.g. Neon)."""

    DEFAULT_CONNECT_RETRY_DELAYS = (0.5, 1.5)

    def __init__(
        self,
        default_committee: list[dict[str, Any]],
        default_posts: list[dict[str, Any]],
        default_forms: list[dict[str, Any]] | None = None,
        *,
        database_url: str,
        connect_fn: Callable[[str], Any] | None = None,
        connect_retry_delays: tuple[float, ...] | None = None,
    ):
        cleaned_url = _normalize_postgres_url(database_url or "")
        if not _is_postgres_database_url(cleaned_url):
            raise ValueError(
                "PostgresCMSStore requires a valid postgresql:// or postgres:// database URL."
            )
        self._lock = threading.RLock()
        self._database_url = cleaned_url
        self._connect_fn = connect_fn
        self._connect_retry_delays = (
            self.DEFAULT_CONNECT_RETRY_DELAYS
            if connect_retry_delays is None
            else tuple(connect_retry_delays)
        )
        self._conn = self._open_connection_with_retry()
        self._initialize_schema_and_seed(
            default_committee,
            default_posts,
            DEFAULT_GOOGLE_FORMS if default_forms is None else default_forms,
        )

    def _open_connection(self) -> Any:
        if self._connect_fn is not None:
            return self._connect_fn(self._database_url)
        try:
            import psycopg
            from psycopg.rows import dict_row
        except ImportError as exc:
            raise RuntimeError(
                "psycopg[binary] is required for PostgreSQL persistence. "
                "Install backend/requirements.txt before using MAHJAR_DATABASE_URL with PostgreSQL."
            ) from exc
        return psycopg.connect(
            self._database_url,
            row_factory=dict_row,
            prepare_threshold=None,
            connect_timeout=15,
            keepalives=1,
            keepalives_idle=30,
            keepalives_interval=10,
            keepalives_count=3,
        )

    def _open_connection_with_retry(self) -> Any:
        delays = self._connect_retry_delays
        for attempt in range(len(delays) + 1):
            try:
                return self._open_connection()
            except Exception as exc:
                if attempt >= len(delays) or not self._is_transient_connection_error(exc, None):
                    raise
                delay = delays[attempt]
                if delay > 0:
                    time.sleep(delay)

    @staticmethod
    def _is_transient_connection_error(exc: Exception, conn: Any) -> bool:
        if conn is not None and (
            getattr(conn, "closed", False) or getattr(conn, "broken", False)
        ):
            return True
        cls_names = {cls.__name__ for cls in type(exc).__mro__}
        if "IntegrityError" in cls_names or "ProgrammingError" in cls_names:
            return False
        if "OperationalError" in cls_names or "InterfaceError" in cls_names:
            return True
        msg = str(exc).lower()
        return any(
            token in msg
            for token in (
                "connection is closed",
                "server closed the connection",
                "terminating connection",
                "connection reset",
                "ssl syscall error",
                "broken pipe",
            )
        )

    def _run_in_tx(self, fn: Callable[[Any], Any]) -> Any:
        with self._lock:
            last_exc: Exception | None = None
            for attempt in range(2):
                conn = self._conn
                try:
                    if conn is None or getattr(conn, "closed", False):
                        conn = self._open_connection_with_retry()
                        self._conn = conn
                    result = fn(conn)
                    if hasattr(conn, "commit"):
                        conn.commit()
                    return result
                except Exception as exc:
                    try:
                        if conn is not None and hasattr(conn, "rollback"):
                            conn.rollback()
                    except Exception:
                        pass
                    if attempt == 0 and self._is_transient_connection_error(exc, conn):
                        last_exc = exc
                        try:
                            if conn is not None:
                                conn.close()
                        except Exception:
                            pass
                        self._conn = None
                        continue
                    raise
            if last_exc is not None:
                raise last_exc

    def close(self) -> None:
        with self._lock:
            if self._conn is not None:
                try:
                    self._conn.close()
                finally:
                    self._conn = None

    @staticmethod
    def _table_columns(conn: Any, table_name: str) -> set[str]:
        cur = conn.execute(f"SELECT * FROM {table_name} LIMIT 0")
        desc = getattr(cur, "description", None) or []
        return {col[0] for col in desc}

    def _initialize_schema_and_seed(
        self,
        default_committee: list[dict[str, Any]],
        default_posts: list[dict[str, Any]],
        default_forms: list[dict[str, Any]],
    ) -> None:
        ddl_statements = (
            """
            CREATE TABLE IF NOT EXISTS metadata (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS sequences (
                collection TEXT PRIMARY KEY,
                next_id INTEGER NOT NULL
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS committee (
                id INTEGER PRIMARY KEY,
                full_name TEXT NOT NULL,
                role TEXT NOT NULL,
                responsibility_summary TEXT NOT NULL DEFAULT '',
                email TEXT NOT NULL DEFAULT '',
                phone TEXT NOT NULL DEFAULT '',
                avatar_url TEXT NOT NULL DEFAULT '',
                display_order INTEGER,
                is_direct_contact BOOLEAN NOT NULL DEFAULT FALSE
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS posts (
                id INTEGER PRIMARY KEY,
                title TEXT NOT NULL,
                summary TEXT NOT NULL,
                category TEXT NOT NULL,
                published_at TEXT NOT NULL DEFAULT '',
                event_date TEXT NOT NULL DEFAULT '',
                image_url TEXT NOT NULL DEFAULT '',
                display_order INTEGER NULL,
                like_count INTEGER NOT NULL DEFAULT 0,
                view_count INTEGER NOT NULL DEFAULT 0
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS post_likes (
                post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
                visitor_id TEXT NOT NULL,
                PRIMARY KEY (post_id, visitor_id)
            )
            """,
            """
            CREATE INDEX IF NOT EXISTS idx_post_likes_visitor_id
                ON post_likes(visitor_id)
            """,
            """
            CREATE TABLE IF NOT EXISTS media_links (
                id INTEGER PRIMARY KEY,
                post_id INTEGER NULL REFERENCES posts(id) ON DELETE CASCADE,
                media_type TEXT NOT NULL,
                provider TEXT NOT NULL,
                canonical_url TEXT NOT NULL,
                embed_url TEXT NOT NULL,
                original_url TEXT NOT NULL DEFAULT '',
                render_mode TEXT NOT NULL DEFAULT 'iframe',
                aspect_width INTEGER NULL,
                aspect_height INTEGER NULL,
                hosted_externally BOOLEAN NOT NULL DEFAULT TRUE,
                title TEXT NOT NULL DEFAULT ''
            )
            """,
            """
            CREATE INDEX IF NOT EXISTS idx_media_links_post_id
                ON media_links(post_id)
            """,
            """
            CREATE TABLE IF NOT EXISTS forms (
                id INTEGER PRIMARY KEY,
                form_type TEXT NOT NULL,
                title TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                canonical_url TEXT NOT NULL,
                embed_url TEXT NOT NULL,
                provider TEXT NOT NULL DEFAULT 'google_forms',
                form_id TEXT NOT NULL DEFAULT '',
                active BOOLEAN NOT NULL DEFAULT TRUE,
                display_order INTEGER
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS media_assets (
                filename TEXT PRIMARY KEY,
                content_type TEXT NOT NULL,
                data BYTEA NOT NULL,
                size_bytes INTEGER NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
            """,
        )

        def _init(conn: Any) -> None:
            for stmt in ddl_statements:
                conn.execute(stmt)

            committee_cols = self._table_columns(conn, "committee")
            if "is_direct_contact" not in committee_cols:
                conn.execute(
                    "ALTER TABLE committee ADD COLUMN "
                    "is_direct_contact BOOLEAN NOT NULL DEFAULT FALSE"
                )
                conn.execute(
                    "UPDATE committee SET is_direct_contact = TRUE WHERE full_name = %s",
                    ("طه علي اغباريه",),
                )

            media_cols = self._table_columns(conn, "media_links")
            if "render_mode" not in media_cols:
                conn.execute(
                    "ALTER TABLE media_links ADD COLUMN "
                    "render_mode TEXT NOT NULL DEFAULT 'iframe'"
                )
            if "aspect_width" not in media_cols:
                conn.execute(
                    "ALTER TABLE media_links ADD COLUMN aspect_width INTEGER NULL"
                )
            if "aspect_height" not in media_cols:
                conn.execute(
                    "ALTER TABLE media_links ADD COLUMN aspect_height INTEGER NULL"
                )

            post_cols = self._table_columns(conn, "posts")
            if "display_order" not in post_cols:
                conn.execute(
                    "ALTER TABLE posts ADD COLUMN display_order INTEGER NULL"
                )
            if "like_count" not in post_cols:
                conn.execute(
                    "ALTER TABLE posts ADD COLUMN like_count INTEGER NOT NULL DEFAULT 0"
                )
            if "view_count" not in post_cols:
                conn.execute(
                    "ALTER TABLE posts ADD COLUMN view_count INTEGER NOT NULL DEFAULT 0"
                )

            row = conn.execute(
                "SELECT value FROM metadata WHERE key = 'seeded'"
            ).fetchone()
            if row is not None:
                return

            temp_seed = CMSStore(
                default_committee,
                default_posts,
                default_forms,
                data_file=None,
            ).export_snapshot()
            self._write_snapshot_unlocked(conn, temp_seed)

        self._run_in_tx(_init)

    def _write_snapshot_unlocked(self, conn: Any, snapshot: dict[str, Any]) -> None:
        conn.execute("DELETE FROM post_likes")
        conn.execute("DELETE FROM media_links")
        conn.execute("DELETE FROM posts")
        conn.execute("DELETE FROM committee")
        conn.execute("DELETE FROM forms")
        conn.execute("DELETE FROM sequences")

        committee = snapshot.get("committee", [])
        for member in committee:
            conn.execute(
                """
                INSERT INTO committee (
                    id, full_name, role, responsibility_summary,
                    email, phone, avatar_url, display_order, is_direct_contact
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    int(member["id"]),
                    member.get("fullName", ""),
                    member.get("role", ""),
                    member.get("responsibilitySummary", ""),
                    member.get("email", ""),
                    member.get("phone", ""),
                    member.get("avatarUrl", ""),
                    member.get("displayOrder"),
                    bool(member.get("isDirectContact")),
                ),
            )

        posts = snapshot.get("posts", [])
        for post in posts:
            conn.execute(
                """
                INSERT INTO posts (
                    id, title, summary, category, published_at, event_date, image_url,
                    display_order, like_count, view_count
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    int(post["id"]),
                    post.get("title", ""),
                    post.get("summary", ""),
                    post.get("category", "general"),
                    post.get("publishedAt", ""),
                    post.get("eventDate", ""),
                    post.get("imageUrl", ""),
                    post.get("displayOrder"),
                    max(0, int(post.get("likeCount", post.get("like_count", 0)) or 0)),
                    max(0, int(post.get("viewCount", post.get("view_count", 0)) or 0)),
                ),
            )

        raw_post_likes = snapshot.get("post_likes", {})
        if isinstance(raw_post_likes, dict):
            valid_post_ids = {int(p["id"]) for p in posts}
            for pid_key, visitors in raw_post_likes.items():
                if not str(pid_key).isdigit() or not isinstance(visitors, list):
                    continue
                pid_int = int(pid_key)
                if pid_int not in valid_post_ids:
                    continue
                for vid in visitors:
                    if isinstance(vid, str) and vid:
                        conn.execute(
                            """
                            INSERT INTO post_likes (post_id, visitor_id)
                            VALUES (%s, %s)
                            ON CONFLICT (post_id, visitor_id) DO NOTHING
                            """,
                            (pid_int, vid),
                        )

        media_links = snapshot.get("media_links", [])
        for link in media_links:
            conn.execute(
                """
                INSERT INTO media_links (
                    id, post_id, media_type, provider, canonical_url,
                    embed_url, original_url, render_mode, aspect_width, aspect_height,
                    hosted_externally, title
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    int(link["id"]),
                    link.get("postId"),
                    link.get("mediaType", "video"),
                    link.get("provider", ""),
                    link.get("canonicalUrl", ""),
                    link.get("embedUrl", ""),
                    link.get("originalUrl", ""),
                    link.get("renderMode", "iframe"),
                    link.get("aspectWidth"),
                    link.get("aspectHeight"),
                    bool(link.get("hostedExternally", True)),
                    link.get("title", ""),
                ),
            )

        forms = snapshot.get("forms", [])
        for form in forms:
            conn.execute(
                """
                INSERT INTO forms (
                    id, form_type, title, description, canonical_url,
                    embed_url, provider, form_id, active, display_order
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    int(form["id"]),
                    form.get("formType", "feedback"),
                    form.get("title", ""),
                    form.get("description", ""),
                    form.get("canonicalUrl", ""),
                    form.get("embedUrl", ""),
                    form.get("provider", "google_forms"),
                    form.get("formId", ""),
                    bool(form.get("active", True)),
                    form.get("displayOrder"),
                ),
            )

        next_ids = snapshot.get("next_ids", {})
        defaults = {
            "committee": max((int(r["id"]) for r in committee), default=0) + 1,
            "posts": max((int(r["id"]) for r in posts), default=0) + 1,
            "media_links": max((int(r["id"]) for r in media_links), default=0) + 1,
            "forms": max((int(r["id"]) for r in forms), default=0) + 1,
        }
        for collection, fallback in defaults.items():
            next_val = int(next_ids.get(collection) or fallback)
            conn.execute(
                "INSERT INTO sequences (collection, next_id) VALUES (%s, %s)",
                (collection, max(next_val, fallback)),
            )

        conn.execute(
            """
            INSERT INTO metadata (key, value) VALUES ('seeded', '1')
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
            """
        )

    @staticmethod
    def _allocate_id(conn: Any, collection: str) -> int:
        row = conn.execute(
            "SELECT next_id FROM sequences WHERE collection = %s",
            (collection,),
        ).fetchone()
        if row is None:
            conn.execute(
                "INSERT INTO sequences (collection, next_id) VALUES (%s, %s)",
                (collection, 2),
            )
            return 1
        allocated = int(row["next_id"])
        conn.execute(
            "UPDATE sequences SET next_id = %s WHERE collection = %s",
            (allocated + 1, collection),
        )
        return allocated

    def _replace_post_media_links_unlocked(
        self, conn: Any, post_id: int, links: list[dict[str, Any]]
    ) -> None:
        conn.execute("DELETE FROM media_links WHERE post_id = %s", (post_id,))
        for link in links:
            link_id = self._allocate_id(conn, "media_links")
            conn.execute(
                """
                INSERT INTO media_links (
                    id, post_id, media_type, provider, canonical_url,
                    embed_url, original_url, render_mode, aspect_width, aspect_height,
                    hosted_externally, title
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    link_id,
                    post_id,
                    link.get("mediaType", "video"),
                    link.get("provider", ""),
                    link.get("canonicalUrl", ""),
                    link.get("embedUrl", ""),
                    link.get("originalUrl", ""),
                    link.get("renderMode", "iframe"),
                    link.get("aspectWidth"),
                    link.get("aspectHeight"),
                    bool(link.get("hostedExternally", True)),
                    link.get("title", ""),
                ),
            )

    def _hydrate_post_unlocked(self, conn: Any, post_row: Any) -> dict[str, Any]:
        link_rows = conn.execute(
            "SELECT * FROM media_links WHERE post_id = %s ORDER BY id ASC",
            (post_row["id"],),
        ).fetchall()
        links = [SQLiteCMSStore._row_to_media_link(r) for r in link_rows]
        return SQLiteCMSStore._row_to_post(post_row, links)

    # --- Committee CRUD ---

    def list_committee(self) -> list[dict[str, Any]]:
        def _op(conn: Any) -> list[dict[str, Any]]:
            rows = conn.execute("SELECT * FROM committee ORDER BY id ASC").fetchall()
            return [SQLiteCMSStore._row_to_committee(r) for r in rows]

        return self._run_in_tx(_op)

    def get_committee_member(self, member_id: int) -> dict[str, Any] | None:
        def _op(conn: Any) -> dict[str, Any] | None:
            row = conn.execute(
                "SELECT * FROM committee WHERE id = %s", (member_id,)
            ).fetchone()
            return SQLiteCMSStore._row_to_committee(row) if row is not None else None

        return self._run_in_tx(_op)

    def create_committee_member(self, record: dict[str, Any]) -> dict[str, Any]:
        def _op(conn: Any) -> dict[str, Any]:
            display_order = record.get("displayOrder")
            if display_order is None:
                row = conn.execute(
                    "SELECT MAX(display_order) AS max_order, COUNT(*) AS cnt FROM committee"
                ).fetchone()
                max_order = int(row["max_order"] or 0) if row is not None else 0
                cnt = int(row["cnt"] or 0) if row is not None else 0
                display_order = max(max_order, cnt) + 1
            member_id = self._allocate_id(conn, "committee")
            conn.execute(
                """
                INSERT INTO committee (
                    id, full_name, role, responsibility_summary,
                    email, phone, avatar_url, display_order, is_direct_contact
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    member_id,
                    record.get("fullName", ""),
                    record.get("role", ""),
                    record.get("responsibilitySummary", ""),
                    record.get("email", ""),
                    record.get("phone", ""),
                    record.get("avatarUrl", ""),
                    display_order,
                    bool(record.get("isDirectContact")),
                ),
            )
            created = conn.execute(
                "SELECT * FROM committee WHERE id = %s", (member_id,)
            ).fetchone()
            return SQLiteCMSStore._row_to_committee(created)

        return self._run_in_tx(_op)

    def update_committee_member(
        self, member_id: int, updates: dict[str, Any]
    ) -> dict[str, Any] | None:
        def _op(conn: Any) -> dict[str, Any] | None:
            row = conn.execute(
                "SELECT * FROM committee WHERE id = %s", (member_id,)
            ).fetchone()
            if row is None:
                return None
            existing = SQLiteCMSStore._row_to_committee(row)
            merged = {**existing, **copy.deepcopy(updates)}
            conn.execute(
                """
                UPDATE committee
                SET full_name = %s, role = %s, responsibility_summary = %s,
                    email = %s, phone = %s, avatar_url = %s, display_order = %s,
                    is_direct_contact = %s
                WHERE id = %s
                """,
                (
                    merged.get("fullName", ""),
                    merged.get("role", ""),
                    merged.get("responsibilitySummary", ""),
                    merged.get("email", ""),
                    merged.get("phone", ""),
                    merged.get("avatarUrl", ""),
                    merged.get("displayOrder"),
                    bool(merged.get("isDirectContact")),
                    member_id,
                ),
            )
            updated = conn.execute(
                "SELECT * FROM committee WHERE id = %s", (member_id,)
            ).fetchone()
            return SQLiteCMSStore._row_to_committee(updated)

        return self._run_in_tx(_op)

    def delete_committee_member(self, member_id: int) -> bool:
        def _op(conn: Any) -> bool:
            cur = conn.execute("DELETE FROM committee WHERE id = %s", (member_id,))
            return cur.rowcount > 0

        return self._run_in_tx(_op)

    def reorder_committee(self, ordered_ids: list[int]) -> list[dict[str, Any]] | None:
        def _op(conn: Any) -> list[dict[str, Any]] | None:
            existing_rows = conn.execute(
                "SELECT id FROM committee ORDER BY COALESCE(display_order, 9999) ASC, id ASC"
            ).fetchall()
            existing_ids = [int(row["id"]) for row in existing_rows]
            existing_set = set(existing_ids)
            for mid in ordered_ids:
                if int(mid) not in existing_set:
                    return None
            normalized_ids = [int(mid) for mid in ordered_ids]
            seen = set(normalized_ids)
            full_ids = normalized_ids + [
                mid for mid in existing_ids if mid not in seen
            ]
            for order_idx, mid in enumerate(full_ids, start=1):
                conn.execute(
                    "UPDATE committee SET display_order = %s WHERE id = %s",
                    (order_idx, mid),
                )
            rows = conn.execute("SELECT * FROM committee ORDER BY id ASC").fetchall()
            return [SQLiteCMSStore._row_to_committee(r) for r in rows]

        return self._run_in_tx(_op)

    # --- Posts CRUD ---

    def list_posts(self) -> list[dict[str, Any]]:
        def _op(conn: Any) -> list[dict[str, Any]]:
            post_rows = conn.execute("SELECT * FROM posts ORDER BY id ASC").fetchall()
            link_rows = conn.execute(
                "SELECT * FROM media_links WHERE post_id IS NOT NULL ORDER BY id ASC"
            ).fetchall()
            links_by_post: dict[int, list[dict[str, Any]]] = {}
            for link_row in link_rows:
                pid = int(link_row["post_id"])
                links_by_post.setdefault(pid, []).append(
                    SQLiteCMSStore._row_to_media_link(link_row)
                )
            return [
                SQLiteCMSStore._row_to_post(
                    row, links_by_post.get(int(row["id"]), [])
                )
                for row in post_rows
            ]

        return self._run_in_tx(_op)

    def get_post(self, post_id: int) -> dict[str, Any] | None:
        def _op(conn: Any) -> dict[str, Any] | None:
            row = conn.execute(
                "SELECT * FROM posts WHERE id = %s", (post_id,)
            ).fetchone()
            if row is None:
                return None
            return self._hydrate_post_unlocked(conn, row)

        return self._run_in_tx(_op)

    def create_post(
        self, record: dict[str, Any], media_links: list[dict[str, Any]] | None = None
    ) -> dict[str, Any]:
        def _op(conn: Any) -> dict[str, Any]:
            display_order = record.get("displayOrder")
            if display_order is None:
                has_ordered = conn.execute(
                    "SELECT 1 FROM posts WHERE display_order IS NOT NULL LIMIT 1"
                ).fetchone()
                if has_ordered is not None:
                    conn.execute(
                        "UPDATE posts SET display_order = display_order + 1 WHERE display_order IS NOT NULL"
                    )
                    display_order = 1
            post_id = self._allocate_id(conn, "posts")
            conn.execute(
                """
                INSERT INTO posts (
                    id, title, summary, category, published_at, event_date, image_url,
                    display_order, like_count, view_count
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    post_id,
                    record.get("title", ""),
                    record.get("summary", ""),
                    record.get("category", "general"),
                    record.get("publishedAt", ""),
                    record.get("eventDate", ""),
                    record.get("imageUrl", ""),
                    display_order,
                    max(0, int(record.get("likeCount", 0) or 0)),
                    max(0, int(record.get("viewCount", 0) or 0)),
                ),
            )
            if media_links:
                self._replace_post_media_links_unlocked(conn, post_id, media_links)
            created = conn.execute(
                "SELECT * FROM posts WHERE id = %s", (post_id,)
            ).fetchone()
            return self._hydrate_post_unlocked(conn, created)

        return self._run_in_tx(_op)

    def update_post(
        self,
        post_id: int,
        updates: dict[str, Any],
        media_links: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any] | None:
        def _op(conn: Any) -> dict[str, Any] | None:
            row = conn.execute(
                "SELECT * FROM posts WHERE id = %s", (post_id,)
            ).fetchone()
            if row is None:
                return None
            existing = self._hydrate_post_unlocked(conn, row)
            clean_updates = copy.deepcopy(updates)
            clean_updates.pop("mediaLinks", None)
            merged = {**existing, **clean_updates}
            conn.execute(
                """
                UPDATE posts
                SET title = %s, summary = %s, category = %s,
                    published_at = %s, event_date = %s, image_url = %s, display_order = %s
                WHERE id = %s
                """,
                (
                    merged.get("title", ""),
                    merged.get("summary", ""),
                    merged.get("category", "general"),
                    merged.get("publishedAt", ""),
                    merged.get("eventDate", ""),
                    merged.get("imageUrl", ""),
                    merged.get("displayOrder"),
                    post_id,
                ),
            )
            if media_links is not None:
                self._replace_post_media_links_unlocked(conn, post_id, media_links)
            updated = conn.execute(
                "SELECT * FROM posts WHERE id = %s", (post_id,)
            ).fetchone()
            return self._hydrate_post_unlocked(conn, updated)

        return self._run_in_tx(_op)

    def delete_post(self, post_id: int) -> bool:
        def _op(conn: Any) -> bool:
            conn.execute("DELETE FROM post_likes WHERE post_id = %s", (post_id,))
            cur = conn.execute("DELETE FROM posts WHERE id = %s", (post_id,))
            return cur.rowcount > 0

        return self._run_in_tx(_op)

    def set_post_like(
        self, post_id: int, visitor_id: str, action: str = "toggle"
    ) -> dict[str, Any] | None:
        def _op(conn: Any) -> dict[str, Any] | None:
            post_row = conn.execute(
                "SELECT like_count FROM posts WHERE id = %s", (post_id,)
            ).fetchone()
            if post_row is None:
                return None
            current_count = max(0, int(post_row["like_count"] or 0))
            existing_like = conn.execute(
                "SELECT 1 FROM post_likes WHERE post_id = %s AND visitor_id = %s",
                (post_id, visitor_id),
            ).fetchone()
            already_liked = existing_like is not None
            should_like = (not already_liked) if action == "toggle" else (action == "like")

            if should_like and not already_liked:
                conn.execute(
                    "INSERT INTO post_likes (post_id, visitor_id) VALUES (%s, %s)",
                    (post_id, visitor_id),
                )
                current_count += 1
                conn.execute(
                    "UPDATE posts SET like_count = %s WHERE id = %s",
                    (current_count, post_id),
                )
            elif not should_like and already_liked:
                conn.execute(
                    "DELETE FROM post_likes WHERE post_id = %s AND visitor_id = %s",
                    (post_id, visitor_id),
                )
                current_count = max(0, current_count - 1)
                conn.execute(
                    "UPDATE posts SET like_count = %s WHERE id = %s",
                    (current_count, post_id),
                )

            return {
                "postId": post_id,
                "liked": should_like,
                "likeCount": current_count,
            }

        return self._run_in_tx(_op)

    def get_post_likes_summary(self, visitor_id: str | None = None) -> dict[str, Any]:
        def _op(conn: Any) -> dict[str, Any]:
            post_rows = conn.execute(
                "SELECT id, like_count FROM posts ORDER BY id ASC"
            ).fetchall()
            likes = {
                str(row["id"]): max(0, int(row["like_count"] or 0))
                for row in post_rows
            }
            liked_post_ids: list[int] = []
            if visitor_id:
                like_rows = conn.execute(
                    "SELECT post_id FROM post_likes WHERE visitor_id = %s ORDER BY post_id ASC",
                    (visitor_id,),
                ).fetchall()
                liked_post_ids = [int(r["post_id"]) for r in like_rows]
            return {"likes": likes, "likedPostIds": liked_post_ids}

        return self._run_in_tx(_op)

    def increment_post_view(self, post_id: int) -> int | None:
        def _op(conn: Any) -> int | None:
            cur = conn.execute(
                "UPDATE posts SET view_count = view_count + 1 WHERE id = %s",
                (post_id,),
            )
            if cur.rowcount == 0:
                return None
            row = conn.execute(
                "SELECT view_count FROM posts WHERE id = %s", (post_id,)
            ).fetchone()
            return max(0, int(row["view_count"] or 0)) if row is not None else None

        return self._run_in_tx(_op)

    def reorder_posts(self, ordered_ids: list[int]) -> list[dict[str, Any]] | None:
        def _op(conn: Any) -> list[dict[str, Any]] | None:
            existing_rows = conn.execute(
                "SELECT id FROM posts ORDER BY id ASC"
            ).fetchall()
            existing_ids = [int(row["id"]) for row in existing_rows]
            existing_set = set(existing_ids)
            for pid in ordered_ids:
                if int(pid) not in existing_set:
                    return None
            normalized_ids = [int(pid) for pid in ordered_ids]
            seen = set(normalized_ids)
            full_ids = normalized_ids + [
                pid for pid in existing_ids if pid not in seen
            ]
            for order_idx, pid in enumerate(full_ids, start=1):
                conn.execute(
                    "UPDATE posts SET display_order = %s WHERE id = %s",
                    (order_idx, pid),
                )
            post_rows = conn.execute("SELECT * FROM posts ORDER BY id ASC").fetchall()
            link_rows = conn.execute(
                "SELECT * FROM media_links WHERE post_id IS NOT NULL ORDER BY id ASC"
            ).fetchall()
            links_by_post: dict[int, list[dict[str, Any]]] = {}
            for link_row in link_rows:
                pid = int(link_row["post_id"])
                links_by_post.setdefault(pid, []).append(
                    SQLiteCMSStore._row_to_media_link(link_row)
                )
            return [
                SQLiteCMSStore._row_to_post(
                    row, links_by_post.get(int(row["id"]), [])
                )
                for row in post_rows
            ]

        return self._run_in_tx(_op)

    # --- Media Links CRUD ---

    def list_media_links(self, post_id: int | None = None) -> list[dict[str, Any]]:
        def _op(conn: Any) -> list[dict[str, Any]]:
            if post_id is None:
                rows = conn.execute(
                    "SELECT * FROM media_links ORDER BY id ASC"
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM media_links WHERE post_id = %s ORDER BY id ASC",
                    (post_id,),
                ).fetchall()
            return [SQLiteCMSStore._row_to_media_link(r) for r in rows]

        return self._run_in_tx(_op)

    def get_media_link(self, link_id: int) -> dict[str, Any] | None:
        def _op(conn: Any) -> dict[str, Any] | None:
            row = conn.execute(
                "SELECT * FROM media_links WHERE id = %s", (link_id,)
            ).fetchone()
            return SQLiteCMSStore._row_to_media_link(row) if row is not None else None

        return self._run_in_tx(_op)

    def create_media_link(self, record: dict[str, Any]) -> dict[str, Any]:
        def _op(conn: Any) -> dict[str, Any]:
            link_id = self._allocate_id(conn, "media_links")
            conn.execute(
                """
                INSERT INTO media_links (
                    id, post_id, media_type, provider, canonical_url,
                    embed_url, original_url, render_mode, aspect_width, aspect_height,
                    hosted_externally, title
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    link_id,
                    record.get("postId"),
                    record.get("mediaType", "video"),
                    record.get("provider", ""),
                    record.get("canonicalUrl", ""),
                    record.get("embedUrl", ""),
                    record.get("originalUrl", ""),
                    record.get("renderMode", "iframe"),
                    record.get("aspectWidth"),
                    record.get("aspectHeight"),
                    bool(record.get("hostedExternally", True)),
                    record.get("title", ""),
                ),
            )
            created = conn.execute(
                "SELECT * FROM media_links WHERE id = %s", (link_id,)
            ).fetchone()
            return SQLiteCMSStore._row_to_media_link(created)

        return self._run_in_tx(_op)

    def update_media_link(
        self, link_id: int, updates: dict[str, Any]
    ) -> dict[str, Any] | None:
        def _op(conn: Any) -> dict[str, Any] | None:
            row = conn.execute(
                "SELECT * FROM media_links WHERE id = %s", (link_id,)
            ).fetchone()
            if row is None:
                return None
            existing = SQLiteCMSStore._row_to_media_link(row)
            merged = {**existing, **copy.deepcopy(updates)}
            conn.execute(
                """
                UPDATE media_links
                SET post_id = %s, media_type = %s, provider = %s, canonical_url = %s,
                    embed_url = %s, original_url = %s, render_mode = %s,
                    aspect_width = %s, aspect_height = %s,
                    hosted_externally = %s, title = %s
                WHERE id = %s
                """,
                (
                    merged.get("postId"),
                    merged.get("mediaType", "video"),
                    merged.get("provider", ""),
                    merged.get("canonicalUrl", ""),
                    merged.get("embedUrl", ""),
                    merged.get("originalUrl", ""),
                    merged.get("renderMode", "iframe"),
                    merged.get("aspectWidth"),
                    merged.get("aspectHeight"),
                    bool(merged.get("hostedExternally", True)),
                    merged.get("title", ""),
                    link_id,
                ),
            )
            updated = conn.execute(
                "SELECT * FROM media_links WHERE id = %s", (link_id,)
            ).fetchone()
            return SQLiteCMSStore._row_to_media_link(updated)

        return self._run_in_tx(_op)

    def delete_media_link(self, link_id: int) -> bool:
        def _op(conn: Any) -> bool:
            cur = conn.execute("DELETE FROM media_links WHERE id = %s", (link_id,))
            return cur.rowcount > 0

        return self._run_in_tx(_op)

    # --- Google Forms CRUD ---

    def list_forms(self) -> list[dict[str, Any]]:
        def _op(conn: Any) -> list[dict[str, Any]]:
            rows = conn.execute(
                """
                SELECT * FROM forms
                ORDER BY COALESCE(display_order, 9999) ASC, id ASC
                """
            ).fetchall()
            return [SQLiteCMSStore._row_to_form(r) for r in rows]

        return self._run_in_tx(_op)

    def get_form(self, form_id: int) -> dict[str, Any] | None:
        def _op(conn: Any) -> dict[str, Any] | None:
            row = conn.execute(
                "SELECT * FROM forms WHERE id = %s", (form_id,)
            ).fetchone()
            return SQLiteCMSStore._row_to_form(row) if row is not None else None

        return self._run_in_tx(_op)

    def create_form(self, record: dict[str, Any]) -> dict[str, Any]:
        def _op(conn: Any) -> dict[str, Any]:
            display_order = record.get("displayOrder")
            if display_order is None:
                conn.execute(
                    "UPDATE forms SET display_order = display_order + 1 WHERE display_order IS NOT NULL"
                )
                display_order = 1
            form_id = self._allocate_id(conn, "forms")
            conn.execute(
                """
                INSERT INTO forms (
                    id, form_type, title, description, canonical_url,
                    embed_url, provider, form_id, active, display_order
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    form_id,
                    record.get("formType", "feedback"),
                    record.get("title", ""),
                    record.get("description", ""),
                    record.get("canonicalUrl", ""),
                    record.get("embedUrl", ""),
                    record.get("provider", "google_forms"),
                    record.get("formId", ""),
                    bool(record.get("active", True)),
                    display_order,
                ),
            )
            created = conn.execute(
                "SELECT * FROM forms WHERE id = %s", (form_id,)
            ).fetchone()
            return SQLiteCMSStore._row_to_form(created)

        return self._run_in_tx(_op)

    def update_form(
        self, form_id: int, updates: dict[str, Any]
    ) -> dict[str, Any] | None:
        def _op(conn: Any) -> dict[str, Any] | None:
            row = conn.execute(
                "SELECT * FROM forms WHERE id = %s", (form_id,)
            ).fetchone()
            if row is None:
                return None
            existing = SQLiteCMSStore._row_to_form(row)
            merged = {**existing, **copy.deepcopy(updates)}
            conn.execute(
                """
                UPDATE forms
                SET form_type = %s, title = %s, description = %s, canonical_url = %s,
                    embed_url = %s, provider = %s, form_id = %s, active = %s, display_order = %s
                WHERE id = %s
                """,
                (
                    merged.get("formType", "feedback"),
                    merged.get("title", ""),
                    merged.get("description", ""),
                    merged.get("canonicalUrl", ""),
                    merged.get("embedUrl", ""),
                    merged.get("provider", "google_forms"),
                    merged.get("formId", ""),
                    bool(merged.get("active", True)),
                    merged.get("displayOrder"),
                    form_id,
                ),
            )
            updated = conn.execute(
                "SELECT * FROM forms WHERE id = %s", (form_id,)
            ).fetchone()
            return SQLiteCMSStore._row_to_form(updated)

        return self._run_in_tx(_op)

    def delete_form(self, form_id: int) -> bool:
        def _op(conn: Any) -> bool:
            cur = conn.execute("DELETE FROM forms WHERE id = %s", (form_id,))
            return cur.rowcount > 0

        return self._run_in_tx(_op)

    def reorder_forms(self, ordered_ids: list[int]) -> list[dict[str, Any]] | None:
        def _op(conn: Any) -> list[dict[str, Any]] | None:
            existing_rows = conn.execute(
                "SELECT id FROM forms ORDER BY COALESCE(display_order, 9999) ASC, id ASC"
            ).fetchall()
            existing_ids = [int(row["id"]) for row in existing_rows]
            existing_set = set(existing_ids)
            for fid in ordered_ids:
                if int(fid) not in existing_set:
                    return None
            normalized_ids = [int(fid) for fid in ordered_ids]
            seen = set(normalized_ids)
            full_ids = normalized_ids + [
                fid for fid in existing_ids if fid not in seen
            ]
            for order_idx, fid in enumerate(full_ids, start=1):
                conn.execute(
                    "UPDATE forms SET display_order = %s WHERE id = %s",
                    (order_idx, fid),
                )
            rows = conn.execute(
                "SELECT * FROM forms ORDER BY COALESCE(display_order, 9999) ASC, id ASC"
            ).fetchall()
            return [SQLiteCMSStore._row_to_form(r) for r in rows]

        return self._run_in_tx(_op)

    # --- Persistent Media Asset Storage (PostgreSQL BYTEA) ---

    def save_media_asset(
        self,
        filename: str,
        content_type: str,
        data: bytes,
        *,
        max_storage_bytes: int | None = None,
    ) -> dict[str, Any]:
        if not isinstance(filename, str) or not SAFE_ASSET_FILENAME_RE.match(filename):
            raise MediaValidationError(
                "Generated asset filename failed safety validation.",
                status_code=400,
                code="INVALID_FILENAME",
            )
        payload = bytes(data)
        size_bytes = len(payload)

        def _op(conn: Any) -> dict[str, Any]:
            if max_storage_bytes is not None and max_storage_bytes > 0:
                used_row = conn.execute(
                    "SELECT COALESCE(SUM(size_bytes), 0) AS used_bytes FROM media_assets WHERE filename <> %s",
                    (filename,),
                ).fetchone()
                existing_bytes = int(used_row["used_bytes"] or 0) if used_row else 0
                if existing_bytes + size_bytes > int(max_storage_bytes):
                    raise MediaValidationError(
                        "Media storage quota exceeded for free-tier hosting.",
                        status_code=507,
                        code="STORAGE_QUOTA_EXCEEDED",
                    )

            conn.execute(
                """
                INSERT INTO media_assets (filename, content_type, data, size_bytes)
                VALUES (%s, %s, %s, %s)
                ON CONFLICT (filename) DO UPDATE
                SET content_type = EXCLUDED.content_type,
                    data = EXCLUDED.data,
                    size_bytes = EXCLUDED.size_bytes
                """,
                (filename, str(content_type), payload, size_bytes),
            )
            return {"filename": filename, "sizeBytes": size_bytes}

        return self._run_in_tx(_op)

    def get_media_asset(self, filename: str) -> tuple[bytes, str] | None:
        if not isinstance(filename, str) or not SAFE_ASSET_FILENAME_RE.match(filename):
            return None

        def _op(conn: Any) -> tuple[bytes, str] | None:
            row = conn.execute(
                "SELECT data, content_type FROM media_assets WHERE filename = %s",
                (filename,),
            ).fetchone()
            if row is None:
                return None
            return bytes(row["data"]), str(row["content_type"])

        return self._run_in_tx(_op)

    def inspect_media_storage(self) -> dict[str, Any]:
        def _op(conn: Any) -> dict[str, Any]:
            row = conn.execute(
                "SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS used_bytes FROM media_assets"
            ).fetchone()
            return {
                "assetCount": int(row["cnt"] or 0) if row is not None else 0,
                "usedBytes": int(row["used_bytes"] or 0) if row is not None else 0,
                "disallowedFiles": 0,
            }

        return self._run_in_tx(_op)

    def export_snapshot(self) -> dict[str, Any]:
        """Return a deep-copied JSON-compatible snapshot of all collections and sequence counters."""
        def _op(conn: Any) -> dict[str, Any]:
            committee_rows = conn.execute("SELECT * FROM committee ORDER BY id ASC").fetchall()
            post_rows = conn.execute("SELECT * FROM posts ORDER BY id ASC").fetchall()
            link_rows = conn.execute("SELECT * FROM media_links ORDER BY id ASC").fetchall()
            form_rows = conn.execute(
                "SELECT * FROM forms ORDER BY COALESCE(display_order, 9999) ASC, id ASC"
            ).fetchall()
            seq_rows = conn.execute("SELECT collection, next_id FROM sequences").fetchall()
            like_rows = conn.execute(
                "SELECT post_id, visitor_id FROM post_likes ORDER BY post_id ASC, visitor_id ASC"
            ).fetchall()
            post_likes: dict[str, list[str]] = {}
            for row in like_rows:
                post_likes.setdefault(str(row["post_id"]), []).append(row["visitor_id"])
            return {
                "committee": [SQLiteCMSStore._row_to_committee(r) for r in committee_rows],
                "posts": [SQLiteCMSStore._row_to_post(r, []) for r in post_rows],
                "post_likes": post_likes,
                "media_links": [SQLiteCMSStore._row_to_media_link(r) for r in link_rows],
                "forms": [SQLiteCMSStore._row_to_form(r) for r in form_rows],
                "next_ids": {row["collection"]: int(row["next_id"]) for row in seq_rows},
            }

        return self._run_in_tx(_op)

    def storage_info(self) -> dict[str, Any]:
        """Return non-secret storage diagnostics for health/readiness reporting."""
        def _op(conn: Any) -> dict[str, Any]:
            counts = {
                "committee": int(conn.execute("SELECT COUNT(*) AS cnt FROM committee").fetchone()["cnt"]),
                "posts": int(conn.execute("SELECT COUNT(*) AS cnt FROM posts").fetchone()["cnt"]),
                "mediaLinks": int(conn.execute("SELECT COUNT(*) AS cnt FROM media_links").fetchone()["cnt"]),
                "forms": int(conn.execute("SELECT COUNT(*) AS cnt FROM forms").fetchone()["cnt"]),
            }
            size_bytes = 0
            conn.execute("SAVEPOINT sp_pg_size")
            try:
                size_row = conn.execute(
                    "SELECT pg_database_size(current_database()) AS db_size"
                ).fetchone()
                size_bytes = int(size_row["db_size"] or 0) if size_row is not None else 0
                conn.execute("RELEASE SAVEPOINT sp_pg_size")
            except Exception:
                conn.execute("ROLLBACK TO SAVEPOINT sp_pg_size")
                conn.execute("RELEASE SAVEPOINT sp_pg_size")
                media_row = conn.execute(
                    "SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM media_assets"
                ).fetchone()
                size_bytes = int(media_row["total_bytes"] or 0) if media_row is not None else 0

            return {
                "backend": "postgres",
                "persisted": True,
                "sizeBytes": int(size_bytes),
                "counts": counts,
            }

        return self._run_in_tx(_op)


def create_cms_store(
    default_committee: list[dict[str, Any]],
    default_posts: list[dict[str, Any]],
    default_forms: list[dict[str, Any]] | None = None,
    *,
    data_file: str | Path | None = None,
    storage_backend: str = "auto",
    database_url: str | None = None,
    connect_fn: Callable[[str], Any] | None = None,
) -> CMSStore | SQLiteCMSStore | PostgresCMSStore:
    """Instantiate CMSStore (JSON), SQLiteCMSStore, or PostgresCMSStore based on config."""
    backend = (storage_backend or "auto").strip().lower()
    if backend == "postgresql":
        backend = "postgres"
    if backend not in ("auto", "json", "sqlite", "postgres"):
        raise ValueError(
            f"Unsupported storage backend '{storage_backend}'. Allowed: auto, json, sqlite, postgres."
        )

    cleaned_url = (database_url or "").strip()
    if cleaned_url:
        if _is_postgres_database_url(cleaned_url):
            if backend in ("json", "sqlite"):
                raise ValueError(
                    f"Cannot use PostgreSQL DATABASE_URL with storage_backend='{backend}'."
                )
            return PostgresCMSStore(
                default_committee,
                default_posts,
                default_forms,
                database_url=cleaned_url,
                connect_fn=connect_fn,
            )

        sqlite_target = _parse_sqlite_database_url(cleaned_url)
        if backend in ("json", "postgres"):
            raise ValueError(
                f"Cannot use sqlite DATABASE_URL with storage_backend='{backend}'."
            )
        return SQLiteCMSStore(
            default_committee,
            default_posts,
            default_forms,
            db_path=sqlite_target,
        )

    if backend == "postgres":
        raise ValueError(
            "storage_backend='postgres' requires a valid postgresql:// or postgres:// DATABASE_URL."
        )

    if backend == "sqlite":
        target: str | Path = data_file if data_file else ":memory:"
        return SQLiteCMSStore(
            default_committee,
            default_posts,
            default_forms,
            db_path=target,
        )

    if backend == "auto" and data_file is not None:
        ext = Path(str(data_file)).suffix.lower()
        if ext in (".db", ".sqlite", ".sqlite3"):
            return SQLiteCMSStore(
                default_committee,
                default_posts,
                default_forms,
                db_path=data_file,
            )

    return CMSStore(
        default_committee,
        default_posts,
        default_forms,
        data_file=data_file,
    )


def migrate_local_to_postgres(
    source_path: str | Path,
    database_url: str,
    *,
    uploads_dir: str | Path | None = None,
    connect_fn: Callable[[str], Any] | None = None,
) -> dict[str, int]:
    """Migrate a local JSON/SQLite CMS store and optional WebP/JPEG uploads into PostgreSQL."""
    src = Path(source_path)
    if not src.is_file():
        raise FileNotFoundError(f"Local CMS store file not found: {src}")

    if src.suffix.lower() in (".db", ".sqlite", ".sqlite3"):
        local_store: CMSStore | SQLiteCMSStore = SQLiteCMSStore(
            [], [], [], db_path=src
        )
        try:
            snapshot = local_store.export_snapshot()
        finally:
            local_store.close()
    else:
        local_store = CMSStore([], [], [], data_file=src)
        snapshot = local_store.export_snapshot()

    pg_store = PostgresCMSStore(
        [],
        [],
        [],
        database_url=database_url,
        connect_fn=connect_fn,
    )
    migrated_assets = 0
    try:
        pg_store._run_in_tx(lambda conn: pg_store._write_snapshot_unlocked(conn, snapshot))

        if uploads_dir is not None:
            uploads_path = Path(uploads_dir)
            if uploads_path.is_dir():
                for entry in sorted(uploads_path.iterdir()):
                    if not entry.is_file() or not SAFE_ASSET_FILENAME_RE.match(entry.name):
                        continue
                    content_type = (
                        "image/webp" if entry.name.endswith(".webp") else "image/jpeg"
                    )
                    pg_store.save_media_asset(
                        entry.name,
                        content_type,
                        entry.read_bytes(),
                    )
                    migrated_assets += 1

        counts = dict(pg_store.storage_info()["counts"])
        counts["mediaAssets"] = migrated_assets
    finally:
        pg_store.close()

    return counts


def migrate_json_to_sqlite(
    json_path: str | Path, sqlite_path: str | Path
) -> dict[str, int]:
    """Migrate an existing JSON CMSStore file into a SQLiteCMSStore database."""
    source_path = Path(json_path)
    if not source_path.is_file():
        raise FileNotFoundError(f"JSON CMS store file not found: {source_path}")

    json_store = CMSStore([], [], [], data_file=source_path)
    snapshot = json_store.export_snapshot()

    sqlite_store = SQLiteCMSStore([], [], [], db_path=sqlite_path)
    try:
        with sqlite_store._lock:
            with sqlite_store._conn:
                sqlite_store._write_snapshot_unlocked(snapshot)
        counts = sqlite_store.storage_info()["counts"]
    finally:
        sqlite_store.close()

    return counts
