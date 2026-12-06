import pytest

import app as backend_app


@pytest.mark.integration
@pytest.mark.api
@pytest.mark.security
class TestPost100kLengthAndMarkdownApi:
    """Integration tests for 100,000-character announcements and safe Markdown round-trips."""

    def test_admin_can_create_100000_char_arabic_announcement_and_rejects_100001(
        self, client, admin_auth_headers
    ):
        # 100,000 Arabic chars (~200 KB UTF-8 JSON) must succeed cleanly
        long_arabic = "أ" * 100_000
        create_resp = client.post(
            "/api/admin/posts",
            headers=admin_auth_headers,
            json={
                "title": "إعلان مطول جداً",
                "summary": long_arabic,
                "category": "general",
            },
        )
        assert create_resp.status_code == 201
        created = create_resp.get_json()
        assert len(created["content"]) == 100_000
        assert len(created["summary"]) == 100_000

        # Public feed keeps summary bounded while preserving full content
        pub_resp = client.get(f"/api/posts/{created['id']}")
        assert pub_resp.status_code == 200
        pub_post = pub_resp.get_json()
        assert len(pub_post["summary"]) <= backend_app.POST_SUMMARY_MAX_LENGTH
        assert len(pub_post["content"]) == 100_000

        # 100,001 characters must be rejected with 400
        too_long = "أ" * 100_001
        reject_resp = client.post(
            "/api/admin/posts",
            headers=admin_auth_headers,
            json={
                "title": "إعلان يتجاوز الحد",
                "summary": too_long,
                "category": "general",
            },
        )
        assert reject_resp.status_code == 400
        assert reject_resp.get_json()["field"] == "summary"

    def test_admin_post_preserves_safe_markdown_and_strips_xss_across_roundtrip(
        self, client, admin_auth_headers
    ):
        md_body = (
            "## برنامج يوم التراث\n\n"
            "**الموعد:** الساعة التاسعة صباحاً.\n\n"
            "> حضوركم يسعد أبناءنا.\n\n"
            "- زاوية التراث الشعبي\n"
            "- عروض طلابية\n\n"
            "[استمارة التسجيل](https://docs.google.com/forms/d/e/test/viewform)\n\n"
            "<script>alert(1)</script>نرحب بالجميع"
        )
        create_resp = client.post(
            "/api/admin/posts",
            headers=admin_auth_headers,
            json={
                "title": "إعلان منسق بماركداون",
                "summary": md_body,
                "category": "upcoming_event",
            },
        )
        assert create_resp.status_code == 201
        created = create_resp.get_json()
        assert "## برنامج يوم التراث" in created["content"]
        assert "**الموعد:**" in created["content"]
        assert "> حضوركم يسعد أبناءنا." in created["content"]
        assert "- زاوية التراث الشعبي" in created["content"]
        assert "[استمارة التسجيل](https://docs.google.com/forms/d/e/test/viewform)" in created["content"]
        assert "<script>" not in created["content"]

        # Verify public GET /api/posts/<id> preserves the safe Markdown content
        pub_post = client.get(f"/api/posts/{created['id']}").get_json()
        assert "## برنامج يوم التراث" in pub_post["content"]
        assert "> حضوركم يسعد أبناءنا." in pub_post["content"]
        assert "<" not in pub_post["content"]
