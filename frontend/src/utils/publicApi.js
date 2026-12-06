import { API_BASE_URL, buildApiUrl, normalizeApiBaseUrl } from './apiConfig.js';

export const PUBLIC_SNAPSHOT_STORAGE_PREFIX = 'mahjar_public_bootstrap_v1';
export const DEFAULT_HYDRATE_RETRY_DELAYS_MS = [
  1500, 3000, 5000, 8000, 10000, 12000, 15000,
];

function getDefaultPublicStorage() {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function buildPublicCacheStorageKey(apiBaseUrl = API_BASE_URL) {
  const normalized = normalizeApiBaseUrl(apiBaseUrl);
  return `${PUBLIC_SNAPSHOT_STORAGE_PREFIX}:${normalized || 'same-origin'}`;
}

export function readCachedPublicSnapshot({
  apiBaseUrl = API_BASE_URL,
  storage = getDefaultPublicStorage(),
} = {}) {
  if (!storage || typeof storage.getItem !== 'function') {
    return null;
  }
  try {
    const raw = storage.getItem(buildPublicCacheStorageKey(apiBaseUrl));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      parsed.version !== 1 ||
      !Array.isArray(parsed.committee) ||
      !Array.isArray(parsed.posts) ||
      !Array.isArray(parsed.forms)
    ) {
      return null;
    }
    return {
      version: 1,
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
      committee: parsed.committee,
      posts: parsed.posts,
      forms: parsed.forms,
    };
  } catch {
    return null;
  }
}

export function writeCachedPublicSnapshot(
  snapshot,
  {
    apiBaseUrl = API_BASE_URL,
    storage = getDefaultPublicStorage(),
    now = Date.now(),
  } = {}
) {
  if (
    !storage ||
    typeof storage.setItem !== 'function' ||
    !snapshot ||
    typeof snapshot !== 'object'
  ) {
    return false;
  }
  const committee = snapshot.committee;
  const posts = snapshot.posts;
  const forms = normalizeFormsPayload(snapshot.forms);
  if (!Array.isArray(committee) || !Array.isArray(posts) || forms === null) {
    return false;
  }
  const sanitizedPosts = posts.map((post) => {
    if (!post || typeof post !== 'object' || Array.isArray(post)) {
      return post;
    }
    const { viewCount: _vc, view_count: _vs, ...publicPost } = post;
    return publicPost;
  });
  try {
    storage.setItem(
      buildPublicCacheStorageKey(apiBaseUrl),
      JSON.stringify({
        version: 1,
        savedAt: typeof now === 'number' ? now : Date.now(),
        committee,
        posts: sanitizedPosts,
        forms,
      })
    );
    return true;
  } catch {
    return false;
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function normalizeFormsPayload(payload) {
  if (Array.isArray(payload)) {
    return payload;
  }
  if (payload && typeof payload === 'object' && Array.isArray(payload.items)) {
    return payload.items;
  }
  return null;
}

export function shouldUseEdgePublicCache({
  apiBaseUrl = API_BASE_URL,
  envOverride = null,
} = {}) {
  let rawFlag = '';
  if (envOverride && typeof envOverride === 'object') {
    rawFlag = envOverride.VITE_PUBLIC_EDGE_CACHE ?? '';
  } else {
    try {
      rawFlag = import.meta.env?.VITE_PUBLIC_EDGE_CACHE ?? '';
    } catch {
      rawFlag = '';
    }
    if (!rawFlag && typeof process !== 'undefined' && process.env) {
      rawFlag = process.env.VITE_PUBLIC_EDGE_CACHE ?? '';
    }
  }

  const normalizedFlag = String(rawFlag).trim().toLowerCase();
  if (normalizedFlag === 'false' || normalizedFlag === '0') {
    return false;
  }
  if (normalizedFlag === 'true' || normalizedFlag === '1') {
    return true;
  }
  return Boolean(normalizeApiBaseUrl(apiBaseUrl));
}

function isPostRecord(payload) {
  return Boolean(
    payload &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      payload.id !== undefined
  );
}

async function fetchJsonSafely(fetchImpl, url) {
  if (typeof fetchImpl !== 'function') return null;
  try {
    const resp = await fetchImpl(url, {
      headers: { Accept: 'application/json' },
    });
    if (!resp || !resp.ok) return null;
    const contentType = resp.headers?.get?.('content-type');
    if (
      typeof contentType === 'string' &&
      contentType.trim() &&
      !contentType.toLowerCase().includes('json')
    ) {
      return null;
    }
    return await resp.json();
  } catch {
    return null;
  }
}

async function hydratePublicDataOnce({
  fetchImpl = typeof fetch === 'function' ? fetch.bind(globalThis) : null,
  apiBaseUrl = API_BASE_URL,
  useEdgeCache = shouldUseEdgePublicCache({ apiBaseUrl }),
  needMembers = true,
  needPosts = true,
  needForms = true,
  activePostId = null,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    return {
      members: null,
      posts: null,
      forms: null,
      singlePost: null,
      source: 'direct',
    };
  }

  if (useEdgeCache && needMembers && needPosts && needForms) {
    const bootstrap = await fetchJsonSafely(fetchImpl, '/api/public/bootstrap');
    const normalizedForms = normalizeFormsPayload(bootstrap?.forms);
    if (
      bootstrap &&
      typeof bootstrap === 'object' &&
      !Array.isArray(bootstrap) &&
      Array.isArray(bootstrap.committee) &&
      Array.isArray(bootstrap.posts) &&
      normalizedForms !== null
    ) {
      let singlePost = null;
      if (activePostId) {
        const alreadyInFeed = bootstrap.posts.some(
          (p) => String(p?.id) === String(activePostId)
        );
        if (!alreadyInFeed) {
          const encodedId = encodeURIComponent(activePostId);
          const edgeSingle = await fetchJsonSafely(
            fetchImpl,
            `/api/public/posts/${encodedId}`
          );
          if (isPostRecord(edgeSingle)) {
            singlePost = edgeSingle;
          } else {
            const directSingle = await fetchJsonSafely(
              fetchImpl,
              buildApiUrl(`/api/posts/${encodedId}`, apiBaseUrl)
            );
            if (isPostRecord(directSingle)) {
              singlePost = directSingle;
            }
          }
        }
      }

      return {
        members: bootstrap.committee,
        posts: bootstrap.posts,
        forms: normalizedForms,
        singlePost,
        source: 'edge-bootstrap',
      };
    }
  }

  const fetchResource = async (edgePath, directPath, validator) => {
    if (useEdgeCache) {
      const edgePayload = await fetchJsonSafely(fetchImpl, edgePath);
      if (validator(edgePayload)) {
        return edgePayload;
      }
    }
    const directPayload = await fetchJsonSafely(
      fetchImpl,
      buildApiUrl(directPath, apiBaseUrl)
    );
    return validator(directPayload) ? directPayload : null;
  };

  const singlePostPath = activePostId
    ? `/api/posts/${encodeURIComponent(activePostId)}`
    : '';
  const edgeSinglePostPath = activePostId
    ? `/api/public/posts/${encodeURIComponent(activePostId)}`
    : '';

  const [members, posts, rawForms, singlePost] = await Promise.all([
    needMembers
      ? fetchResource('/api/public/committee', '/api/committee', Array.isArray)
      : Promise.resolve(null),
    needPosts
      ? fetchResource('/api/public/posts', '/api/posts', Array.isArray)
      : Promise.resolve(null),
    needForms
      ? fetchResource(
          '/api/public/forms',
          '/api/forms',
          (payload) => normalizeFormsPayload(payload) !== null
        )
      : Promise.resolve(null),
    needPosts && activePostId
      ? fetchResource(edgeSinglePostPath, singlePostPath, isPostRecord)
      : Promise.resolve(null),
  ]);

  return {
    members,
    posts,
    forms: normalizeFormsPayload(rawForms),
    singlePost,
    source: 'direct',
  };
}

export async function hydratePublicDataWithRetry({
  fetchImpl = typeof fetch === 'function' ? fetch.bind(globalThis) : null,
  apiBaseUrl = API_BASE_URL,
  useEdgeCache = shouldUseEdgePublicCache({ apiBaseUrl }),
  needMembers = true,
  needPosts = true,
  needForms = true,
  activePostId = null,
  retryDelaysMs = DEFAULT_HYDRATE_RETRY_DELAYS_MS,
  sleepImpl = defaultSleep,
  onPartialData = null,
  isCancelled = () => false,
} = {}) {
  const delays = Array.isArray(retryDelaysMs) ? retryDelaysMs : [];
  let members = null;
  let posts = null;
  let forms = null;
  let singlePost = null;
  let source = 'direct';
  let attempts = 0;

  const isComplete = () => {
    const hasMembers = !needMembers || Array.isArray(members);
    const hasPosts = !needPosts || Array.isArray(posts);
    const hasForms = !needForms || Array.isArray(forms);
    const activeMatched =
      !needPosts ||
      !activePostId ||
      isPostRecord(singlePost) ||
      (Array.isArray(posts) &&
        posts.some((p) => String(p?.id) === String(activePostId)));
    return hasMembers && hasPosts && hasForms && activeMatched;
  };

  for (let i = 0; i <= delays.length; i += 1) {
    if (isCancelled()) {
      break;
    }

    attempts += 1;
    const missingMembers = needMembers && !Array.isArray(members);
    const missingPosts = needPosts && !Array.isArray(posts);
    const missingForms = needForms && !Array.isArray(forms);
    const missingSingle =
      needPosts &&
      Boolean(activePostId) &&
      !isPostRecord(singlePost) &&
      !(
        Array.isArray(posts) &&
        posts.some((p) => String(p?.id) === String(activePostId))
      );

    const step = await hydratePublicDataOnce({
      fetchImpl,
      apiBaseUrl,
      useEdgeCache,
      needMembers: missingMembers,
      needPosts: missingPosts || missingSingle,
      needForms: missingForms,
      activePostId: missingSingle ? activePostId : null,
    });

    if (isCancelled()) {
      break;
    }

    let changed = false;
    if (Array.isArray(step.members) && !Array.isArray(members)) {
      members = step.members;
      changed = true;
    }
    if (Array.isArray(step.posts) && !Array.isArray(posts)) {
      posts = step.posts;
      changed = true;
    }
    if (Array.isArray(step.forms) && !Array.isArray(forms)) {
      forms = step.forms;
      changed = true;
    }
    if (isPostRecord(step.singlePost) && !isPostRecord(singlePost)) {
      singlePost = step.singlePost;
      changed = true;
    }
    if (step.source === 'edge-bootstrap') {
      source = 'edge-bootstrap';
    }

    if (changed && typeof onPartialData === 'function') {
      onPartialData({
        members,
        posts,
        forms,
        singlePost,
        source,
      });
    }

    if (isComplete() || i >= delays.length || typeof fetchImpl !== 'function') {
      break;
    }

    await sleepImpl(delays[i]);
  }

  return {
    members,
    posts,
    forms,
    singlePost,
    source,
    complete: isComplete(),
    attempts,
  };
}

export async function hydratePublicData(options = {}) {
  if (Array.isArray(options?.retryDelaysMs) && options.retryDelaysMs.length > 0) {
    return hydratePublicDataWithRetry(options);
  }
  return hydratePublicDataOnce(options);
}
