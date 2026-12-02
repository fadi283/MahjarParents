import pytest
import app as backend_app


@pytest.mark.integration
@pytest.mark.api
class TestFormEmbedHeightApi:
    def _seed_forms(self, flask_app):
        store = flask_app.extensions["cms_store"]
        for existing in list(store.list_forms()):
            store.delete_form(existing["id"])
        active_form = store.create_form({
            "formType": "feedback",
            "title": "نموذج آراء الأهالي",
            "description": "وصف",
            "embedUrl": "https://forms.gle/Vybm6GxujGnvjrKx8",
            "canonicalUrl": "https://forms.gle/Vybm6GxujGnvjrKx8",
            "directUrl": "https://forms.gle/Vybm6GxujGnvjrKx8",
            "provider": "google_forms",
            "formId": "Vybm6GxujGnvjrKx8",
            "active": True,
            "displayOrder": 1,
        })
        inactive_form = store.create_form({
            "formType": "help_request",
            "title": "نموذج معطل",
            "description": "وصف",
            "embedUrl": "https://forms.gle/AKKaNjuNK1nVTJRX9",
            "canonicalUrl": "https://forms.gle/AKKaNjuNK1nVTJRX9",
            "directUrl": "https://forms.gle/AKKaNjuNK1nVTJRX9",
            "provider": "google_forms",
            "formId": "AKKaNjuNK1nVTJRX9",
            "active": False,
            "displayOrder": 2,
        })
        backend_app.clear_forms_cache()
        return active_form["id"], inactive_form["id"]

    def test_returns_estimated_heights_caches_hits_and_invalidates_on_cache_clear(
        self, flask_app, client
    ):
        active_id, _ = self._seed_forms(flask_app)
        calls = []

        def fake_estimator(url):
            calls.append(url)
            return {
                "desktopHeight": 1620,
                "mobileHeight": 1940,
                "questionCount": 6,
                "safeMarginPx": {"desktop": 140, "mobile": 180},
                "estimated": True,
            }

        flask_app.config["FORM_HEIGHT_ESTIMATOR"] = fake_estimator

        resp1 = client.get(f"/api/forms/{active_id}/embed-height")
        assert resp1.status_code == 200
        assert "max-age=600" in resp1.headers.get("Cache-Control", "")
        data1 = resp1.get_json()
        assert data1["formId"] == active_id
        assert data1["desktopHeight"] == 1620
        assert data1["mobileHeight"] == 1940
        assert data1["questionCount"] == 6
        assert data1["safeMarginPx"] == {"desktop": 140, "mobile": 180}
        assert data1["estimated"] is True
        assert len(calls) == 1

        # Second call served from bounded backend cache
        resp2 = client.get(f"/api/forms/{active_id}/embed-height")
        assert resp2.status_code == 200
        assert resp2.get_json() == data1
        assert len(calls) == 1

        # Cache invalidation clears height cache cleanly
        backend_app.clear_forms_cache()
        resp3 = client.get(f"/api/forms/{active_id}/embed-height")
        assert resp3.status_code == 200
        assert len(calls) == 2

    def test_falls_back_gracefully_with_no_store_when_estimator_fails_or_returns_none(
        self, flask_app, client
    ):
        active_id, _ = self._seed_forms(flask_app)

        flask_app.config["FORM_HEIGHT_ESTIMATOR"] = lambda _url: None
        resp_none = client.get(f"/api/forms/{active_id}/embed-height")
        assert resp_none.status_code == 200
        assert resp_none.headers.get("Cache-Control") == "no-store"
        none_data = resp_none.get_json()
        assert none_data["formId"] == active_id
        assert none_data["desktopHeight"] == 1900
        assert none_data["mobileHeight"] == 2200
        assert none_data["estimated"] is False

        def failing_estimator(_url):
            raise RuntimeError("network unreachable")

        flask_app.config["FORM_HEIGHT_ESTIMATOR"] = failing_estimator
        resp_err = client.get(f"/api/forms/{active_id}/embed-height")
        assert resp_err.status_code == 200
        assert resp_err.headers.get("Cache-Control") == "no-store"
        err_data = resp_err.get_json()
        assert err_data["estimated"] is False
        assert err_data["desktopHeight"] == 1900
        assert err_data["mobileHeight"] == 2200

    def test_returns_404_for_inactive_or_missing_form(self, flask_app, client):
        _, inactive_id = self._seed_forms(flask_app)
        flask_app.config["FORM_HEIGHT_ESTIMATOR"] = lambda _url: None

        for missing_id in (inactive_id, 9999):
            resp = client.get(f"/api/forms/{missing_id}/embed-height")
            assert resp.status_code == 404
            payload = resp.get_json()
            assert payload["code"] == "FORM_NOT_FOUND"
