import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import AnnouncementCard from '../../components/AnnouncementCard.jsx';
import PostDetailView from '../../components/PostDetailView.jsx';
import AnnouncementsFeed from '../../components/AnnouncementsFeed.jsx';
import PostsAdminPanel from '../../components/admin/PostsAdminPanel.jsx';
import {
  readCachedPublicSnapshot,
  writeCachedPublicSnapshot,
} from '../../utils/publicApi.js';
import {
  LIKED_POSTS_STORAGE_KEY,
  VIEWED_POSTS_SESSION_KEY,
  VISITOR_ID_STORAGE_KEY,
  fetchPostLikesSummary,
  getOrCreateVisitorId,
  hasRecordedPostView,
  markPostViewRecorded,
  readLikedPostIds,
  recordPostView,
  togglePostLike,
  writeLikedPostIds,
} from '../../utils/postEngagement.js';

function createMemoryStorage(initialEntries = {}) {
  const store = new Map(Object.entries(initialEntries));
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
  };
}

function makeMockJsonResponse(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return name.toLowerCase() === 'content-type' ? 'application/json' : null;
      },
    },
    async json() {
      return data;
    },
  };
}

const samplePost = {
  id: 102,
  title: 'يوم التراث والهوية في مدرسة المحجر',
  summary: 'دعوة لأهالي الطلاب للمشاركة في فعاليات يوم التراث السنوي.',
  category: 'upcoming_event',
  publishedAt: '2026-11-24T10:30:00Z',
  likeCount: 7,
  viewCount: 42,
};

test('getOrCreateVisitorId generates a safe persistent anonymous visitor ID', () => {
  const storage = createMemoryStorage();
  const id1 = getOrCreateVisitorId(storage);
  const id2 = getOrCreateVisitorId(storage);

  assert.match(id1, /^[A-Za-z0-9_-]{8,64}$/);
  assert.equal(id1, id2, 'Visitor ID must persist across calls');
  assert.equal(storage.getItem(VISITOR_ID_STORAGE_KEY), id1);
});

test('readLikedPostIds and writeLikedPostIds persist visitor liked posts cleanly', () => {
  const storage = createMemoryStorage();
  assert.deepEqual(readLikedPostIds(storage), []);

  writeLikedPostIds(['102', 5, '102'], storage);
  assert.deepEqual(readLikedPostIds(storage), ['102', '5']);
  assert.ok(storage.getItem(LIKED_POSTS_STORAGE_KEY));
});

test('hasRecordedPostView and markPostViewRecorded deduplicate views per browser session', () => {
  const sessionStore = createMemoryStorage();
  assert.equal(hasRecordedPostView(102, sessionStore), false);

  markPostViewRecorded(102, sessionStore);
  assert.equal(hasRecordedPostView(102, sessionStore), true);
  assert.equal(hasRecordedPostView('102', sessionStore), true);
  assert.equal(hasRecordedPostView(103, sessionStore), false);
  assert.ok(sessionStore.getItem(VIEWED_POSTS_SESSION_KEY));
});

test('togglePostLike and fetchPostLikesSummary communicate with backend engagement endpoints', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.includes('/api/posts/102/like')) {
      return makeMockJsonResponse(200, {
        postId: 102,
        liked: true,
        likeCount: 8,
      });
    }
    if (url.includes('/api/posts/likes')) {
      return makeMockJsonResponse(200, {
        likes: { 102: 8 },
        likedPostIds: [102],
      });
    }
    return makeMockJsonResponse(404, { error: 'Not found' });
  };

  const toggleResult = await togglePostLike({
    postId: 102,
    visitorId: 'visitor_test_001',
    action: 'like',
    apiBaseUrl: 'https://api.mahjar.example',
    fetchImpl,
  });
  assert.deepEqual(toggleResult, { postId: 102, liked: true, likeCount: 8 });
  assert.equal(calls[0].url, 'https://api.mahjar.example/api/posts/102/like');
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    visitorId: 'visitor_test_001',
    action: 'like',
  });

  const summary = await fetchPostLikesSummary({
    visitorId: 'visitor_test_001',
    apiBaseUrl: 'https://api.mahjar.example',
    fetchImpl,
  });
  assert.deepEqual(summary, {
    likes: { 102: 8 },
    likedPostIds: ['102'],
  });
  assert.equal(
    calls[1].url,
    'https://api.mahjar.example/api/posts/likes?visitorId=visitor_test_001'
  );
});

test('recordPostView sends POST /api/posts/<id>/view at most once per session', async () => {
  const sessionStore = createMemoryStorage();
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return makeMockJsonResponse(200, { postId: 102, recorded: true });
  };

  const first = await recordPostView({
    postId: 102,
    apiBaseUrl: 'https://api.mahjar.example',
    fetchImpl,
    sessionStorage: sessionStore,
  });
  const second = await recordPostView({
    postId: 102,
    apiBaseUrl: 'https://api.mahjar.example',
    fetchImpl,
    sessionStorage: sessionStore,
  });

  assert.equal(first, true);
  assert.equal(second, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.mahjar.example/api/posts/102/view');
  assert.equal(calls[0].init.method, 'POST');
});

test('recordPostView retries later when an earlier request fails instead of permanently marking viewed', async () => {
  const sessionStore = createMemoryStorage();
  let attempt = 0;
  const fetchImpl = async () => {
    attempt += 1;
    if (attempt === 1) {
      return makeMockJsonResponse(503, { error: 'Backend restarting' });
    }
    return makeMockJsonResponse(200, { postId: 105, recorded: true });
  };

  const first = await recordPostView({
    postId: 105,
    apiBaseUrl: 'https://api.mahjar.example',
    fetchImpl,
    sessionStorage: sessionStore,
  });
  assert.equal(first, false, 'Failed HTTP response must return false');
  assert.equal(
    hasRecordedPostView(105, sessionStore),
    false,
    'Failed view call must NOT mark post as viewed in sessionStorage'
  );

  const second = await recordPostView({
    postId: 105,
    apiBaseUrl: 'https://api.mahjar.example',
    fetchImpl,
    sessionStorage: sessionStore,
  });
  assert.equal(second, true, 'Retry after backend recovers must succeed');
  assert.equal(hasRecordedPostView(105, sessionStore), true);
  assert.equal(attempt, 2);
});

test('writeCachedPublicSnapshot strips admin-only viewCount and view_count from localStorage', () => {
  const storage = createMemoryStorage();
  const saved = writeCachedPublicSnapshot(
    {
      committee: [],
      posts: [{ id: 1, title: 'إعلان', likeCount: 5, viewCount: 99, view_count: 99 }],
      forms: [],
    },
    { apiBaseUrl: 'https://api.mahjar.example', storage }
  );
  assert.equal(saved, true);

  const cached = readCachedPublicSnapshot({
    apiBaseUrl: 'https://api.mahjar.example',
    storage,
  });
  assert.equal(cached.posts[0].likeCount, 5);
  assert.equal('viewCount' in cached.posts[0], false);
  assert.equal('view_count' in cached.posts[0], false);
});

test('AnnouncementCard renders emerald solidarity support button ("بوركت جهودكم") and hides view count for public visitors', () => {
  const unlikedHtml = renderToStaticMarkup(
    <AnnouncementCard post={samplePost} isLiked={false} likeCount={7} />
  );
  assert.match(unlikedHtml, /class="post-like-btn"/);
  assert.match(unlikedHtml, /aria-pressed="false"/);
  assert.match(unlikedHtml, /min-height:44px/);
  assert.match(unlikedHtml, /data-icon="solidarity-handshake"/);
  assert.ok(unlikedHtml.includes('بوركت جهودكم'));
  assert.ok(!unlikedHtml.includes('أعجبني'), 'Should replace generic Like label with community support phrase');
  assert.ok(unlikedHtml.includes('>7<'));
  assert.doesNotMatch(
    unlikedHtml,
    /post-views-badge/,
    'Public visitors must NEVER see the admin view count badge'
  );
  assert.ok(
    !unlikedHtml.includes('مشاهدة'),
    'Public visitors must NOT see view count text even if post.viewCount exists'
  );

  const likedHtml = renderToStaticMarkup(
    <AnnouncementCard post={samplePost} isLiked={true} likeCount={8} />
  );
  assert.match(likedHtml, /post-like-btn--liked/);
  assert.match(likedHtml, /aria-pressed="true"/);
  assert.ok(likedHtml.includes('بوركت جهودكم'));
  assert.ok(likedHtml.includes('>8<'));
});

test('AnnouncementCard, PostDetailView, and AnnouncementsFeed show view count ONLY when showViewCount is enabled for admin', () => {
  const adminCardHtml = renderToStaticMarkup(
    <AnnouncementCard
      post={samplePost}
      isLiked={false}
      likeCount={7}
      showViewCount={true}
      viewCount={42}
    />
  );
  assert.match(adminCardHtml, /post-views-badge/);
  assert.ok(adminCardHtml.includes('42'));
  assert.ok(adminCardHtml.includes('مشاهدة'));

  const publicDetailHtml = renderToStaticMarkup(
    <PostDetailView post={samplePost} isLiked={true} likeCount={8} />
  );
  assert.match(publicDetailHtml, /post-like-btn--liked/);
  assert.doesNotMatch(publicDetailHtml, /post-views-badge/);

  const adminDetailHtml = renderToStaticMarkup(
    <PostDetailView
      post={samplePost}
      isLiked={true}
      likeCount={8}
      showViewCount={true}
      viewCount={42}
    />
  );
  assert.match(adminDetailHtml, /post-views-badge/);
  assert.ok(adminDetailHtml.includes('42'));

  const feedAdminHtml = renderToStaticMarkup(
    <AnnouncementsFeed
      posts={[samplePost]}
      showViewCount={true}
      adminViewCountsByPostId={{ 102: 42 }}
      likedPostIds={['102']}
      likeCountsByPostId={{ 102: 8 }}
    />
  );
  assert.match(feedAdminHtml, /post-views-badge/);
  assert.match(feedAdminHtml, /post-like-btn--liked/);
  assert.ok(feedAdminHtml.includes('42'));
});

test('PostsAdminPanel displays viewCount and likeCount statistics for every announcement', () => {
  const html = renderToStaticMarkup(
    <PostsAdminPanel
      posts={[
        {
          id: 1,
          title: 'إعلان يوم التراث',
          summary: 'ملخص',
          category: 'upcoming_event',
          publishedAt: '2026-11-24T10:30:00Z',
          mediaLinks: [],
          likeCount: 12,
          viewCount: 85,
        },
      ]}
    />
  );
  assert.ok(html.includes('المشاهدات: 85'), 'Admin panel must show post view count');
  assert.ok(html.includes('المباركات والتأييد: 12'), 'Admin panel must show post support/blessing count');
});

test('styles.css defines emerald solidarity support button and admin view count badge classes', () => {
  const cssPath = path.resolve(process.cwd(), 'src', 'styles.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  assert.match(css, /\.post-like-btn\b/);
  assert.match(css, /\.post-like-btn--liked\b[\s\S]*?#0f766e/);
  assert.match(css, /\.post-views-badge\b/);
});
