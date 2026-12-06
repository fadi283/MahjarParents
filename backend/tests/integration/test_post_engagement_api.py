import pytest

import app as backend_app


@pytest.mark.integration
@pytest.mark.api
class TestPostLikesApi:
    """Integration tests for Facebook-style public post likes and unlikes."""

    def test_public_posts_include_like_count_and_strictly_omit_view_count(self, client):
        list_resp = client.get("/api/posts")
        assert list_resp.status_code == 200
        posts = list_resp.get_json()
        assert len(posts) >= 1
        for post in posts:
            assert post["likeCount"] == 0
            assert post["like_count"] == 0
            assert "viewCount" not in post
            assert "view_count" not in post

        single_resp = client.get("/api/posts/1")
        assert single_resp.status_code == 200
        single_post = single_resp.get_json()
        assert single_post["likeCount"] == 0
        assert single_post["like_count"] == 0
        assert "viewCount" not in single_post
        assert "view_count" not in single_post

    def test_visitor_can_like_and_unlike_like_facebook_and_syncs_public_feed(self, client):
        # Warm public cache first
        warm = client.get("/api/posts")
        assert warm.status_code == 200
        assert warm.get_json()[0]["likeCount"] == 0

        # Visitor 1 likes post 1
        like_resp = client.post(
            "/api/posts/1/like",
            json={"visitorId": "visitor_parent_001", "action": "like"},
        )
        assert like_resp.status_code == 200
        assert "no-store" in like_resp.headers.get("Cache-Control", "")
        like_body = like_resp.get_json()
        assert like_body["postId"] == 1
        assert like_body["liked"] is True
        assert like_body["likeCount"] == 1
        assert like_body["like_count"] == 1
        assert "viewCount" not in like_body
        assert "view_count" not in like_body

        # Public feed cache must be invalidated so GET /api/posts immediately shows 1
        after_like = client.get("/api/posts/1")
        assert after_like.status_code == 200
        assert after_like.get_json()["likeCount"] == 1

        # Visitor 2 also likes post 1 -> count becomes 2
        like_resp_2 = client.post(
            "/api/posts/1/like",
            json={"visitorId": "visitor_parent_002", "action": "toggle"},
        )
        assert like_resp_2.status_code == 200
        assert like_resp_2.get_json()["liked"] is True
        assert like_resp_2.get_json()["likeCount"] == 2

        # GET /api/posts/likes returns per-visitor liked state and fresh counts without viewCount
        summary_resp = client.get("/api/posts/likes?visitorId=visitor_parent_001")
        assert summary_resp.status_code == 200
        assert "no-store" in summary_resp.headers.get("Cache-Control", "")
        summary = summary_resp.get_json()
        assert summary["likes"]["1"] == 2
        assert summary["likedPostIds"] == [1]
        assert "views" not in summary
        assert "viewCount" not in summary

        # Visitor 1 unlikes post 1 -> count becomes 1
        unlike_resp = client.post(
            "/api/posts/1/like",
            json={"visitorId": "visitor_parent_001", "action": "unlike"},
        )
        assert unlike_resp.status_code == 200
        unlike_body = unlike_resp.get_json()
        assert unlike_body["liked"] is False
        assert unlike_body["likeCount"] == 1

        # Summary for visitor 1 now shows post 1 is unliked
        summary_after = client.get("/api/posts/likes?visitorId=visitor_parent_001").get_json()
        assert summary_after["likes"]["1"] == 1
        assert summary_after["likedPostIds"] == []

    def test_like_endpoint_validates_visitor_id_action_and_missing_post(self, client):
        # Missing visitorId
        resp_missing = client.post("/api/posts/1/like", json={"action": "like"})
        assert resp_missing.status_code == 400

        # Invalid/XSS visitorId
        resp_xss = client.post(
            "/api/posts/1/like",
            json={"visitorId": "<script>alert(1)</script>", "action": "like"},
        )
        assert resp_xss.status_code == 400

        # Invalid action
        resp_action = client.post(
            "/api/posts/1/like",
            json={"visitorId": "visitor_parent_001", "action": "superlike"},
        )
        assert resp_action.status_code == 400

        # Non-existent post
        resp_404 = client.post(
            "/api/posts/99999/like",
            json={"visitorId": "visitor_parent_001", "action": "like"},
        )
        assert resp_404.status_code == 404

        # Invalid visitorId on GET /api/posts/likes
        resp_bad_query = client.get("/api/posts/likes?visitorId=bad!")
        assert resp_bad_query.status_code == 400


@pytest.mark.integration
@pytest.mark.api
@pytest.mark.security
class TestAdminOnlyPostViewCountsApi:
    """Integration & security tests ensuring post view counts are tracked and visible ONLY to admins."""

    def test_view_recording_increments_count_without_exposing_to_public_or_thrashing_cache(
        self, client, admin_auth_headers
    ):
        # Warm public feed cache and record cache generation
        warm = client.get("/api/posts")
        assert warm.status_code == 200
        gen_before = backend_app._posts_cache["generation"]

        # Record 3 views on post 1
        for _ in range(3):
            view_resp = client.post("/api/posts/1/view")
            assert view_resp.status_code == 200
            assert "no-store" in view_resp.headers.get("Cache-Control", "")
            view_body = view_resp.get_json()
            assert view_body == {"postId": 1, "post_id": 1, "recorded": True}
            assert "viewCount" not in view_body
            assert "view_count" not in view_body

        # Public cache generation should remain unchanged so 500-user feed reads stay hot
        assert backend_app._posts_cache["generation"] == gen_before

        # Public endpoints must STILL omit viewCount
        pub_post = client.get("/api/posts/1").get_json()
        assert "viewCount" not in pub_post
        assert "view_count" not in pub_post

        # Non-existent post returns 404
        assert client.post("/api/posts/99999/view").status_code == 404

        # Unauthenticated admin endpoint is denied
        unauth_resp = client.get("/api/admin/posts")
        assert unauth_resp.status_code == 401

        # Authenticated admin sees exact viewCount and likeCount
        admin_resp = client.get("/api/admin/posts", headers=admin_auth_headers)
        assert admin_resp.status_code == 200
        admin_posts = admin_resp.get_json()
        post_1_admin = next(p for p in admin_posts if p["id"] == 1)
        assert post_1_admin["viewCount"] == 3
        assert post_1_admin["view_count"] == 3
        assert post_1_admin["likeCount"] == 0
        assert post_1_admin["like_count"] == 0

        # Updating the post via Admin CMS must preserve likeCount and viewCount
        client.post(
            "/api/posts/1/like",
            json={"visitorId": "visitor_parent_009", "action": "like"},
        )
        edit_resp = client.put(
            "/api/admin/posts/1",
            headers=admin_auth_headers,
            json={"title": "عنوان معدّل مع الحفاظ على الإحصائيات"},
        )
        assert edit_resp.status_code == 200
        edited_post = edit_resp.get_json()
        assert edited_post["viewCount"] == 3
        assert edited_post["likeCount"] == 1

    def test_rate_limits_excessive_public_like_and_view_requests(self, tmp_path, admin_password_hash):
        limited_app = backend_app.create_app({
            "TESTING": True,
            "MEDIA_UPLOAD_DIR": str(tmp_path / "uploads"),
            "SECRET_KEY": "test-secret-key-for-mahjar-admin-cms",
            "ADMIN_USERNAME": "admin",
            "ADMIN_PASSWORD_HASH": admin_password_hash,
            "CMS_DATA_FILE": str(tmp_path / "cms_data.json"),
            "RATE_LIMIT_ENABLED": True,
            "RATE_LIMIT_ENGAGEMENT_REQUESTS": 2,
            "RATE_LIMIT_ENGAGEMENT_WINDOW_SECONDS": 60,
        })
        with limited_app.test_client() as c:
            r1 = c.post("/api/posts/1/like", json={"visitorId": "visitor_rl_001", "action": "like"})
            r2 = c.post("/api/posts/1/view")
            r3 = c.post("/api/posts/1/view")
            assert r1.status_code == 200
            assert r2.status_code == 200
            assert r3.status_code == 429
            assert r3.get_json()["code"] == "RATE_LIMIT_EXCEEDED"
