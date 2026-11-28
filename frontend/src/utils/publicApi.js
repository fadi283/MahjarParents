import { API_BASE_URL, buildApiUrl, normalizeApiBaseUrl } from './apiConfig.js';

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

export async function hydratePublicData({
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
