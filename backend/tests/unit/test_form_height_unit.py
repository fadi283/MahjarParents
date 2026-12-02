import json
import pytest

from form_height import (
    MAX_EMBED_HEIGHT,
    MIN_EMBED_HEIGHT,
    SAFE_MARGIN_DESKTOP_PX,
    SAFE_MARGIN_MOBILE_PX,
    estimate_google_form_heights_from_html,
    extract_google_form_load_data,
    is_allowed_google_forms_fetch_url,
)


def _build_form_html(title: str, description: str, items: list) -> str:
    payload = [None, [description, items, None, None, None, None, None, None, title]]
    return (
        "<!doctype html><html><head><script>"
        f"var FB_PUBLIC_LOAD_DATA_ = {json.dumps(payload, ensure_ascii=False)};"
        "</script></head><body></body></html>"
    )


def _short_text_item(label: str) -> list:
    return [101, label, None, 0, [[1001, None, True]]]


def _paragraph_item(label: str) -> list:
    return [102, label, None, 1, [[1002, None, True]]]


def _choice_item(label: str, options: list[str], qtype: int = 2) -> list:
    return [103, label, None, qtype, [[1003, [[opt] for opt in options], True]]]


def _page_break_item(label: str = "الصفحة التالية") -> list:
    return [104, label, None, 8, None]


@pytest.mark.unit
class TestGoogleFormLoadDataExtraction:
    def test_extracts_valid_load_data_and_rejects_missing_or_malformed(self):
        html = _build_form_html("نموذج تجريبي", "وصف", [_short_text_item("الاسم")])
        extracted = extract_google_form_load_data(html)
        assert isinstance(extracted, list)
        assert extracted[1][8] == "نموذج تجريبي"

        assert extract_google_form_load_data("") is None
        assert extract_google_form_load_data("<html><body>no form data</body></html>") is None
        assert (
            extract_google_form_load_data(
                "<script>var FB_PUBLIC_LOAD_DATA_ = {invalid json;</script>"
            )
            is None
        )


@pytest.mark.unit
class TestGoogleFormHeightEstimation:
    def test_short_3_question_form_estimates_compact_with_safe_margin(self):
        html = _build_form_html(
            "التطوع لتنظيم حركة السير عند نهاية الدوام",
            "نموذج قصير لتسجيل المتطوعين من أولياء الأمور.",
            [
                _short_text_item("الاسم الثلاثي"),
                _short_text_item("رقم الهاتف"),
                _short_text_item("ملاحظات"),
            ],
        )

        result = estimate_google_form_heights_from_html(html)
        assert result is not None
        assert result["estimated"] is True
        assert result["questionCount"] == 3
        assert result["safeMarginPx"] == {
            "desktop": SAFE_MARGIN_DESKTOP_PX,
            "mobile": SAFE_MARGIN_MOBILE_PX,
        }
        assert 900 <= result["desktopHeight"] <= 1300
        assert 1050 <= result["mobileHeight"] <= 1500
        assert result["mobileHeight"] > result["desktopHeight"]

    def test_medium_6_question_form_estimates_taller_than_short_form(self):
        short_html = _build_form_html(
            "نموذج قصير",
            "وصف",
            [_short_text_item("1"), _short_text_item("2"), _short_text_item("3")],
        )
        medium_html = _build_form_html(
            "آراء ومقترحات وطلبات المساعدة — لجنة أولياء أمور الطلاب (مدرسة المحجر الابتدائية)",
            "نموذج مخصص لاستقبال آراء ومقترحات وطلبات مساعدة الأهالي من قِبل لجنة أولياء أمور الطلاب.",
            [
                _short_text_item("الاسم الثلاثي"),
                _short_text_item("رقم الهاتف"),
                _short_text_item("اسم الطالب"),
                _short_text_item("صف الطالب مع الشعبة"),
                _choice_item("نوع التوجه", ["مقترح أو رأي عام", "طلب مساعدة أو طرح مشكلة"]),
                _paragraph_item("تفاصيل المقترح أو المشكلة أو طلب المساعدة"),
            ],
        )

        short_est = estimate_google_form_heights_from_html(short_html)
        medium_est = estimate_google_form_heights_from_html(medium_html)

        assert medium_est is not None
        assert medium_est["questionCount"] == 6
        assert 1450 <= medium_est["desktopHeight"] <= 1850
        assert medium_est["mobileHeight"] > medium_est["desktopHeight"]
        assert medium_est["desktopHeight"] > short_est["desktopHeight"]

    def test_long_14_question_form_expands_and_clamps_to_max(self):
        items = [_short_text_item(f"سؤال {i}") for i in range(14)]
        html = _build_form_html("استمارة مطولة", "وصف الاستمارة", items)
        result = estimate_google_form_heights_from_html(html)

        assert result is not None
        assert result["questionCount"] == 14
        assert result["desktopHeight"] > 2200
        assert result["desktopHeight"] <= MAX_EMBED_HEIGHT
        assert result["mobileHeight"] <= MAX_EMBED_HEIGHT

        mega_items = [
            _choice_item(f"سؤال خيارات {i}", [f"خيار {j}" for j in range(12)])
            for i in range(15)
        ]
        mega_html = _build_form_html("استمارة ضخمة", "وصف", mega_items)
        mega_result = estimate_google_form_heights_from_html(mega_html)
        assert mega_result["desktopHeight"] == MAX_EMBED_HEIGHT
        assert mega_result["mobileHeight"] == MAX_EMBED_HEIGHT

    def test_multipage_form_counts_only_first_page_before_page_break(self):
        items = [
            _short_text_item("الاسم"),
            _short_text_item("الهاتف"),
            _page_break_item(),
            _short_text_item("سؤال في الصفحة الثانية 1"),
            _short_text_item("سؤال في الصفحة الثانية 2"),
            _short_text_item("سؤال في الصفحة الثانية 3"),
        ]
        html = _build_form_html("نموذج متعدد الصفحات", "وصف", items)
        result = estimate_google_form_heights_from_html(html)

        assert result is not None
        assert result["questionCount"] == 2
        assert MIN_EMBED_HEIGHT <= result["desktopHeight"] <= 1200

    def test_returns_none_when_html_lacks_load_data(self):
        assert estimate_google_form_heights_from_html("<html></html>") is None


@pytest.mark.unit
@pytest.mark.security
class TestGoogleFormFetchUrlSecurity:
    def test_allows_only_trusted_https_google_forms_urls(self):
        assert (
            is_allowed_google_forms_fetch_url(
                "https://docs.google.com/forms/d/e/1FAIpQLSe2nRu1kEngPQIpKPq/viewform"
            )
            is True
        )
        assert is_allowed_google_forms_fetch_url("https://forms.gle/Vybm6GxujGnvjrKx8") is True

        blocked_urls = [
            "",
            "http://docs.google.com/forms/d/e/1FAIpQLSe2nRu1kEngPQIpKPq/viewform",
            "https://evil.com/forms/d/e/1FAIpQLSe2nRu1kEngPQIpKPq/viewform",
            "https://127.0.0.1/forms/test",
            "https://169.254.169.254/latest/meta-data/",
            "https://docs.google.com:8443/forms/d/e/1FAIpQLSe2nRu1kEngPQIpKPq/viewform",
            "https://docs.google.com/document/d/12345/edit",
            "https://user:pass@docs.google.com/forms/d/e/123/viewform",
            "https://forms.gle/",
            "https://forms.gle/a/b/c",
        ]
        for bad in blocked_urls:
            assert is_allowed_google_forms_fetch_url(bad) is False, f"Should reject {bad}"
