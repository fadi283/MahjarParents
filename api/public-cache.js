const PUBLIC_CDN_CACHE_CONTROL =
  'public, s-maxage=60, stale-while-revalidate=604800, stale-if-error=604800';
const PUBLIC_BROWSER_CACHE_CONTROL =
  'public, max-age=0, s-maxage=60, stale-while-revalidate=604800, stale-if-error=604800';
const STALE_FALLBACK_CDN_CACHE_CONTROL =
  'public, s-maxage=15, stale-while-revalidate=604800, stale-if-error=604800';
const STALE_FALLBACK_BROWSER_CACHE_CONTROL =
  'public, max-age=0, s-maxage=15, stale-while-revalidate=604800, stale-if-error=604800';
const DEFAULT_UPSTREAM_TIMEOUT_MS = 52000;
const DEFAULT_RETRY_DELAYS_MS = [1500, 2500, 4000, 5000, 6000, 8000];
const DEFAULT_STALE_FALLBACK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_LAST_GOOD_ENTRIES = 32;
const RETRYABLE_UPSTREAM_STATUSES = new Set([
  408, 429, 502, 503, 504, 520, 521, 522, 523, 524,
]);

const SAFE_POST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_CATEGORY_RE = /^[A-Za-z0-9_-]{1,40}$/;
const ALLOWED_FORM_TYPES = new Set(['feedback', 'help_request', 'event_registration']);
const LOCALHOST_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const UNSAFE_URL_RE = /[\s\x00-\x1f\x7f<>"']/;

function normalizeOrigin(rawOrigin) {
  if (typeof rawOrigin !== 'string') return '';
  const candidate = rawOrigin.trim().replace(/\/+$/, '');
  if (!candidate || UNSAFE_URL_RE.test(candidate)) return '';

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return '';
  }

  const protocol = parsed.protocol.toLowerCase();
  const host = (parsed.hostname || '').toLowerCase();
  if (!host || parsed.username || parsed.password) return '';
  if (parsed.search || parsed.hash) return '';

  if (protocol === 'https:') {
    return `${protocol}//${parsed.host}`;
  }
  if (protocol === 'http:' && LOCALHOST_HOSTS.has(host)) {
    return `${protocol}//${parsed.host}`;
  }
  return '';
}

function firstQueryValue(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === 'string' ? raw.trim() : '';
}

function buildUpstreamUrl(apiBaseUrl, query = {}) {
  const cleanBase = normalizeOrigin(apiBaseUrl);
  if (!cleanBase) {
    return { ok: false, error: 'Upstream API base URL is not configured' };
  }

  const resource = firstQueryValue(query?.resource);
  if (resource === 'bootstrap') {
    return {
      ok: true,
      resource: 'bootstrap',
      urls: {
        committee: `${cleanBase}/api/committee`,
        posts: `${cleanBase}/api/posts`,
        forms: `${cleanBase}/api/forms`,
      },
    };
  }

  if (resource === 'committee') {
    return {
      ok: true,
      resource: 'committee',
      url: `${cleanBase}/api/committee`,
    };
  }

  if (resource === 'posts') {
    const category = firstQueryValue(query?.category);
    const suffix =
      category && SAFE_CATEGORY_RE.test(category)
        ? `?category=${encodeURIComponent(category)}`
        : '';
    return {
      ok: true,
      resource: 'posts',
      url: `${cleanBase}/api/posts${suffix}`,
    };
  }

  if (resource === 'post') {
    const postId = firstQueryValue(query?.id);
    if (!SAFE_POST_ID_RE.test(postId)) {
      return { ok: false, error: 'Invalid post identifier' };
    }
    return {
      ok: true,
      resource: 'post',
      url: `${cleanBase}/api/posts/${encodeURIComponent(postId)}`,
    };
  }

  if (resource === 'forms') {
    const formType = firstQueryValue(query?.type);
    const suffix =
      formType && ALLOWED_FORM_TYPES.has(formType)
        ? `?type=${encodeURIComponent(formType)}`
        : '';
    return {
      ok: true,
      resource: 'forms',
      url: `${cleanBase}/api/forms${suffix}`,
    };
  }

  return { ok: false, error: 'Invalid public cache resource' };
}

function applyResponseHeaders(res, { cacheable, staleFallback = false }) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (cacheable) {
    res.setHeader(
      'Cache-Control',
      staleFallback
        ? STALE_FALLBACK_BROWSER_CACHE_CONTROL
        : PUBLIC_BROWSER_CACHE_CONTROL
    );
    res.setHeader(
      'CDN-Cache-Control',
      staleFallback ? STALE_FALLBACK_CDN_CACHE_CONTROL : PUBLIC_CDN_CACHE_CONTROL
    );
    res.setHeader(
      'Vercel-CDN-Cache-Control',
      staleFallback ? STALE_FALLBACK_CDN_CACHE_CONTROL : PUBLIC_CDN_CACHE_CONTROL
    );
  } else {
    res.setHeader('Cache-Control', 'no-store');
  }
}

function sendJsonError(res, statusCode, message) {
  applyResponseHeaders(res, { cacheable: false });
  return res.status(statusCode).send(JSON.stringify({ error: message }));
}

function normalizeFormsList(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object' && Array.isArray(payload.items)) {
    return payload.items;
  }
  return null;
}

function isAbortLikeError(err) {
  return Boolean(
    err && (err.name === 'AbortError' || err.name === 'TimeoutError')
  );
}

function isRetryableUpstreamError(err) {
  if (isAbortLikeError(err)) return false;
  if (err && typeof err.upstreamStatus === 'number') {
    return RETRYABLE_UPSTREAM_STATUSES.has(err.upstreamStatus);
  }
  return true;
}

function defaultAbortableSleep(ms, signal) {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let onAbort = null;
    const timer = setTimeout(() => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);
    if (signal && typeof signal.addEventListener === 'function') {
      onAbort = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

async function fetchUpstreamJson(fetchImpl, url, signal) {
  const resp = await fetchImpl(url, {
    method: 'GET',
    signal,
    headers: { Accept: 'application/json' },
  });
  if (!resp) {
    const err = new Error('Empty upstream response');
    err.statusCode = 502;
    throw err;
  }
  if (!resp.ok) {
    const err = new Error(`Upstream returned HTTP ${resp.status}`);
    err.upstreamStatus = resp.status;
    throw err;
  }
  const data = await resp.json();
  return data;
}

async function fetchUpstreamJsonWithRetry(
  fetchImpl,
  url,
  {
    signal,
    deadlineMs,
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
    sleepImpl = null,
    nowImpl = Date.now,
  } = {}
) {
  const delays = Array.isArray(retryDelaysMs) ? retryDelaysMs : [];
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      return await fetchUpstreamJson(fetchImpl, url, signal);
    } catch (err) {
      if (
        !isRetryableUpstreamError(err) ||
        signal?.aborted ||
        attempt >= delays.length
      ) {
        throw err;
      }
      const remainingMs = deadlineMs - nowImpl();
      if (remainingMs <= 500) {
        throw err;
      }
      const waitMs = Math.min(delays[attempt], Math.max(0, remainingMs - 500));
      if (typeof sleepImpl === 'function') {
        await sleepImpl(waitMs, signal);
      } else {
        await defaultAbortableSleep(waitMs, signal);
      }
      if (signal?.aborted) {
        throw err;
      }
    }
  }
  throw new Error('Upstream retries exhausted');
}

function buildCacheKey(upstreamSpec) {
  if (upstreamSpec.resource === 'bootstrap') return 'bootstrap';
  if (upstreamSpec.resource === 'committee') return 'committee';
  return `${upstreamSpec.resource}:${upstreamSpec.url}`;
}

function storeLastGoodPayload(cacheMap, cacheKey, payload, savedAt) {
  if (!cacheMap.has(cacheKey) && cacheMap.size >= MAX_LAST_GOOD_ENTRIES) {
    const oldestKey = cacheMap.keys().next().value;
    if (oldestKey !== undefined) {
      cacheMap.delete(oldestKey);
    }
  }
  cacheMap.set(cacheKey, { payload, savedAt });
}

function createPublicCacheHandler({
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  apiBaseUrlOverride = null,
  timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  sleepImpl = null,
  nowImpl = Date.now,
  staleFallbackTtlMs = DEFAULT_STALE_FALLBACK_TTL_MS,
} = {}) {
  const lastGoodCache = new Map();

  return async function publicCacheHandler(req, res) {
    const method = String(req?.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      return sendJsonError(res, 405, 'Method not allowed');
    }

    const resolvedApiBase = normalizeOrigin(
      apiBaseUrlOverride ??
        process.env.MAHJAR_API_BASE_URL ??
        process.env.VITE_API_BASE_URL ??
        ''
    );

    const upstreamSpec = buildUpstreamUrl(
      resolvedApiBase || 'https://placeholder.invalid',
      req?.query || {}
    );
    if (!upstreamSpec.ok) {
      return sendJsonError(res, 400, upstreamSpec.error);
    }

    if (!resolvedApiBase || typeof fetchImpl !== 'function') {
      return sendJsonError(res, 503, 'Upstream API is not configured');
    }

    const cacheKey = buildCacheKey(upstreamSpec);
    const controller = new AbortController();
    const deadlineMs = nowImpl() + timeoutMs;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const retryOpts = {
      signal: controller.signal,
      deadlineMs,
      retryDelaysMs,
      sleepImpl,
      nowImpl,
    };

    try {
      let payload;

      if (upstreamSpec.resource === 'bootstrap') {
        // Warm up the sleeping backend/DB on a single endpoint first before fanning out
        const committeeData = await fetchUpstreamJsonWithRetry(
          fetchImpl,
          upstreamSpec.urls.committee,
          retryOpts
        );
        const [postsData, formsData] = await Promise.all([
          fetchUpstreamJsonWithRetry(fetchImpl, upstreamSpec.urls.posts, retryOpts),
          fetchUpstreamJsonWithRetry(fetchImpl, upstreamSpec.urls.forms, retryOpts),
        ]);
        const normalizedForms = normalizeFormsList(formsData);
        if (
          !Array.isArray(committeeData) ||
          !Array.isArray(postsData) ||
          normalizedForms === null
        ) {
          return sendJsonError(res, 502, 'Invalid upstream bootstrap payload');
        }
        payload = {
          committee: committeeData,
          posts: postsData,
          forms: normalizedForms,
        };
      } else if (
        upstreamSpec.resource === 'committee' ||
        upstreamSpec.resource === 'posts'
      ) {
        const data = await fetchUpstreamJsonWithRetry(
          fetchImpl,
          upstreamSpec.url,
          retryOpts
        );
        if (!Array.isArray(data)) {
          return sendJsonError(res, 502, 'Invalid upstream list payload');
        }
        payload = data;
      } else if (upstreamSpec.resource === 'forms') {
        const data = await fetchUpstreamJsonWithRetry(
          fetchImpl,
          upstreamSpec.url,
          retryOpts
        );
        if (normalizeFormsList(data) === null) {
          return sendJsonError(res, 502, 'Invalid upstream forms payload');
        }
        payload = data;
      } else if (upstreamSpec.resource === 'post') {
        const data = await fetchUpstreamJsonWithRetry(
          fetchImpl,
          upstreamSpec.url,
          retryOpts
        );
        if (!data || typeof data !== 'object' || Array.isArray(data) || data.id === undefined) {
          return sendJsonError(res, 502, 'Invalid upstream post payload');
        }
        payload = data;
      }

      storeLastGoodPayload(lastGoodCache, cacheKey, payload, nowImpl());
      applyResponseHeaders(res, { cacheable: true });
      if (method === 'HEAD') {
        return res.status(200).send('');
      }
      return res.status(200).send(JSON.stringify(payload));
    } catch (err) {
      if (upstreamSpec.resource === 'post' && err?.upstreamStatus === 404) {
        return sendJsonError(res, 404, 'Post not found');
      }
      const cached = lastGoodCache.get(cacheKey);
      if (cached && nowImpl() - cached.savedAt <= staleFallbackTtlMs) {
        applyResponseHeaders(res, { cacheable: true, staleFallback: true });
        res.setHeader('X-Mahjar-Cache', 'stale-fallback');
        if (method === 'HEAD') {
          return res.status(200).send('');
        }
        return res.status(200).send(JSON.stringify(cached.payload));
      }
      if (isAbortLikeError(err)) {
        return sendJsonError(res, 504, 'Upstream API timed out');
      }
      return sendJsonError(res, 502, 'Upstream API request failed');
    } finally {
      clearTimeout(timer);
    }
  };
}

const defaultHandler = createPublicCacheHandler();
defaultHandler.createPublicCacheHandler = createPublicCacheHandler;
defaultHandler.buildUpstreamUrl = buildUpstreamUrl;
defaultHandler.normalizeOrigin = normalizeOrigin;
defaultHandler.PUBLIC_CDN_CACHE_CONTROL = PUBLIC_CDN_CACHE_CONTROL;
defaultHandler.PUBLIC_BROWSER_CACHE_CONTROL = PUBLIC_BROWSER_CACHE_CONTROL;
defaultHandler.STALE_FALLBACK_CDN_CACHE_CONTROL = STALE_FALLBACK_CDN_CACHE_CONTROL;
defaultHandler.STALE_FALLBACK_BROWSER_CACHE_CONTROL = STALE_FALLBACK_BROWSER_CACHE_CONTROL;
defaultHandler.DEFAULT_RETRY_DELAYS_MS = DEFAULT_RETRY_DELAYS_MS;

module.exports = defaultHandler;
