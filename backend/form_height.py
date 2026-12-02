"""Safe, bounded Google Forms HTML parser and dynamic iframe height estimator."""

from __future__ import annotations

import json
import math
import re
import urllib.error
import urllib.request
from urllib.parse import urljoin, urlsplit

MIN_EMBED_HEIGHT = 500
MAX_EMBED_HEIGHT = 5000
DEFAULT_DESKTOP_EMBED_HEIGHT = 1900
DEFAULT_MOBILE_EMBED_HEIGHT = 2200
SAFE_MARGIN_DESKTOP_PX = 140
SAFE_MARGIN_MOBILE_PX = 180

MAX_FORM_HTML_BYTES = 512 * 1024
FORM_FETCH_TIMEOUT_SECONDS = 5.0
MAX_REDIRECTS = 5

ALLOWED_FETCH_HOSTS = frozenset({"docs.google.com", "forms.gle"})
_FORMS_GLE_PATH_RE = re.compile(r"^/[A-Za-z0-9_-]{4,64}/?$")
_LOAD_DATA_RE = re.compile(
    r"var\s+FB_PUBLIC_LOAD_DATA_\s*=\s*(\[.*?\]);\s*</script>",
    re.DOTALL,
)


def is_allowed_google_forms_fetch_url(url: str) -> bool:
    """Allow only HTTPS URLs on docs.google.com/forms/* or forms.gle/<id>."""
    if not isinstance(url, str):
        return False
    cleaned = url.strip()
    if not cleaned:
        return False
    try:
        parsed = urlsplit(cleaned)
    except ValueError:
        return False

    if parsed.scheme.lower() != "https":
        return False
    if parsed.username or parsed.password:
        return False
    try:
        if parsed.port is not None:
            return False
    except ValueError:
        return False

    hostname = (parsed.hostname or "").lower()
    if hostname not in ALLOWED_FETCH_HOSTS:
        return False

    if hostname == "docs.google.com":
        return parsed.path.startswith("/forms/")

    return bool(_FORMS_GLE_PATH_RE.match(parsed.path))


class _SafeGoogleFormsRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Enforce trusted HTTPS Google Forms destinations on every redirect hop."""

    max_redirections = MAX_REDIRECTS

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        resolved_url = urljoin(req.full_url, newurl or "")
        if not is_allowed_google_forms_fetch_url(resolved_url):
            raise urllib.error.HTTPError(
                resolved_url,
                code,
                "Blocked untrusted Google Forms redirect target",
                headers,
                fp,
            )
        return super().redirect_request(req, fp, code, msg, headers, resolved_url)


def fetch_google_form_html(
    url: str,
    timeout: float = FORM_FETCH_TIMEOUT_SECONDS,
) -> str | None:
    """Fetch public Google Form HTML safely with SSRF, size, and timeout bounds."""
    if not is_allowed_google_forms_fetch_url(url):
        return None

    opener = urllib.request.build_opener(_SafeGoogleFormsRedirectHandler())
    req = urllib.request.Request(
        url.strip(),
        headers={
            "User-Agent": "Mozilla/5.0 (compatible; MahjarParentsFormSizer/1.0)",
            "Accept": "text/html,application/xhtml+xml",
        },
    )
    try:
        with opener.open(req, timeout=timeout) as resp:
            final_url = resp.geturl()
            if not is_allowed_google_forms_fetch_url(final_url):
                return None
            raw_bytes = resp.read(MAX_FORM_HTML_BYTES + 1)
            if len(raw_bytes) > MAX_FORM_HTML_BYTES:
                raw_bytes = raw_bytes[:MAX_FORM_HTML_BYTES]
            return raw_bytes.decode("utf-8", errors="ignore")
    except Exception:
        return None


def extract_google_form_load_data(html: str) -> list | None:
    """Extract and parse Google Forms FB_PUBLIC_LOAD_DATA_ JSON payload from HTML."""
    if not isinstance(html, str) or not html:
        return None
    match = _LOAD_DATA_RE.search(html)
    if not match:
        return None
    try:
        parsed = json.loads(match.group(1))
    except (ValueError, TypeError):
        return None
    return parsed if isinstance(parsed, list) else None


def _round_to_10_clamped(value: float) -> int:
    rounded = int(round(value / 10.0) * 10)
    return max(MIN_EMBED_HEIGHT, min(MAX_EMBED_HEIGHT, rounded))


def _estimate_question_card_heights(item: list) -> tuple[int, int]:
    """Return (desktop_px, mobile_px) height estimate for a single Google Forms item."""
    q_title = str(item[1]) if len(item) > 1 and item[1] is not None else ""
    q_desc = str(item[2]) if len(item) > 2 and item[2] is not None else ""
    qtype = item[3] if len(item) > 3 and isinstance(item[3], int) else -1

    option_count = 0
    row_count = 0
    if len(item) > 4 and isinstance(item[4], list) and item[4]:
        first_group = item[4][0]
        if isinstance(first_group, list) and len(first_group) > 1 and isinstance(first_group[1], list):
            option_count = len(first_group[1])
        row_count = len(item[4])

    title_desktop = max(1, math.ceil(max(1, len(q_title.strip())) / 60)) * 24
    title_mobile = max(1, math.ceil(max(1, len(q_title.strip())) / 30)) * 24

    desc_trimmed = q_desc.strip()
    desc_desktop = (math.ceil(len(desc_trimmed) / 78) * 20 + 8) if desc_trimmed else 0
    desc_mobile = (math.ceil(len(desc_trimmed) / 38) * 20 + 8) if desc_trimmed else 0

    if qtype == 0:
        ctrl_desktop = ctrl_mobile = 56
    elif qtype == 1:
        ctrl_desktop = ctrl_mobile = 76
    elif qtype in (2, 4):
        ctrl_desktop = ctrl_mobile = 24 + max(1, option_count) * 38
    elif qtype == 3:
        ctrl_desktop = ctrl_mobile = 64
    elif qtype == 5:
        ctrl_desktop = 88
        ctrl_mobile = 104
    elif qtype == 6:
        ctrl_desktop = ctrl_mobile = 24
    elif qtype == 7:
        ctrl_desktop = ctrl_mobile = 60 + max(1, row_count) * 44
    elif qtype in (9, 10):
        ctrl_desktop = ctrl_mobile = 64
    elif qtype in (11, 12):
        ctrl_desktop = ctrl_mobile = 260
    elif qtype == 13:
        ctrl_desktop = ctrl_mobile = 84
    else:
        ctrl_desktop = ctrl_mobile = 110

    card_chrome = 60
    return (
        card_chrome + title_desktop + desc_desktop + ctrl_desktop,
        card_chrome + title_mobile + desc_mobile + ctrl_mobile,
    )


def estimate_google_form_heights_from_html(html: str) -> dict | None:
    """Estimate desktop & mobile iframe heights (plus safe margin) from Google Forms HTML."""
    data = extract_google_form_load_data(html)
    if not isinstance(data, list) or len(data) <= 1 or not isinstance(data[1], list):
        return None

    form_meta = data[1]
    description = str(form_meta[0] or "").strip()
    items = form_meta[1] if len(form_meta) > 1 and isinstance(form_meta[1], list) else []
    title = str(form_meta[8] if len(form_meta) > 8 and form_meta[8] is not None else "").strip()

    outer_padding = 24
    header_desktop = (
        215
        + max(1, math.ceil(max(1, len(title)) / 42)) * 38
        + (math.ceil(len(description) / 85) * 22 if description else 0)
    )
    header_mobile = (
        235
        + max(1, math.ceil(max(1, len(title)) / 22)) * 34
        + (math.ceil(len(description) / 42) * 22 if description else 0)
    )

    body_desktop = 0
    body_mobile = 0
    question_count = 0

    for item in items:
        if not isinstance(item, list):
            continue
        qtype = item[3] if len(item) > 3 and isinstance(item[3], int) else -1
        if qtype == 8:
            # Page break: embedded view renders only the first page initially.
            break
        if qtype != 6:
            question_count += 1
        d_px, m_px = _estimate_question_card_heights(item)
        body_desktop += d_px
        body_mobile += m_px

    footer_desktop = 185
    footer_mobile = 215

    total_desktop = outer_padding + header_desktop + body_desktop + footer_desktop + SAFE_MARGIN_DESKTOP_PX
    total_mobile = outer_padding + header_mobile + body_mobile + footer_mobile + SAFE_MARGIN_MOBILE_PX

    return {
        "desktopHeight": _round_to_10_clamped(total_desktop),
        "mobileHeight": _round_to_10_clamped(total_mobile),
        "questionCount": question_count,
        "safeMarginPx": {
            "desktop": SAFE_MARGIN_DESKTOP_PX,
            "mobile": SAFE_MARGIN_MOBILE_PX,
        },
        "estimated": True,
    }


def estimate_google_form_heights(
    url: str,
    timeout: float = FORM_FETCH_TIMEOUT_SECONDS,
) -> dict | None:
    """Fetch a trusted public Google Form URL and return its estimated desktop/mobile heights."""
    html = fetch_google_form_html(url, timeout=timeout)
    if not html:
        return None
    return estimate_google_form_heights_from_html(html)
