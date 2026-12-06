import { API_BASE_URL, buildApiUrl } from './apiConfig.js';

export const VISITOR_ID_STORAGE_KEY = 'mahjar_visitor_id_v1';
export const LIKED_POSTS_STORAGE_KEY = 'mahjar_liked_posts_v1';
export const VIEWED_POSTS_SESSION_KEY = 'mahjar_viewed_posts_v1';

const SAFE_VISITOR_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const inFlightPostViews = new Set();

function getDefaultLocalStorage() {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function getDefaultSessionStorage() {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function generateVisitorToken() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `v_${crypto.randomUUID().replace(/-/g, '')}`;
  }
  const randomPart = `${Math.random().toString(36).slice(2)}${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  const safe = randomPart.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 28);
  return `v_${safe.padEnd(16, '0')}`;
}

export function getOrCreateVisitorId(storage = getDefaultLocalStorage()) {
  if (storage && typeof storage.getItem === 'function') {
    try {
      const existing = storage.getItem(VISITOR_ID_STORAGE_KEY);
      if (typeof existing === 'string' && SAFE_VISITOR_ID_RE.test(existing.trim())) {
        return existing.trim();
      }
    } catch {
      // Ignore storage read restrictions
    }
  }

  const created = generateVisitorToken();
  if (storage && typeof storage.setItem === 'function') {
    try {
      storage.setItem(VISITOR_ID_STORAGE_KEY, created);
    } catch {
      // Ignore storage write restrictions
    }
  }
  return created;
}

export function readLikedPostIds(storage = getDefaultLocalStorage()) {
  if (!storage || typeof storage.getItem !== 'function') {
    return [];
  }
  try {
    const raw = storage.getItem(LIKED_POSTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(
        parsed
          .map((item) => (item === null || item === undefined ? '' : String(item).trim()))
          .filter(Boolean)
      )
    );
  } catch {
    return [];
  }
}

export function writeLikedPostIds(postIds, storage = getDefaultLocalStorage()) {
  const normalized = Array.isArray(postIds)
    ? Array.from(
        new Set(
          postIds
            .map((item) => (item === null || item === undefined ? '' : String(item).trim()))
            .filter(Boolean)
        )
      )
    : [];

  if (!storage || typeof storage.setItem !== 'function') {
    return normalized;
  }
  try {
    storage.setItem(LIKED_POSTS_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage write restrictions
  }
  return normalized;
}

function readViewedPostIds(storage = getDefaultSessionStorage()) {
  if (!storage || typeof storage.getItem !== 'function') {
    return [];
  }
  try {
    const raw = storage.getItem(VIEWED_POSTS_SESSION_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(
        parsed
          .map((item) => (item === null || item === undefined ? '' : String(item).trim()))
          .filter(Boolean)
      )
    );
  } catch {
    return [];
  }
}

export function hasRecordedPostView(postId, sessionStorage = getDefaultSessionStorage()) {
  const normalizedId =
    postId !== null && postId !== undefined ? String(postId).trim() : '';
  if (!normalizedId) return false;
  return readViewedPostIds(sessionStorage).includes(normalizedId);
}

export function markPostViewRecorded(postId, sessionStorage = getDefaultSessionStorage()) {
  const normalizedId =
    postId !== null && postId !== undefined ? String(postId).trim() : '';
  if (!normalizedId) return false;
  const existing = readViewedPostIds(sessionStorage);
  if (existing.includes(normalizedId)) return true;
  const next = [...existing, normalizedId];
  if (sessionStorage && typeof sessionStorage.setItem === 'function') {
    try {
      sessionStorage.setItem(VIEWED_POSTS_SESSION_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage write restrictions
    }
  }
  return true;
}

export async function fetchPostLikesSummary({
  visitorId = '',
  apiBaseUrl = API_BASE_URL,
  fetchImpl = typeof fetch === 'function' ? fetch.bind(globalThis) : null,
} = {}) {
  if (typeof fetchImpl !== 'function') return null;
  const query =
    typeof visitorId === 'string' && SAFE_VISITOR_ID_RE.test(visitorId.trim())
      ? `?visitorId=${encodeURIComponent(visitorId.trim())}`
      : '';
  try {
    const resp = await fetchImpl(buildApiUrl(`/api/posts/likes${query}`, apiBaseUrl), {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!resp || !resp.ok) return null;
    const payload = await resp.json();
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return null;
    }
    const likes = {};
    if (payload.likes && typeof payload.likes === 'object' && !Array.isArray(payload.likes)) {
      for (const [k, v] of Object.entries(payload.likes)) {
        const parsedCount = Number(v);
        likes[String(k)] = Number.isFinite(parsedCount) && parsedCount >= 0 ? Math.floor(parsedCount) : 0;
      }
    }
    const rawLiked = Array.isArray(payload.likedPostIds)
      ? payload.likedPostIds
      : Array.isArray(payload.liked_post_ids)
        ? payload.liked_post_ids
        : [];
    const likedPostIds = Array.from(
      new Set(rawLiked.map((id) => String(id).trim()).filter(Boolean))
    );
    return { likes, likedPostIds };
  } catch {
    return null;
  }
}

export async function togglePostLike({
  postId,
  visitorId,
  action = 'toggle',
  apiBaseUrl = API_BASE_URL,
  fetchImpl = typeof fetch === 'function' ? fetch.bind(globalThis) : null,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('Network fetch is unavailable');
  }
  const normalizedId =
    postId !== null && postId !== undefined ? String(postId).trim() : '';
  if (!normalizedId) {
    throw new Error('Invalid post ID');
  }
  const resp = await fetchImpl(
    buildApiUrl(`/api/posts/${encodeURIComponent(normalizedId)}/like`, apiBaseUrl),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        visitorId,
        action,
      }),
    }
  );
  if (!resp || !resp.ok) {
    throw new Error(`Failed to update like (HTTP ${resp?.status ?? 0})`);
  }
  const data = await resp.json();
  const parsedCount = Number(data?.likeCount ?? data?.like_count ?? 0);
  return {
    postId: data?.postId ?? postId,
    liked: Boolean(data?.liked),
    likeCount: Number.isFinite(parsedCount) && parsedCount >= 0 ? Math.floor(parsedCount) : 0,
  };
}

export async function recordPostView({
  postId,
  apiBaseUrl = API_BASE_URL,
  fetchImpl = typeof fetch === 'function' ? fetch.bind(globalThis) : null,
  sessionStorage = getDefaultSessionStorage(),
} = {}) {
  const normalizedId =
    postId !== null && postId !== undefined ? String(postId).trim() : '';
  if (!normalizedId || typeof fetchImpl !== 'function') {
    return false;
  }
  if (hasRecordedPostView(normalizedId, sessionStorage)) {
    return false;
  }
  if (inFlightPostViews.has(normalizedId)) {
    return false;
  }
  inFlightPostViews.add(normalizedId);
  try {
    const resp = await fetchImpl(
      buildApiUrl(`/api/posts/${encodeURIComponent(normalizedId)}/view`, apiBaseUrl),
      {
        method: 'POST',
        headers: { Accept: 'application/json' },
      }
    );
    if (resp && resp.ok) {
      markPostViewRecorded(normalizedId, sessionStorage);
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    inFlightPostViews.delete(normalizedId);
  }
}
