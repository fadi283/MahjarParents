import sqlite3
import pytest

import app as backend_app
import cms_store
import platform_security


class _CompatCursor:
    def __init__(self, inner):
        self._inner = inner

    @property
    def description(self):
        return self._inner.description

    @property
    def rowcount(self):
        return self._inner.rowcount

    def fetchone(self):
        row = self._inner.fetchone()
        return dict(row) if row is not None else None

    def fetchall(self):
        return [dict(r) for r in self._inner.fetchall()]


class _CompatPostgresConn:
    """Lightweight SQLite-backed adapter mimicking psycopg dict_row for PostgresCMSStore unit tests."""

    def __init__(self, db_file):
        self._conn = sqlite3.connect(db_file, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA foreign_keys = ON")
        self.closed = False
        self.broken = False

    def execute(self, sql, params=None):
        adapted = (
            sql.replace("%s", "?")
            .replace(
                "TIMESTAMPTZ NOT NULL DEFAULT NOW()",
                "TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP",
            )
            .replace("BYTEA", "BLOB")
        )
        norm_params = tuple(
            int(p) if isinstance(p, bool) else p for p in (params or ())
        )
        cur = self._conn.execute(adapted, norm_params)
        return _CompatCursor(cur)

    def commit(self):
        self._conn.commit()

    def rollback(self):
        self._conn.rollback()

    def close(self):
        self.closed = True
        self._conn.close()


@pytest.mark.unit
class TestPostEngagementStores:
    """Unit tests for post likes & view counts across JSON, SQLite, and PostgreSQL stores."""

    def test_json_store_like_unlike_toggle_views_and_persistence(self, tmp_path):
        data_file = tmp_path / "cms_engagement.json"
        store = cms_store.CMSStore(
            backend_app.DEFAULT_COMMITTEE_MEMBERS,
            backend_app.DEFAULT_POSTS,
            cms_store.DEFAULT_GOOGLE_FORMS,
            data_file=data_file,
        )

        initial = store.get_post(1)
        assert initial["likeCount"] == 0
        assert initial["viewCount"] == 0

        # Like by visitor A (toggle -> liked)
        res_a = store.set_post_like(1, "visitor_alpha_01", action="toggle")
        assert res_a == {"postId": 1, "liked": True, "likeCount": 1}

        # Idempotent explicit like by visitor A
        res_a_repeat = store.set_post_like(1, "visitor_alpha_01", action="like")
        assert res_a_repeat == {"postId": 1, "liked": True, "likeCount": 1}

        # Like by visitor B
        res_b = store.set_post_like(1, "visitor_beta_02", action="like")
        assert res_b == {"postId": 1, "liked": True, "likeCount": 2}

        # Unlike by visitor A (toggle -> unliked)
        res_a_unlike = store.set_post_like(1, "visitor_alpha_01", action="toggle")
        assert res_a_unlike == {"postId": 1, "liked": False, "likeCount": 1}

        # Idempotent explicit unlike by visitor A
        res_a_unlike_again = store.set_post_like(1, "visitor_alpha_01", action="unlike")
        assert res_a_unlike_again == {"postId": 1, "liked": False, "likeCount": 1}

        # Summary per visitor
        summary_b = store.get_post_likes_summary(visitor_id="visitor_beta_02")
        assert summary_b["likes"]["1"] == 1
        assert summary_b["likedPostIds"] == [1]

        summary_a = store.get_post_likes_summary(visitor_id="visitor_alpha_01")
        assert summary_a["likes"]["1"] == 1
        assert summary_a["likedPostIds"] == []

        # View count increments
        assert store.increment_post_view(1) == 1
        assert store.increment_post_view(1) == 2
        assert store.increment_post_view(99999) is None
        assert store.set_post_like(99999, "visitor_alpha_01", action="like") is None

        # Updating post fields preserves likeCount & viewCount
        updated = store.update_post(1, {"title": "عنوان محدث"})
        assert updated["likeCount"] == 1
        assert updated["viewCount"] == 2

        # Reload from disk and verify persistence
        reloaded = cms_store.CMSStore(
            backend_app.DEFAULT_COMMITTEE_MEMBERS,
            backend_app.DEFAULT_POSTS,
            cms_store.DEFAULT_GOOGLE_FORMS,
            data_file=data_file,
        )
        post_after_reload = reloaded.get_post(1)
        assert post_after_reload["likeCount"] == 1
        assert post_after_reload["viewCount"] == 2
        assert reloaded.get_post_likes_summary("visitor_beta_02")["likedPostIds"] == [1]

        # Deleting a post removes its likes cleanly
        assert reloaded.delete_post(1) is True
        assert reloaded.get_post_likes_summary("visitor_beta_02")["likedPostIds"] == []

    def test_sqlite_store_migrates_legacy_posts_and_persists_likes_and_views(self, tmp_path):
        db_path = tmp_path / "legacy_cms.sqlite3"
        # Create a legacy SQLite DB missing like_count, view_count, and post_likes
        with sqlite3.connect(db_path) as conn:
            conn.executescript(
                """
                CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE sequences (collection TEXT PRIMARY KEY, next_id INTEGER NOT NULL);
                CREATE TABLE committee (
                    id INTEGER PRIMARY KEY, full_name TEXT NOT NULL, role TEXT NOT NULL,
                    responsibility_summary TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '',
                    phone TEXT NOT NULL DEFAULT '', avatar_url TEXT NOT NULL DEFAULT '',
                    display_order INTEGER, is_direct_contact INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE posts (
                    id INTEGER PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL,
                    category TEXT NOT NULL, published_at TEXT NOT NULL DEFAULT '',
                    event_date TEXT NOT NULL DEFAULT '', image_url TEXT NOT NULL DEFAULT '',
                    display_order INTEGER NULL
                );
                CREATE TABLE media_links (
                    id INTEGER PRIMARY KEY, post_id INTEGER NULL, media_type TEXT NOT NULL,
                    provider TEXT NOT NULL, canonical_url TEXT NOT NULL, embed_url TEXT NOT NULL,
                    original_url TEXT NOT NULL DEFAULT '', render_mode TEXT NOT NULL DEFAULT 'iframe',
                    aspect_width INTEGER NULL, aspect_height INTEGER NULL,
                    hosted_externally INTEGER NOT NULL DEFAULT 1, title TEXT NOT NULL DEFAULT ''
                );
                CREATE TABLE forms (
                    id INTEGER PRIMARY KEY, form_type TEXT NOT NULL, title TEXT NOT NULL,
                    description TEXT NOT NULL DEFAULT '', canonical_url TEXT NOT NULL,
                    embed_url TEXT NOT NULL, provider TEXT NOT NULL DEFAULT 'google_forms',
                    form_id TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1,
                    display_order INTEGER
                );
                INSERT INTO posts (id, title, summary, category, published_at)
                VALUES (1, 'إعلان قديم', 'ملخص قديم', 'general', '2026-11-01T10:00:00Z');
                INSERT INTO sequences (collection, next_id) VALUES ('posts', 2);
                INSERT INTO metadata (key, value) VALUES ('seeded', '1');
                """
            )

        store = cms_store.SQLiteCMSStore(
            backend_app.DEFAULT_COMMITTEE_MEMBERS,
            backend_app.DEFAULT_POSTS,
            cms_store.DEFAULT_GOOGLE_FORMS,
            db_path=db_path,
        )
        post = store.get_post(1)
        assert post["likeCount"] == 0
        assert post["viewCount"] == 0

        assert store.set_post_like(1, "sqlite_visitor_01", action="like") == {
            "postId": 1,
            "liked": True,
            "likeCount": 1,
        }
        assert store.set_post_like(1, "sqlite_visitor_02", action="like") == {
            "postId": 1,
            "liked": True,
            "likeCount": 2,
        }
        assert store.set_post_like(1, "sqlite_visitor_01", action="unlike") == {
            "postId": 1,
            "liked": False,
            "likeCount": 1,
        }
        assert store.increment_post_view(1) == 1
        assert store.increment_post_view(1) == 2

        # Preserve counts on update_post
        updated = store.update_post(1, {"title": "إعلان SQLite محدث"})
        assert updated["likeCount"] == 1
        assert updated["viewCount"] == 2

        # Snapshot export preserves likeCount, viewCount, and post_likes
        snapshot = store.export_snapshot()
        assert snapshot["posts"][0]["likeCount"] == 1
        assert snapshot["posts"][0]["viewCount"] == 2
        assert snapshot["post_likes"]["1"] == ["sqlite_visitor_02"]

        # Reopen to verify persistence
        reopened = cms_store.SQLiteCMSStore(
            backend_app.DEFAULT_COMMITTEE_MEMBERS,
            backend_app.DEFAULT_POSTS,
            cms_store.DEFAULT_GOOGLE_FORMS,
            db_path=db_path,
        )
        assert reopened.get_post(1)["likeCount"] == 1
        assert reopened.get_post(1)["viewCount"] == 2
        assert reopened.get_post_likes_summary("sqlite_visitor_02")["likedPostIds"] == [1]

    def test_postgres_store_persists_likes_views_and_snapshot_roundtrip(self, tmp_path):
        db_file = tmp_path / "pg_engagement.sqlite3"
        store = cms_store.PostgresCMSStore(
            backend_app.DEFAULT_COMMITTEE_MEMBERS,
            backend_app.DEFAULT_POSTS,
            cms_store.DEFAULT_GOOGLE_FORMS,
            database_url="postgresql://user:pass@ep-test.neon.tech/neondb?sslmode=require",
            connect_fn=lambda _url: _CompatPostgresConn(db_file),
            connect_retry_delays=(0.0,),
        )
        try:
            assert store.set_post_like(1, "pg_visitor_001", action="like") == {
                "postId": 1,
                "liked": True,
                "likeCount": 1,
            }
            assert store.set_post_like(1, "pg_visitor_001", action="toggle") == {
                "postId": 1,
                "liked": False,
                "likeCount": 0,
            }
            assert store.set_post_like(1, "pg_visitor_002", action="toggle") == {
                "postId": 1,
                "liked": True,
                "likeCount": 1,
            }
            assert store.increment_post_view(1) == 1
            assert store.increment_post_view(1) == 2

            updated = store.update_post(1, {"title": "إعلان Postgres محدث"})
            assert updated["likeCount"] == 1
            assert updated["viewCount"] == 2

            summary = store.get_post_likes_summary("pg_visitor_002")
            assert summary["likes"]["1"] == 1
            assert summary["likedPostIds"] == [1]

            snapshot = store.export_snapshot()
            post_1_snap = next(p for p in snapshot["posts"] if p["id"] == 1)
            assert post_1_snap["likeCount"] == 1
            assert post_1_snap["viewCount"] == 2
            assert snapshot["post_likes"]["1"] == ["pg_visitor_002"]
        finally:
            store.close()


@pytest.mark.unit
@pytest.mark.security
class TestPostEngagementSecurityHelpers:
    """Unit tests for rate-limit classification of public engagement endpoints."""

    def test_classifies_post_like_and_view_under_public_engagement_rate_limit(self):
        cfg = {
            "RATE_LIMIT_ENGAGEMENT_REQUESTS": 120,
            "RATE_LIMIT_ENGAGEMENT_WINDOW_SECONDS": 60,
        }
        like_rule = platform_security._classify_rate_limit_route(
            "/api/posts/1/like", "POST", cfg
        )
        view_rule = platform_security._classify_rate_limit_route(
            "/api/posts/42/view", "POST", cfg
        )
        assert like_rule == ("public_engagement", 120, 60)
        assert view_rule == ("public_engagement", 120, 60)
