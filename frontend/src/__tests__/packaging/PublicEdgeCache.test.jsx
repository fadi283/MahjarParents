import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
  PUBLIC_SNAPSHOT_STORAGE_PREFIX,
  hydratePublicData,
  hydratePublicDataWithRetry,
  normalizeFormsPayload,
  readCachedPublicSnapshot,
  shouldUseEdgePublicCache,
  writeCachedPublicSnapshot,
} from '../../utils/publicApi.js';

const require = createRequire(import.meta.url);
const publicCacheHandler = require(path.resolve(process.cwd(), '../api/public-cache.js'));

function makeMockRes() {
  const headers = {};
  let body = '';
  return {
    statusCode: 200,
    headers,
    get body() {
      return body;
    },
    setHeader(k, v) {
      headers[String(k).toLowerCase()] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(text) {
      body = text;
      return this;
    },
  };
}

function makeJsonResponse(data, { status = 200, ok = status >= 200 && status < 300, contentType = 'application/json; charset=utf-8' } = {}) {
  return {
    ok,
    status,
    headers: {
      get(name) {
        return String(name).toLowerCase() === 'content-type' ? contentType : null;
      },
    },
    async json() {
      return data;
    },
  };
}

test('api/public-cache.js exports cache constants, origin normalizer, and upstream URL builder', () => {
  const {
    PUBLIC_CDN_CACHE_CONTROL,
    PUBLIC_BROWSER_CACHE_CONTROL,
    normalizeOrigin,
    buildUpstreamUrl,
  } = publicCacheHandler;

  assert.equal(
    PUBLIC_CDN_CACHE_CONTROL,
    'public, s-maxage=60, stale-while-revalidate=604800, stale-if-error=604800'
  );
  assert.equal(
    PUBLIC_BROWSER_CACHE_CONTROL,
    'public, max-age=0, s-maxage=60, stale-while-revalidate=604800, stale-if-error=604800'
  );

  assert.equal(normalizeOrigin('https://mahjar-api.onrender.com///'), 'https://mahjar-api.onrender.com');
  assert.equal(normalizeOrigin('http://localhost:5000/'), 'http://localhost:5000');
  assert.equal(normalizeOrigin('http://insecure.example.com'), '');
  assert.equal(normalizeOrigin('https://user:pass@example.com'), '');

  const bootstrap = buildUpstreamUrl('https://mahjar-api.onrender.com', { resource: 'bootstrap' });
  assert.deepEqual(bootstrap, {
    ok: true,
    resource: 'bootstrap',
    urls: {
      committee: 'https://mahjar-api.onrender.com/api/committee',
      posts: 'https://mahjar-api.onrender.com/api/posts',
      forms: 'https://mahjar-api.onrender.com/api/forms',
    },
  });

  const postsFiltered = buildUpstreamUrl('https://mahjar-api.onrender.com', {
    resource: 'posts',
    category: 'upcoming_event',
  });
  assert.deepEqual(postsFiltered, {
    ok: true,
    resource: 'posts',
    url: 'https://mahjar-api.onrender.com/api/posts?category=upcoming_event',
  });

  const postsUnsafeCategory = buildUpstreamUrl('https://mahjar-api.onrender.com', {
    resource: 'posts',
    category: '../admin?x=1',
  });
  assert.deepEqual(postsUnsafeCategory, {
    ok: true,
    resource: 'posts',
    url: 'https://mahjar-api.onrender.com/api/posts',
  });

  const formsFiltered = buildUpstreamUrl('https://mahjar-api.onrender.com', {
    resource: 'forms',
    type: 'help_request',
  });
  assert.deepEqual(formsFiltered, {
    ok: true,
    resource: 'forms',
    url: 'https://mahjar-api.onrender.com/api/forms?type=help_request',
  });

  const formsInvalidType = buildUpstreamUrl('https://mahjar-api.onrender.com', {
    resource: 'forms',
    type: 'admin_secret',
  });
  assert.deepEqual(formsInvalidType, {
    ok: true,
    resource: 'forms',
    url: 'https://mahjar-api.onrender.com/api/forms',
  });

  const badPost = buildUpstreamUrl('https://mahjar-api.onrender.com', {
    resource: 'post',
    id: '../etc/passwd',
  });
  assert.equal(badPost.ok, false);

  const badResource = buildUpstreamUrl('https://mahjar-api.onrender.com', {
    resource: 'admin',
  });
  assert.equal(badResource.ok, false);
});

test('api/public-cache.js handles bootstrap GET/HEAD with CDN cache headers and strips auth/cookies', async () => {
  const {
    createPublicCacheHandler,
    PUBLIC_CDN_CACHE_CONTROL,
    PUBLIC_BROWSER_CACHE_CONTROL,
  } = publicCacheHandler;

  const upstreamCalls = [];
  const handler = createPublicCacheHandler({
    apiBaseUrlOverride: 'https://mahjar-api.onrender.com',
    fetchImpl: async (url, options) => {
      upstreamCalls.push({ url, options });
      if (url.endsWith('/api/committee')) {
        return makeJsonResponse([{ id: 1, fullName: 'عضو 1' }]);
      }
      if (url.endsWith('/api/posts')) {
        return makeJsonResponse([{ id: 10, title: 'إعلان' }]);
      }
      if (url.endsWith('/api/forms')) {
        return makeJsonResponse({ items: [{ id: 2, formType: 'feedback', title: 'نموذج' }] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const getRes = makeMockRes();
  await handler(
    {
      method: 'GET',
      query: { resource: 'bootstrap' },
      headers: {
        cookie: 'session=secret',
        authorization: 'Bearer admin-jwt',
      },
    },
    getRes
  );

  assert.equal(getRes.statusCode, 200);
  assert.equal(upstreamCalls.length, 3);
  for (const call of upstreamCalls) {
    assert.deepEqual(call.options.headers, { Accept: 'application/json' });
  }
  assert.equal(getRes.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(getRes.headers['cache-control'], PUBLIC_BROWSER_CACHE_CONTROL);
  assert.equal(getRes.headers['cdn-cache-control'], PUBLIC_CDN_CACHE_CONTROL);
  assert.equal(getRes.headers['vercel-cdn-cache-control'], PUBLIC_CDN_CACHE_CONTROL);
  assert.equal(getRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(getRes.headers['x-frame-options'], 'DENY');
  assert.equal(getRes.headers['referrer-policy'], 'strict-origin-when-cross-origin');
  assert.equal(getRes.headers['set-cookie'], undefined);

  const parsed = JSON.parse(getRes.body);
  assert.deepEqual(parsed, {
    committee: [{ id: 1, fullName: 'عضو 1' }],
    posts: [{ id: 10, title: 'إعلان' }],
    forms: [{ id: 2, formType: 'feedback', title: 'نموذج' }],
  });

  const headRes = makeMockRes();
  await handler({ method: 'HEAD', query: { resource: 'bootstrap' }, headers: {} }, headRes);
  assert.equal(headRes.statusCode, 200);
  assert.equal(headRes.body, '');
  assert.equal(headRes.headers['cache-control'], PUBLIC_BROWSER_CACHE_CONTROL);
  assert.equal(headRes.headers['cdn-cache-control'], PUBLIC_CDN_CACHE_CONTROL);
});

test('api/public-cache.js proxies individual committee, posts, post, and forms resources and enforces error handling', async () => {
  const { createPublicCacheHandler, PUBLIC_CDN_CACHE_CONTROL } = publicCacheHandler;

  const handler = createPublicCacheHandler({
    apiBaseUrlOverride: 'https://mahjar-api.onrender.com',
    fetchImpl: async (url) => {
      if (url === 'https://mahjar-api.onrender.com/api/committee') {
        return makeJsonResponse([{ id: 1 }]);
      }
      if (url === 'https://mahjar-api.onrender.com/api/posts?category=updates') {
        return makeJsonResponse([{ id: 2, category: 'updates' }]);
      }
      if (url === 'https://mahjar-api.onrender.com/api/posts/102') {
        return makeJsonResponse({ id: 102, title: 'إعلان مفصل' });
      }
      if (url === 'https://mahjar-api.onrender.com/api/posts/404') {
        return makeJsonResponse({ error: 'Not found' }, { status: 404, ok: false });
      }
      if (url === 'https://mahjar-api.onrender.com/api/forms?type=feedback') {
        return makeJsonResponse([{ id: 3, formType: 'feedback' }]);
      }
      return makeJsonResponse({ error: 'Unexpected' }, { status: 500, ok: false });
    },
  });

  for (const [query, expected] of [
    [{ resource: 'committee' }, [{ id: 1 }]],
    [{ resource: 'posts', category: 'updates' }, [{ id: 2, category: 'updates' }]],
    [{ resource: 'post', id: '102' }, { id: 102, title: 'إعلان مفصل' }],
    [{ resource: 'forms', type: 'feedback' }, [{ id: 3, formType: 'feedback' }]],
  ]) {
    const res = makeMockRes();
    await handler({ method: 'GET', query, headers: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['cdn-cache-control'], PUBLIC_CDN_CACHE_CONTROL);
    assert.deepEqual(JSON.parse(res.body), expected);
  }

  // Upstream 404 on single post -> 404 no-store
  const notFoundRes = makeMockRes();
  await handler({ method: 'GET', query: { resource: 'post', id: '404' }, headers: {} }, notFoundRes);
  assert.equal(notFoundRes.statusCode, 404);
  assert.equal(notFoundRes.headers['cache-control'], 'no-store');

  // Unsafe post ID -> 400 no-store
  const badIdRes = makeMockRes();
  await handler({ method: 'GET', query: { resource: 'post', id: '../etc/passwd' }, headers: {} }, badIdRes);
  assert.equal(badIdRes.statusCode, 400);
  assert.equal(badIdRes.headers['cache-control'], 'no-store');

  // Disallowed methods -> 405 Allow: GET, HEAD, no-store
  for (const method of ['POST', 'DELETE']) {
    const methodRes = makeMockRes();
    await handler({ method, query: { resource: 'bootstrap' }, headers: {} }, methodRes);
    assert.equal(methodRes.statusCode, 405);
    assert.equal(methodRes.headers.allow, 'GET, HEAD');
    assert.equal(methodRes.headers['cache-control'], 'no-store');
  }

  // Unknown resource -> 400 no-store
  const unknownRes = makeMockRes();
  await handler({ method: 'GET', query: { resource: 'unknown' }, headers: {} }, unknownRes);
  assert.equal(unknownRes.statusCode, 400);
  assert.equal(unknownRes.headers['cache-control'], 'no-store');

  // Missing or insecure upstream origin -> 503 no-store
  const origEnv = {
    MAHJAR_API_BASE_URL: process.env.MAHJAR_API_BASE_URL,
    VITE_API_BASE_URL: process.env.VITE_API_BASE_URL,
  };
  try {
    delete process.env.MAHJAR_API_BASE_URL;
    delete process.env.VITE_API_BASE_URL;
    const unconfiguredHandler = createPublicCacheHandler({
      apiBaseUrlOverride: 'http://insecure.example.com',
      fetchImpl: async () => makeJsonResponse([]),
    });
    const unconfiguredRes = makeMockRes();
    await unconfiguredHandler({ method: 'GET', query: { resource: 'bootstrap' }, headers: {} }, unconfiguredRes);
    assert.equal(unconfiguredRes.statusCode, 503);
    assert.equal(unconfiguredRes.headers['cache-control'], 'no-store');
  } finally {
    if (origEnv.MAHJAR_API_BASE_URL !== undefined) {
      process.env.MAHJAR_API_BASE_URL = origEnv.MAHJAR_API_BASE_URL;
    }
    if (origEnv.VITE_API_BASE_URL !== undefined) {
      process.env.VITE_API_BASE_URL = origEnv.VITE_API_BASE_URL;
    }
  }

  // Partial bootstrap failure (e.g. forms 500 or non-array) -> 502 no-store
  const partialFailHandler = createPublicCacheHandler({
    apiBaseUrlOverride: 'https://mahjar-api.onrender.com',
    fetchImpl: async (url) => {
      if (url.endsWith('/api/committee')) return makeJsonResponse([{ id: 1 }]);
      if (url.endsWith('/api/posts')) return makeJsonResponse([{ id: 2 }]);
      return makeJsonResponse({ error: 'broken' }, { status: 500, ok: false });
    },
  });
  const partialRes = makeMockRes();
  await partialFailHandler({ method: 'GET', query: { resource: 'bootstrap' }, headers: {} }, partialRes);
  assert.equal(partialRes.statusCode, 502);
  assert.equal(partialRes.headers['cache-control'], 'no-store');

  const badShapeHandler = createPublicCacheHandler({
    apiBaseUrlOverride: 'https://mahjar-api.onrender.com',
    fetchImpl: async (url) => {
      if (url.endsWith('/api/committee')) return makeJsonResponse([{ id: 1 }]);
      if (url.endsWith('/api/posts')) return makeJsonResponse([{ id: 2 }]);
      return makeJsonResponse({ unexpected: true });
    },
  });
  const badShapeRes = makeMockRes();
  await badShapeHandler({ method: 'GET', query: { resource: 'bootstrap' }, headers: {} }, badShapeRes);
  assert.equal(badShapeRes.statusCode, 502);
  assert.equal(badShapeRes.headers['cache-control'], 'no-store');

  // Upstream AbortError / timeout -> 504 no-store
  const timeoutHandler = createPublicCacheHandler({
    apiBaseUrlOverride: 'https://mahjar-api.onrender.com',
    fetchImpl: async () => {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    },
  });
  const timeoutRes = makeMockRes();
  await timeoutHandler({ method: 'GET', query: { resource: 'bootstrap' }, headers: {} }, timeoutRes);
  assert.equal(timeoutRes.statusCode, 504);
  assert.equal(timeoutRes.headers['cache-control'], 'no-store');
});

test('shouldUseEdgePublicCache and normalizeFormsPayload respect split-origin and env flags', () => {
  assert.equal(shouldUseEdgePublicCache({ apiBaseUrl: '' }), false);
  assert.equal(
    shouldUseEdgePublicCache({ apiBaseUrl: 'https://mahjar-api.onrender.com' }),
    true
  );
  assert.equal(
    shouldUseEdgePublicCache({
      apiBaseUrl: 'https://mahjar-api.onrender.com',
      envOverride: { VITE_PUBLIC_EDGE_CACHE: 'false' },
    }),
    false
  );
  assert.equal(
    shouldUseEdgePublicCache({
      apiBaseUrl: 'https://mahjar-api.onrender.com',
      envOverride: { VITE_PUBLIC_EDGE_CACHE: '0' },
    }),
    false
  );
  assert.equal(
    shouldUseEdgePublicCache({
      apiBaseUrl: '',
      envOverride: { VITE_PUBLIC_EDGE_CACHE: 'true' },
    }),
    true
  );
  assert.equal(
    shouldUseEdgePublicCache({
      apiBaseUrl: '',
      envOverride: { VITE_PUBLIC_EDGE_CACHE: '1' },
    }),
    true
  );

  assert.deepEqual(normalizeFormsPayload([{ id: 1 }]), [{ id: 1 }]);
  assert.deepEqual(normalizeFormsPayload({ items: [{ id: 2 }] }), [{ id: 2 }]);
  assert.equal(normalizeFormsPayload({ invalid: true }), null);
});

test('hydratePublicData uses /api/public/bootstrap on split-origin and falls back cleanly on non-JSON/error', async () => {
  // 1. Single edge bootstrap request
  const calls1 = [];
  const res1 = await hydratePublicData({
    apiBaseUrl: 'https://mahjar-api.onrender.com',
    useEdgeCache: true,
    fetchImpl: async (url) => {
      calls1.push(url);
      assert.equal(url, '/api/public/bootstrap');
      return makeJsonResponse({
        committee: [{ id: 1, fullName: 'أحمد' }],
        posts: [{ id: 102, title: 'يوم التراث' }],
        forms: [{ id: 3, formType: 'feedback', title: 'مقترحات' }],
      });
    },
    activePostId: '102',
  });
  assert.deepEqual(calls1, ['/api/public/bootstrap']);
  assert.equal(res1.source, 'edge-bootstrap');
  assert.equal(res1.members.length, 1);
  assert.equal(res1.posts.length, 1);
  assert.equal(res1.forms.length, 1);
  assert.equal(res1.singlePost, null);

  // 2. activePostId missing from bootstrap -> fetches /api/public/posts/<id>, then falls back to direct if needed
  const calls2 = [];
  const res2 = await hydratePublicData({
    apiBaseUrl: 'https://mahjar-api.onrender.com',
    useEdgeCache: true,
    fetchImpl: async (url) => {
      calls2.push(url);
      if (url === '/api/public/bootstrap') {
        return makeJsonResponse({
          committee: [{ id: 1 }],
          posts: [{ id: 101 }],
          forms: [{ id: 3 }],
        });
      }
      if (url === '/api/public/posts/999') {
        return makeJsonResponse({}, { status: 502, ok: false });
      }
      if (url === 'https://mahjar-api.onrender.com/api/posts/999') {
        return makeJsonResponse({ id: 999, title: 'إعلان أقدم' });
      }
      throw new Error(`Unexpected URL ${url}`);
    },
    activePostId: '999',
  });
  assert.deepEqual(calls2, [
    '/api/public/bootstrap',
    '/api/public/posts/999',
    'https://mahjar-api.onrender.com/api/posts/999',
  ]);
  assert.equal(res2.source, 'edge-bootstrap');
  assert.deepEqual(res2.singlePost, { id: 999, title: 'إعلان أقدم' });

  // 3. Fallback when /api/public/bootstrap returns text/html (e.g. Netlify SPA rewrite)
  const calls3 = [];
  const res3 = await hydratePublicData({
    apiBaseUrl: 'https://mahjar-api.onrender.com',
    useEdgeCache: true,
    fetchImpl: async (url) => {
      calls3.push(url);
      if (url === '/api/public/bootstrap') {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'text/html; charset=utf-8' },
          json: async () => {
            throw new SyntaxError('Unexpected token <');
          },
        };
      }
      if (url === 'https://mahjar-api.onrender.com/api/committee') {
        return makeJsonResponse([{ id: 1 }]);
      }
      if (url === 'https://mahjar-api.onrender.com/api/posts') {
        return makeJsonResponse([{ id: 2 }]);
      }
      if (url === 'https://mahjar-api.onrender.com/api/forms') {
        return makeJsonResponse({ items: [{ id: 3 }] });
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  });
  assert.equal(res3.source, 'direct');
  assert.equal(calls3[0], '/api/public/bootstrap');
  assert.ok(calls3.includes('https://mahjar-api.onrender.com/api/committee'));
  assert.ok(calls3.includes('https://mahjar-api.onrender.com/api/posts'));
  assert.ok(calls3.includes('https://mahjar-api.onrender.com/api/forms'));
  assert.deepEqual(res3.forms, [{ id: 3 }]);

  // 4. Same-origin skips /api/public/bootstrap and fetches /api/* directly
  const calls4 = [];
  const res4 = await hydratePublicData({
    apiBaseUrl: '',
    fetchImpl: async (url) => {
      calls4.push(url);
      if (url === '/api/committee') return makeJsonResponse([{ id: 1 }]);
      if (url === '/api/posts') return makeJsonResponse([{ id: 2 }]);
      if (url === '/api/forms') return makeJsonResponse([{ id: 3 }]);
      throw new Error(`Unexpected URL ${url}`);
    },
  });
  assert.equal(res4.source, 'direct');
  assert.deepEqual(calls4, ['/api/committee', '/api/posts', '/api/forms']);

  // 5. Partial need (only forms on split-origin) uses /api/public/forms with fallback
  const calls5 = [];
  const res5 = await hydratePublicData({
    apiBaseUrl: 'https://mahjar-api.onrender.com',
    useEdgeCache: true,
    needMembers: false,
    needPosts: false,
    needForms: true,
    fetchImpl: async (url) => {
      calls5.push(url);
      if (url === '/api/public/forms') {
        return makeJsonResponse([{ id: 7, formType: 'feedback' }]);
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  });
  assert.deepEqual(calls5, ['/api/public/forms']);
  assert.equal(res5.members, null);
  assert.equal(res5.posts, null);
  assert.deepEqual(res5.forms, [{ id: 7, formType: 'feedback' }]);
});

test('api/public-cache.js warms committee first on bootstrap, retries transient cold-start errors, and skips retry on 404/500', async () => {
  const { createPublicCacheHandler } = publicCacheHandler;
  const calls = [];
  let committeeAttempts = 0;

  const coldStartHandler = createPublicCacheHandler({
    apiBaseUrlOverride: 'https://mahjar-api.onrender.com',
    retryDelaysMs: [1, 1, 1],
    sleepImpl: async () => {},
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.endsWith('/api/committee')) {
        committeeAttempts += 1;
        if (committeeAttempts === 1) {
          throw new TypeError('connect ECONNREFUSED');
        }
        if (committeeAttempts === 2) {
          return makeJsonResponse({ error: 'waking' }, { status: 503, ok: false });
        }
        return makeJsonResponse([{ id: 1, fullName: 'عضو 1' }]);
      }
      if (url.endsWith('/api/posts')) {
        return makeJsonResponse([{ id: 10, title: 'إعلان' }]);
      }
      if (url.endsWith('/api/forms')) {
        return makeJsonResponse([{ id: 2, formType: 'feedback', title: 'نموذج' }]);
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  });

  const res = makeMockRes();
  await coldStartHandler({ method: 'GET', query: { resource: 'bootstrap' }, headers: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(committeeAttempts, 3);
  assert.deepEqual(calls.slice(0, 3), [
    'https://mahjar-api.onrender.com/api/committee',
    'https://mahjar-api.onrender.com/api/committee',
    'https://mahjar-api.onrender.com/api/committee',
  ]);
  assert.ok(calls.indexOf('https://mahjar-api.onrender.com/api/posts') > 2);
  assert.ok(calls.indexOf('https://mahjar-api.onrender.com/api/forms') > 2);

  // Must NOT retry 404 or 500
  let nonRetryCalls = 0;
  const nonRetryHandler = createPublicCacheHandler({
    apiBaseUrlOverride: 'https://mahjar-api.onrender.com',
    retryDelaysMs: [1, 1, 1],
    sleepImpl: async () => {},
    fetchImpl: async (url) => {
      nonRetryCalls += 1;
      if (url.endsWith('/api/posts/404')) {
        return makeJsonResponse({ error: 'Not found' }, { status: 404, ok: false });
      }
      return makeJsonResponse({ error: 'Internal' }, { status: 500, ok: false });
    },
  });

  const r404 = makeMockRes();
  await nonRetryHandler({ method: 'GET', query: { resource: 'post', id: '404' }, headers: {} }, r404);
  assert.equal(r404.statusCode, 404);
  assert.equal(nonRetryCalls, 1);

  const r500 = makeMockRes();
  await nonRetryHandler({ method: 'GET', query: { resource: 'committee' }, headers: {} }, r500);
  assert.equal(r500.statusCode, 502);
  assert.equal(nonRetryCalls, 2);
});

test('api/public-cache.js serves warm-instance stale fallback on subsequent cold-start failure, except 404', async () => {
  const { createPublicCacheHandler } = publicCacheHandler;
  let phase = 'warm';

  const handler = createPublicCacheHandler({
    apiBaseUrlOverride: 'https://mahjar-api.onrender.com',
    retryDelaysMs: [1],
    sleepImpl: async () => {},
    fetchImpl: async (url) => {
      if (phase === 'down') {
        return makeJsonResponse({ error: 'timeout' }, { status: 504, ok: false });
      }
      if (phase === 'not-found' && url.endsWith('/api/posts/102')) {
        return makeJsonResponse({ error: 'Not found' }, { status: 404, ok: false });
      }
      if (url.endsWith('/api/committee')) return makeJsonResponse([{ id: 1, fullName: 'عضو' }]);
      if (url.endsWith('/api/posts')) return makeJsonResponse([{ id: 102, title: 'إعلان قديم' }]);
      if (url.endsWith('/api/forms')) return makeJsonResponse([{ id: 3, formType: 'feedback' }]);
      if (url.endsWith('/api/posts/102')) return makeJsonResponse({ id: 102, title: 'إعلان قديم' });
      return makeJsonResponse({}, { status: 500, ok: false });
    },
  });

  const okBootstrap = makeMockRes();
  await handler({ method: 'GET', query: { resource: 'bootstrap' }, headers: {} }, okBootstrap);
  assert.equal(okBootstrap.statusCode, 200);

  const okSingle = makeMockRes();
  await handler({ method: 'GET', query: { resource: 'post', id: '102' }, headers: {} }, okSingle);
  assert.equal(okSingle.statusCode, 200);

  phase = 'down';
  const fallbackBootstrap = makeMockRes();
  await handler({ method: 'GET', query: { resource: 'bootstrap' }, headers: {} }, fallbackBootstrap);
  assert.equal(fallbackBootstrap.statusCode, 200);
  assert.equal(fallbackBootstrap.headers['x-mahjar-cache'], 'stale-fallback');
  assert.match(fallbackBootstrap.headers['cdn-cache-control'] || '', /s-maxage=15/);
  assert.deepEqual(JSON.parse(fallbackBootstrap.body).posts, [{ id: 102, title: 'إعلان قديم' }]);

  phase = 'not-found';
  const deletedPost = makeMockRes();
  await handler({ method: 'GET', query: { resource: 'post', id: '102' }, headers: {} }, deletedPost);
  assert.equal(deletedPost.statusCode, 404);
  assert.equal(deletedPost.headers['x-mahjar-cache'], undefined);
});

test('publicApi snapshot storage persists valid bootstrap data per API origin and ignores corrupted data', () => {
  const backing = new Map();
  const storage = {
    getItem: (k) => (backing.has(k) ? backing.get(k) : null),
    setItem: (k, v) => backing.set(k, String(v)),
    removeItem: (k) => backing.delete(k),
  };

  assert.ok(PUBLIC_SNAPSHOT_STORAGE_PREFIX);
  const ok = writeCachedPublicSnapshot(
    {
      committee: [{ id: 1, fullName: 'عضو' }],
      posts: [{ id: 10, title: 'إعلان' }],
      forms: [{ id: 2, formType: 'feedback' }],
    },
    { apiBaseUrl: 'https://mahjar-api.onrender.com', storage, now: 1700000000000 }
  );
  assert.equal(ok, true);

  const loaded = readCachedPublicSnapshot({
    apiBaseUrl: 'https://mahjar-api.onrender.com',
    storage,
  });
  assert.deepEqual(loaded, {
    version: 1,
    savedAt: 1700000000000,
    committee: [{ id: 1, fullName: 'عضو' }],
    posts: [{ id: 10, title: 'إعلان' }],
    forms: [{ id: 2, formType: 'feedback' }],
  });

  // Different API origin does not share snapshot
  assert.equal(
    readCachedPublicSnapshot({ apiBaseUrl: 'https://other.example.com', storage }),
    null
  );

  // Corrupted JSON returns null safely
  backing.set(`${PUBLIC_SNAPSHOT_STORAGE_PREFIX}:same-origin`, '{broken-json');
  assert.equal(readCachedPublicSnapshot({ apiBaseUrl: '', storage }), null);
});

test('hydratePublicDataWithRetry recovers after cold-start failures, merges partial data, and respects cancellation', async () => {
  const partialEvents = [];
  let postsEdgeCalls = 0;
  let formsEdgeCalls = 0;

  const recovered = await hydratePublicDataWithRetry({
    apiBaseUrl: 'https://mahjar-api.onrender.com',
    useEdgeCache: true,
    retryDelaysMs: [1, 1, 1],
    sleepImpl: async () => {},
    onPartialData: (snapshot) => partialEvents.push(snapshot),
    fetchImpl: async (url) => {
      if (url === '/api/public/bootstrap') {
        return makeJsonResponse({ error: 'waking' }, { status: 504, ok: false });
      }
      if (url === '/api/public/committee') {
        return makeJsonResponse([{ id: 1, fullName: 'عضو 1' }]);
      }
      if (url === '/api/public/posts') {
        postsEdgeCalls += 1;
        if (postsEdgeCalls === 1) {
          return makeJsonResponse({ error: 'still waking' }, { status: 503, ok: false });
        }
        return makeJsonResponse([{ id: 22, title: 'إعلان حقيقي' }]);
      }
      if (url === '/api/public/forms') {
        formsEdgeCalls += 1;
        if (formsEdgeCalls === 1) {
          return makeJsonResponse({ error: 'still waking' }, { status: 503, ok: false });
        }
        return makeJsonResponse([{ id: 3, formType: 'feedback', title: 'نموذج حقيقي' }]);
      }
      return makeJsonResponse({ error: 'still waking' }, { status: 503, ok: false });
    },
  });

  assert.equal(recovered.complete, true);
  assert.equal(recovered.attempts, 2);
  assert.equal(recovered.members.length, 1);
  assert.equal(recovered.posts[0].title, 'إعلان حقيقي');
  assert.equal(recovered.forms[0].title, 'نموذج حقيقي');
  assert.equal(partialEvents.length, 2);

  // Respects cancellation immediately without extra retries
  let cancelledCalls = 0;
  let cancelled = false;
  const cancelledRes = await hydratePublicDataWithRetry({
    apiBaseUrl: 'https://mahjar-api.onrender.com',
    useEdgeCache: false,
    retryDelaysMs: [1, 1, 1],
    isCancelled: () => cancelled,
    sleepImpl: async () => {},
    fetchImpl: async () => {
      cancelledCalls += 1;
      cancelled = true;
      return makeJsonResponse({ error: 'down' }, { status: 503, ok: false });
    },
  });
  assert.equal(cancelledRes.complete, false);
  assert.equal(cancelledCalls, 3); // 1 attempt across the 3 parallel endpoints, then stopped
});
