import pytest

import app as backend_app
import cms_security


@pytest.mark.unit
@pytest.mark.security
class TestMarkdownSanitizerAndLength:
    """Unit tests for safe Markdown preservation and 100,000-character bounds."""

    def test_allow_markdown_preserves_headings_bold_lists_links_and_blockquotes_while_stripping_xss(
        self,
    ):
        raw_md = (
            "# عنوان رئيسي\n\n"
            "فقرة تحتوي على **نص عريض** و*نص مائل* و~~مشطوب~~ و`كود`.\n\n"
            "> اقتباس مهم من لجنة أولياء الأمور\n"
            ">> اقتباس متداخل\n\n"
            "- عنصر أول\n"
            "- عنصر ثاني\n\n"
            "1. خطوة أولى\n"
            "2. خطوة ثانية\n\n"
            "[موقع المدرسة](https://mahjar.example.org)\n\n"
            "<script>alert('xss')</script><img src=x onerror=alert(1)>نص آمن javascript:alert(1) علامة > شاردة"
        )
        cleaned = cms_security.sanitize_plain_text(
            raw_md,
            "summary",
            required=True,
            max_length=100_000,
            allow_newlines=True,
            allow_markdown=True,
        )

        assert "# عنوان رئيسي" in cleaned
        assert "**نص عريض**" in cleaned
        assert "*نص مائل*" in cleaned
        assert "~~مشطوب~~" in cleaned
        assert "`كود`" in cleaned
        assert "> اقتباس مهم من لجنة أولياء الأمور" in cleaned
        assert ">> اقتباس متداخل" in cleaned
        assert "- عنصر أول" in cleaned
        assert "1. خطوة أولى" in cleaned
        assert "[موقع المدرسة](https://mahjar.example.org)" in cleaned

        # Strict XSS protections remain intact
        assert "<" not in cleaned
        assert "script" not in cleaned.lower()
        assert "onerror" not in cleaned.lower()
        assert "javascript:" not in cleaned.lower()
        # Stray mid-line '>' is still stripped
        assert "علامة > شاردة" not in cleaned

    def test_default_sanitizer_without_allow_markdown_still_strips_leading_gt(self):
        cleaned = cms_security.sanitize_plain_text(
            "> اقتباس",
            "summary",
            required=True,
            allow_newlines=True,
        )
        assert ">" not in cleaned
        assert cleaned == "اقتباس"

    def test_post_content_max_length_constant_is_100000(self):
        assert backend_app.POST_CONTENT_MAX_LENGTH == 100_000
