import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  ADMIN_POST_CATEGORY_OPTIONS,
  FORM_TYPE_LABELS,
  FORM_TYPE_OPTIONS,
  sanitizeAdminText,
  validateCommitteeInput,
  validateGoogleFormInput,
  validateGoogleFormUrl,
  validateMediaLinkInput,
  validatePostInput,
} from '../../utils/adminValidation.js';
import {
  ADMIN_TOKEN_STORAGE_KEY,
  AdminApiError,
  createAdminApiClient,
  translateAdminError,
} from '../../utils/adminApi.js';
import {
  moveItemInList,
  movePostInList,
  removeById,
  reorderItemsByDrag,
  reorderPostsByDrag,
  syncMediaLinksIntoPosts,
  upsertCommitteeList,
  upsertFormList,
  upsertMediaLinkList,
  upsertPostList,
} from '../../utils/adminState.js';
import AdminLoginForm from '../../components/admin/AdminLoginForm.jsx';
import CommitteeAdminPanel from '../../components/admin/CommitteeAdminPanel.jsx';
import PostsAdminPanel, { buildPostFormState } from '../../components/admin/PostsAdminPanel.jsx';
import MediaLinksAdminPanel from '../../components/admin/MediaLinksAdminPanel.jsx';
import FormsAdminPanel from '../../components/admin/FormsAdminPanel.jsx';
import AdminDashboard, { ADMIN_SECTIONS } from '../../components/admin/AdminDashboard.jsx';
import App from '../../App.jsx';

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

function makeMockResponse(status, data) {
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
    async text() {
      return JSON.stringify(data);
    },
  };
}

// --- 1. Client-side Validation & XSS/URL Allowlist Tests ---

test('sanitizeAdminText strips dangerous HTML blocks, tags, script URIs, and angle brackets', () => {
  assert.equal(
    sanitizeAdminText('أحمد <script>alert(1)</script> <b>محمود</b>'),
    'أحمد محمود'
  );
  assert.equal(
    sanitizeAdminText('نص <img src=x onerror=alert(1)> آمن <svg onload=alert(1)></svg>'),
    'نص آمن'
  );
  assert.equal(
    sanitizeAdminText('javascript:alert(1) مرحبا'),
    'alert(1) مرحبا'
  );
  assert.equal(
    sanitizeAdminText('السطر الأول\r\n<script>x</script>\nالسطر الثاني', { allowNewlines: true }),
    'السطر الأول\n\nالسطر الثاني'
  );
});

test('sanitizeAdminText preserves paragraph blank lines, collapses 3+ newlines, and trims outer blank lines when allowNewlines is enabled', () => {
  assert.equal(
    sanitizeAdminText('السطر الأول\nالسطر الثاني', { allowNewlines: true }),
    'السطر الأول\nالسطر الثاني'
  );
  assert.equal(
    sanitizeAdminText('فقرة أولى\n\nفقرة ثانية', { allowNewlines: true }),
    'فقرة أولى\n\nفقرة ثانية'
  );
  assert.equal(
    sanitizeAdminText('فقرة   أولى\n   \t  \n\n\n\nفقرة   ثانية', { allowNewlines: true }),
    'فقرة أولى\n\nفقرة ثانية'
  );
  assert.equal(
    sanitizeAdminText('\n\n  \nفقرة أولى\n\nفقرة ثانية\n\n  \n', { allowNewlines: true }),
    'فقرة أولى\n\nفقرة ثانية'
  );
  assert.equal(
    sanitizeAdminText('فقرة 1\r\n\r\nفقرة 2\r\r\rفقرة 3', { allowNewlines: true }),
    'فقرة 1\n\nفقرة 2\n\nفقرة 3'
  );
  assert.equal(
    sanitizeAdminText(
      '<b>عنوان</b>\n\n<script>alert(1)</script>فقرة ثانية\n<img src=x onerror=alert(1)>سطر ثالث',
      { allowNewlines: true }
    ),
    'عنوان\n\nفقرة ثانية\nسطر ثالث'
  );
  assert.equal(sanitizeAdminText('  \n\n \t \n ', { allowNewlines: true }), '');
  assert.equal(
    sanitizeAdminText('<script>alert(1)</script>\n\n<b></b>', { allowNewlines: true }),
    ''
  );
});

test('validateGoogleFormUrl accepts trusted docs.google.com/forms HTTPS URLs, preserves entry params, and rejects untrusted/unsafe URLs', () => {
  const published = validateGoogleFormUrl(
    'https://docs.google.com/forms/d/e/1FAIpQLScAbCdEfGhIjKlMnOpQr/viewform?usp=sf_link&entry.1001=التراث'
  );
  assert.equal(published.valid, true);
  assert.equal(published.provider, 'google_forms');
  assert.equal(published.formId, '1FAIpQLScAbCdEfGhIjKlMnOpQr');
  assert.ok(published.embedUrl.includes('embedded=true'));
  assert.ok(published.embedUrl.includes('entry.1001='));
  assert.ok(!published.embedUrl.includes('usp='));
  assert.equal(
    published.canonicalUrl,
    'https://docs.google.com/forms/d/e/1FAIpQLScAbCdEfGhIjKlMnOpQr/viewform?entry.1001=%D8%A7%D9%84%D8%AA%D8%B1%D8%A7%D8%AB'
  );

  const shortForm = validateGoogleFormUrl(
    'https://docs.google.com/forms/u/0/d/1FAIpQLScAbCdEfGhIjKlMnOpQr'
  );
  assert.equal(shortForm.valid, true);
  assert.equal(
    shortForm.embedUrl,
    'https://docs.google.com/forms/d/1FAIpQLScAbCdEfGhIjKlMnOpQr/viewform?embedded=true'
  );

  const shortGle = validateGoogleFormUrl('https://forms.gle/fajYrbhcTA3xZa8d9');
  assert.equal(shortGle.valid, true);
  assert.equal(shortGle.provider, 'google_forms');
  assert.equal(shortGle.formId, 'fajYrbhcTA3xZa8d9');
  assert.equal(shortGle.canonicalUrl, 'https://forms.gle/fajYrbhcTA3xZa8d9');
  assert.equal(shortGle.embedUrl, 'https://forms.gle/fajYrbhcTA3xZa8d9');

  const shortGleWithQuery = validateGoogleFormUrl(
    'https://forms.gle/fajYrbhcTA3xZa8d9/?usp=sf_link'
  );
  assert.equal(shortGleWithQuery.valid, true);
  assert.equal(shortGleWithQuery.canonicalUrl, 'https://forms.gle/fajYrbhcTA3xZa8d9');
  assert.equal(shortGleWithQuery.embedUrl, 'https://forms.gle/fajYrbhcTA3xZa8d9');

  const rejected = [
    '',
    'http://docs.google.com/forms/d/e/1FAIpQLScAbCdEfGhIjKlMnOpQr/viewform',
    'https://forms.gle.evil.com/fajYrbhcTA3xZa8d9',
    'http://forms.gle/fajYrbhcTA3xZa8d9',
    'https://forms.gle/short',
    'https://forms.gle/fajYrbhcTA3xZa8d9/extra',
    'https://docs.google.com.evil.com/forms/d/e/1FAIpQLScAbCdEfGhIjKlMnOpQr/viewform',
    'https://docs.google.com/document/d/1FAIpQLScAbCdEfGhIjKlMnOpQr/edit',
    'javascript:alert(1)',
    'https://user:pass@docs.google.com/forms/d/e/1FAIpQLScAbCdEfGhIjKlMnOpQr/viewform',
    'https://docs.google.com:8443/forms/d/e/1FAIpQLScAbCdEfGhIjKlMnOpQr/viewform',
    'https://docs.google.com/forms/d/e/../1FAIpQLScAbCdEfGhIjKlMnOpQr/viewform',
  ];

  for (const badUrl of rejected) {
    const res = validateGoogleFormUrl(badUrl);
    assert.equal(res.valid, false, `Expected Google Form URL to be rejected: ${badUrl}`);
    assert.ok(res.error, 'Rejected Google Form URL must provide an Arabic error message');
  }
});

test('validateCommitteeInput sanitizes XSS, validates required/optional fields, and converts displayOrder cleanly', () => {
  const validResult = validateCommitteeInput({
    fullName: 'سمير <b>محمود</b> <script>alert(1)</script> عودة',
    role: 'عضو <img src=x onerror=alert(1)> لجنة',
    responsibilitySummary: 'متابعة <svg onload=alert(1)></svg> الأنشطة الطلابية.',
    email: 'samir@mahjar.org',
    phone: '052-1112233',
    avatarUrl: '/api/media/images/0123456789abcdef.webp',
    displayOrder: '3',
  });

  assert.equal(validResult.valid, true);
  assert.deepEqual(validResult.payload, {
    fullName: 'سمير محمود عودة',
    role: 'عضو لجنة',
    responsibilitySummary: 'متابعة الأنشطة الطلابية.',
    email: 'samir@mahjar.org',
    phone: '052-1112233',
    avatarUrl: '/api/media/images/0123456789abcdef.webp',
    displayOrder: 3,
    isDirectContact: false,
  });

  const emptyOrderResult = validateCommitteeInput({
    fullName: 'نورا خالد',
    role: 'عضو لجنة',
    displayOrder: '   ',
  });
  assert.equal(emptyOrderResult.valid, true);
  assert.equal(emptyOrderResult.payload.displayOrder, null);

  const omittedOrderResult = validateCommitteeInput({
    fullName: 'ليلى حسن',
    role: 'عضو لجنة',
  });
  assert.equal(omittedOrderResult.valid, true);
  assert.equal(
    Object.prototype.hasOwnProperty.call(omittedOrderResult.payload, 'displayOrder'),
    false
  );

  const badCases = [
    { fullName: '<script>alert(1)</script>', role: 'عضو' },
    { fullName: 'س', role: 'عضو لجنة' },
    { fullName: 'عضو صالح', role: 'ع' },
    { fullName: 'عضو صالح', role: 'عضو', email: 'invalid-email' },
    { fullName: 'عضو صالح', role: 'عضو', phone: 'abc' },
    { fullName: 'عضو صالح', role: 'عضو', avatarUrl: 'javascript:alert(1)' },
    { fullName: 'عضو صالح', role: 'عضو', avatarUrl: 'https://example.com/avatar.svg' },
    { fullName: 'عضو صالح', role: 'عضو', avatarUrl: 'https://example.com/clip.mp4' },
    { fullName: 'عضو صالح', role: 'عضو', displayOrder: '0' },
    { fullName: 'عضو صالح', role: 'عضو', displayOrder: '-2' },
    { fullName: 'عضو صالح', role: 'عضو', displayOrder: 'abc' },
  ];

  for (const input of badCases) {
    const res = validateCommitteeInput(input);
    assert.equal(res.valid, false, `Expected invalid committee input: ${JSON.stringify(input)}`);
    assert.ok(Object.keys(res.errors).length > 0);
  }
});

test('validatePostInput validates categories, calendar event dates, safe image URLs, and XSS stripping', () => {
  assert.equal(ADMIN_POST_CATEGORY_OPTIONS.length, 4);

  const valid = validatePostInput({
    title: 'اجتماع <script>alert(1)</script> أولياء الأمور',
    summary: 'دعوة عامة\n<b>لجميع الأهالي</b> للحضور.',
    category: 'upcoming_event',
    eventDate: '2026-12-10',
    imageUrl: 'https://cdn.example.com/flyer.webp',
  });
  assert.equal(valid.valid, true);
  assert.equal(valid.payload.title, 'اجتماع أولياء الأمور');
  assert.equal(valid.payload.summary, 'دعوة عامة\nلجميع الأهالي للحضور.');
  assert.equal(valid.payload.category, 'upcoming_event');
  assert.equal(valid.payload.eventDate, '2026-12-10');
  assert.equal(valid.payload.imageUrl, 'https://cdn.example.com/flyer.webp');
  assert.deepEqual(valid.payload.mediaLinks, []);

  const withMedia = validatePostInput({
    title: 'فعالية يوم التراث',
    summary: 'تفاصيل الفعالية',
    category: 'upcoming_event',
    mediaLinks: [
      '  https://www.facebook.com/reel/1391452396433188  ',
      '',
      'https://youtu.be/dQw4w9WgXcQ',
      'https://youtu.be/dQw4w9WgXcQ',
      'https://cdn.example.org/photos/day.webp',
    ],
  });
  assert.equal(withMedia.valid, true);
  assert.deepEqual(withMedia.payload.mediaLinks, [
    'https://www.facebook.com/reel/1391452396433188',
    'https://youtu.be/dQw4w9WgXcQ',
    'https://cdn.example.org/photos/day.webp',
  ]);

  const invalidCases = [
    { title: '', summary: 'ملخص', category: 'general' },
    { title: 'عنوان', summary: '', category: 'general' },
    { title: 'عنوان', summary: 'ملخص', category: 'unknown_category' },
    { title: 'عنوان', summary: 'ملخص', category: 'general', eventDate: '10-12-2026' },
    { title: 'عنوان', summary: 'ملخص', category: 'general', eventDate: '2026-02-30' },
    { title: 'عنوان', summary: 'ملخص', category: 'general', imageUrl: 'http://insecure.com/a.webp' },
    { title: 'عنوان', summary: 'ملخص', category: 'general', imageUrl: 'javascript:alert(1)' },
    { title: 'عنوان', summary: 'ملخص', category: 'general', imageUrl: 'https://example.com/a.svg' },
    { title: 'عنوان', summary: 'ملخص', category: 'general', mediaLinks: ['https://evil.example.com/video.mp4'] },
    { title: 'عنوان', summary: 'ملخص', category: 'general', mediaLinks: ['http://www.youtube.com/watch?v=dQw4w9WgXcQ'] },
  ];

  for (const input of invalidCases) {
    const res = validatePostInput(input);
    assert.equal(res.valid, false, `Expected invalid post input: ${JSON.stringify(input)}`);
  }
});

test('validateMediaLinkInput accepts allowlisted media URLs, handles optional mediaType/postId, and rejects untrusted/mismatched inputs', () => {
  const autoYouTube = validateMediaLinkInput({
    url: 'https://youtu.be/dQw4w9WgXcQ',
    title: 'كلمة <b>ترحيبية</b>',
    mediaType: '',
    postId: '2',
  });
  assert.equal(autoYouTube.valid, true);
  assert.equal('mediaType' in autoYouTube.payload, false, 'Empty mediaType should be omitted');
  assert.equal(autoYouTube.payload.postId, 2);
  assert.equal(autoYouTube.payload.title, 'كلمة ترحيبية');
  assert.equal(autoYouTube.resolved.provider, 'youtube');

  const standaloneDrive = validateMediaLinkInput({
    url: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQr/view',
    mediaType: 'audio',
    postId: '',
  });
  assert.equal(standaloneDrive.valid, true);
  assert.equal(standaloneDrive.payload.mediaType, 'audio');
  assert.equal(standaloneDrive.payload.postId, null);

  const instaReel = validateMediaLinkInput({
    url: 'https://www.instagram.com/reel/C5AbCdEfGhI/',
    mediaType: 'reel',
    postId: '1',
  });
  assert.equal(instaReel.valid, true);
  assert.equal(instaReel.resolved.mediaType, 'reel');
  assert.equal(instaReel.resolved.provider, 'instagram');

  const xPost = validateMediaLinkInput({
    url: 'https://x.com/mahjar_school/status/1800123456789012345',
    mediaType: 'post',
    postId: '1',
  });
  assert.equal(xPost.valid, true);
  assert.equal(xPost.resolved.mediaType, 'post');
  assert.equal(xPost.resolved.renderMode, 'card');

  const extImage = validateMediaLinkInput({
    url: 'https://cdn.example.org/gallery/heritage.webp',
    mediaType: 'image',
    postId: '1',
  });
  assert.equal(extImage.valid, true);
  assert.equal(extImage.resolved.mediaType, 'image');
  assert.equal(extImage.resolved.renderMode, 'image');

  const rejected = [
    { url: 'https://evil.example.com/video.mp4' },
    { url: 'http://www.youtube.com/watch?v=dQw4w9WgXcQ' },
    { url: 'javascript:alert(1)' },
    { url: 'https://soundcloud.com/school/anthem', mediaType: 'video' },
    { url: 'https://youtu.be/dQw4w9WgXcQ', postId: '0' },
    { url: 'https://youtu.be/dQw4w9WgXcQ', postId: 'abc' },
  ];

  for (const input of rejected) {
    const res = validateMediaLinkInput(input);
    assert.equal(res.valid, false, `Expected invalid media link: ${JSON.stringify(input)}`);
  }
});

test('validateGoogleFormInput validates formType, title, description, embedUrl, strict boolean active, and displayOrder', () => {
  assert.deepEqual(FORM_TYPE_OPTIONS.map((item) => item.id), [
    'feedback',
    'help_request',
    'event_registration',
  ]);
  assert.ok(FORM_TYPE_LABELS.feedback);

  const valid = validateGoogleFormInput({
    formType: 'event_registration',
    title: 'التسجيل <script>x</script> في الفعالية',
    description: 'يرجى <b>التسجيل</b> قبل الخميس.',
    embedUrl: 'https://docs.google.com/forms/d/e/1FAIpQLSeValidForm123456/viewform',
    active: false,
    displayOrder: '4',
  });
  assert.equal(valid.valid, true);
  assert.deepEqual(valid.payload, {
    formType: 'event_registration',
    title: 'التسجيل في الفعالية',
    description: 'يرجى التسجيل قبل الخميس.',
    embedUrl: 'https://docs.google.com/forms/d/e/1FAIpQLSeValidForm123456/viewform?embedded=true',
    active: false,
    displayOrder: 4,
  });

  const omittedOrderValid = validateGoogleFormInput({
    formType: 'feedback',
    title: 'استمارة دون رقم ترتيب',
    embedUrl: 'https://docs.google.com/forms/d/e/1FAIpQLSeValidForm123456/viewform',
    active: true,
  });
  assert.equal(omittedOrderValid.valid, true);
  assert.equal(
    Object.prototype.hasOwnProperty.call(omittedOrderValid.payload, 'displayOrder'),
    false
  );

  const invalid = validateGoogleFormInput({
    formType: 'invalid_type',
    title: 'س',
    embedUrl: 'https://evil.com/form',
    active: 'yes',
    displayOrder: '-1',
  });
  assert.equal(invalid.valid, false);
  assert.ok(invalid.errors.formType);
  assert.ok(invalid.errors.title);
  assert.ok(invalid.errors.embedUrl);
  assert.ok(invalid.errors.active);
  assert.ok(invalid.errors.displayOrder);
});

// --- 2. Authenticated Admin API Client Tests ---

test('createAdminApiClient manages login, Bearer token storage, session checks, logout, and 401 token eviction', async () => {
  const calls = [];
  const storage = createMemoryStorage();
  let mode = 'ok';

  const mockFetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url === '/api/admin/auth/login') {
      return makeMockResponse(200, {
        authenticated: true,
        username: 'admin',
        token: 'signed-bearer-token-123',
        tokenType: 'Bearer',
        expiresIn: 3600,
      });
    }
    if (url === '/api/admin/auth/me' && mode === 'expired') {
      return makeMockResponse(401, {
        error: 'Admin authentication token has expired.',
        code: 'TOKEN_EXPIRED',
      });
    }
    if (url === '/api/admin/auth/me') {
      return makeMockResponse(200, {
        authenticated: true,
        username: 'admin',
        authMethod: 'bearer',
      });
    }
    if (url === '/api/admin/auth/logout') {
      return makeMockResponse(200, { authenticated: false, loggedOut: true });
    }
    return makeMockResponse(200, []);
  };

  const api = createAdminApiClient({ fetchImpl: mockFetch, storage });

  const loginRes = await api.login('admin', 'secret');
  assert.equal(loginRes.authenticated, true);
  assert.equal(storage.getItem(ADMIN_TOKEN_STORAGE_KEY), 'signed-bearer-token-123');
  assert.equal(calls[0].options.credentials, 'include');

  const meRes = await api.getSession();
  assert.equal(meRes.username, 'admin');
  assert.equal(calls[1].options.headers.Authorization, 'Bearer signed-bearer-token-123');
  assert.equal(calls[1].options.credentials, 'include');

  mode = 'expired';
  await assert.rejects(
    () => api.getSession(),
    (err) => err instanceof AdminApiError && err.status === 401 && err.isAuthError === true
  );
  assert.equal(storage.getItem(ADMIN_TOKEN_STORAGE_KEY), null, '401 must clear stored token');

  await api.login('admin', 'secret');
  assert.equal(storage.getItem(ADMIN_TOKEN_STORAGE_KEY), 'signed-bearer-token-123');
  await api.logout();
  assert.equal(storage.getItem(ADMIN_TOKEN_STORAGE_KEY), null, 'logout must clear stored token');
});

test('createAdminApiClient retries transient 502/503/504/network errors on safe GET and login, never on 401/500/mutations', async () => {
  const storage = createMemoryStorage({ [ADMIN_TOKEN_STORAGE_KEY]: 'tok-123' });
  let postsAttempts = 0;
  let loginAttempts = 0;
  let createAttempts = 0;

  const mockFetch = async (url, options = {}) => {
    if (url === '/api/admin/posts' && options.method === 'GET') {
      postsAttempts += 1;
      if (postsAttempts === 1) throw new TypeError('network down');
      if (postsAttempts === 2) return makeMockResponse(503, { error: 'starting' });
      return makeMockResponse(200, [{ id: 1, title: 'منشور' }]);
    }
    if (url === '/api/admin/auth/login') {
      loginAttempts += 1;
      if (loginAttempts === 1) return makeMockResponse(502, { error: 'bad gateway' });
      return makeMockResponse(200, { authenticated: true, username: 'admin', token: 'new-tok' });
    }
    if (url === '/api/admin/posts' && options.method === 'POST') {
      createAttempts += 1;
      return makeMockResponse(503, { error: 'unavailable' });
    }
    if (url === '/api/admin/committee' && options.method === 'GET') {
      return makeMockResponse(500, { error: 'server error' });
    }
    return makeMockResponse(200, {});
  };

  const api = createAdminApiClient({
    fetchImpl: mockFetch,
    storage,
    retryDelaysMs: [1, 1],
    sleepImpl: async () => {},
  });

  const posts = await api.listPosts();
  assert.equal(postsAttempts, 3);
  assert.equal(posts.length, 1);

  const loginRes = await api.login('admin', 'secret');
  assert.equal(loginAttempts, 2);
  assert.equal(loginRes.token, 'new-tok');

  await assert.rejects(() => api.createPost({ title: 'اختبار' }), (err) => err.status === 503);
  assert.equal(createAttempts, 1, 'POST mutations must not be retried');

  await assert.rejects(() => api.listCommittee(), (err) => err.status === 500);
});

test('createAdminApiClient calls exact Flask CRUD and image upload endpoints', async () => {
  const calls = [];
  const storage = createMemoryStorage({ [ADMIN_TOKEN_STORAGE_KEY]: 'tok-abc' });

  const mockFetch = async (url, options = {}) => {
    calls.push({ url, options });
    return makeMockResponse(200, { ok: true });
  };

  const api = createAdminApiClient({ fetchImpl: mockFetch, storage });

  await api.listCommittee();
  await api.createCommitteeMember({ fullName: 'أحمد', role: 'عضو' });
  await api.updateCommitteeMember(5, { role: 'نائب' });
  await api.deleteCommitteeMember(5);

  await api.listPosts();
  await api.createPost({ title: 'إعلان', summary: 'ملخص', category: 'general' });
  await api.updatePost(9, { title: 'معدل' });
  await api.deletePost(9);

  await api.listMediaLinks();
  await api.listMediaLinks(9);
  await api.createMediaLink({ url: 'https://youtu.be/dQw4w9WgXcQ' });
  await api.updateMediaLink(3, { title: 'فيديو' });
  await api.deleteMediaLink(3);

  await api.listForms();
  await api.createForm({ formType: 'feedback', title: 'رأي', embedUrl: 'https://docs.google.com/forms/d/e/1234567890ab/viewform' });
  await api.updateForm(2, { active: false });
  await api.deleteForm(2);

  await api.uploadImage({ name: 'photo.png' });

  const expected = [
    ['GET', '/api/admin/committee'],
    ['POST', '/api/admin/committee'],
    ['PUT', '/api/admin/committee/5'],
    ['DELETE', '/api/admin/committee/5'],
    ['GET', '/api/admin/posts'],
    ['POST', '/api/admin/posts'],
    ['PUT', '/api/admin/posts/9'],
    ['DELETE', '/api/admin/posts/9'],
    ['GET', '/api/admin/media-links'],
    ['GET', '/api/admin/media-links?post_id=9'],
    ['POST', '/api/admin/media-links'],
    ['PUT', '/api/admin/media-links/3'],
    ['DELETE', '/api/admin/media-links/3'],
    ['GET', '/api/admin/forms'],
    ['POST', '/api/admin/forms'],
    ['PUT', '/api/admin/forms/2'],
    ['DELETE', '/api/admin/forms/2'],
    ['POST', '/api/media/images'],
  ];

  assert.equal(calls.length, expected.length);
  expected.forEach(([method, url], index) => {
    assert.equal(calls[index].options.method, method);
    assert.equal(calls[index].url, url);
    assert.equal(calls[index].options.headers.Authorization, 'Bearer tok-abc');
  });
  assert.ok(calls[calls.length - 1].options.body instanceof FormData);
});

test('translateAdminError maps backend error codes to Arabic messages', () => {
  assert.ok(translateAdminError({ code: 'INVALID_CREDENTIALS' }).includes('اسم المستخدم'));
  assert.ok(translateAdminError({ code: 'TOKEN_EXPIRED' }).includes('انتهت'));
  assert.ok(translateAdminError({ code: 'UNTRUSTED_FORM_DOMAIN' }).includes('Google Forms'));
  assert.ok(translateAdminError({ code: 'UNTRUSTED_MEDIA_DOMAIN' }).includes('المعتمدة'));
  assert.ok(translateAdminError({ code: 'RAW_AV_NOT_ALLOWED' }).includes('خارجياً'));
  assert.ok(translateAdminError({ code: 'FILE_TOO_LARGE' }).includes('حجم'));
});

// --- 3. Pure Admin State Helpers Tests ---

test('adminState helpers upsert, remove, order, and sync media links into posts', () => {
  const committee = upsertCommitteeList(
    [{ id: 1, fullName: 'ب', role: 'عضو', displayOrder: 2 }],
    { id: 2, fullName: 'أ', role: 'رئيس', displayOrder: 1 }
  );
  assert.deepEqual(committee.map((m) => m.id), [2, 1]);

  const posts = upsertPostList(
    [{ id: 1, title: 'قديم', publishedAt: '2026-11-01T08:00:00Z' }],
    { id: 2, title: 'جديد', publishedAt: '2026-11-24T08:00:00Z' }
  );
  assert.deepEqual(posts.map((p) => p.id), [2, 1]);

  const media = upsertMediaLinkList(
    [{ id: 10, postId: 1, title: 'أول' }],
    { id: 10, postId: 2, title: 'محدّث' }
  );
  assert.equal(media.length, 1);
  assert.equal(media[0].postId, 2);

  const syncedPosts = syncMediaLinksIntoPosts(posts, media);
  assert.equal(syncedPosts[0].mediaLinks.length, 1);
  assert.equal(syncedPosts[0].mediaLinks[0].title, 'محدّث');
  assert.equal(syncedPosts[1].mediaLinks.length, 0);

  const forms = upsertFormList(
    [
      { id: 1, title: 'أول قديم', displayOrder: 1 },
      { id: 2, title: 'ثان قديم', displayOrder: 2 },
    ],
    { id: 3, title: 'جديد بالبداية', displayOrder: 1 }
  );
  assert.deepEqual(forms.map((f) => f.id), [3, 1, 2]);
  assert.deepEqual(forms.map((f) => f.displayOrder), [1, 2, 3]);

  assert.deepEqual(removeById(forms, 3).map((f) => f.id), [1, 2]);

  const movedFormUp = moveItemInList(forms, 2, 'up');
  assert.equal(movedFormUp.moved, true);
  assert.deepEqual(movedFormUp.orderedIds, [3, 2, 1]);
  assert.deepEqual(movedFormUp.nextItems.map((f) => f.displayOrder), [1, 2, 3]);

  const draggedCommittee = reorderItemsByDrag(
    [
      { id: 10, fullName: 'أ', displayOrder: 1 },
      { id: 20, fullName: 'ب', displayOrder: 2 },
      { id: 30, fullName: 'ج', displayOrder: 3 },
    ],
    30,
    10
  );
  assert.equal(draggedCommittee.moved, true);
  assert.deepEqual(draggedCommittee.orderedIds, [30, 10, 20]);
  assert.deepEqual(draggedCommittee.nextItems.map((m) => m.displayOrder), [1, 2, 3]);

  const customOrderedPosts = upsertPostList(
    [
      { id: 1, title: 'أول', displayOrder: 2, publishedAt: '2026-11-24T08:00:00Z' },
      { id: 2, title: 'ثاني', displayOrder: 1, publishedAt: '2026-11-01T08:00:00Z' },
    ],
    { id: 3, title: 'ثالث', displayOrder: 3, publishedAt: '2026-11-25T08:00:00Z' }
  );
  assert.deepEqual(customOrderedPosts.map((p) => p.id), [2, 1, 3]);

  const movedUp = movePostInList(customOrderedPosts, 1, 'up');
  assert.equal(movedUp.moved, true);
  assert.deepEqual(movedUp.orderedIds, [1, 2, 3]);
  assert.deepEqual(movedUp.nextPosts.map((p) => p.displayOrder), [1, 2, 3]);

  const movedTopUp = movePostInList(customOrderedPosts, 2, 'up');
  assert.equal(movedTopUp.moved, false);

  const movedDown = movePostInList(customOrderedPosts, 2, 'down');
  assert.equal(movedDown.moved, true);
  assert.deepEqual(movedDown.orderedIds, [1, 2, 3]);

  const draggedToTop = reorderPostsByDrag(customOrderedPosts, 3, 2);
  assert.equal(draggedToTop.moved, true);
  assert.deepEqual(draggedToTop.orderedIds, [3, 2, 1]);
  assert.deepEqual(draggedToTop.nextPosts.map((p) => p.displayOrder), [1, 2, 3]);

  const draggedToBottom = reorderPostsByDrag(customOrderedPosts, 2, 3);
  assert.equal(draggedToBottom.moved, true);
  assert.deepEqual(draggedToBottom.orderedIds, [1, 3, 2]);

  assert.equal(reorderPostsByDrag(customOrderedPosts, 2, 2).moved, false);
  assert.equal(reorderPostsByDrag(customOrderedPosts, 999, 2).moved, false);
});

test('createAdminApiClient reorder endpoints send PUT requests with ordered IDs', async () => {
  const calls = [];
  const storage = createMemoryStorage({ [ADMIN_TOKEN_STORAGE_KEY]: 'tok-reorder' });
  const mockFetch = async (url, options = {}) => {
    calls.push({ url, options });
    return makeMockResponse(200, []);
  };
  const api = createAdminApiClient({ fetchImpl: mockFetch, storage });
  await api.reorderPosts([3, 1, 2]);
  await api.reorderCommittee([4, 2, 1]);
  await api.reorderForms([5, 3, 1]);

  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, '/api/admin/posts/reorder');
  assert.equal(calls[0].options.method, 'PUT');
  assert.equal(calls[0].options.body, JSON.stringify({ postIds: [3, 1, 2] }));

  assert.equal(calls[1].url, '/api/admin/committee/reorder');
  assert.equal(calls[1].options.method, 'PUT');
  assert.equal(calls[1].options.body, JSON.stringify({ memberIds: [4, 2, 1] }));

  assert.equal(calls[2].url, '/api/admin/forms/reorder');
  assert.equal(calls[2].options.method, 'PUT');
  assert.equal(calls[2].options.body, JSON.stringify({ formIds: [5, 3, 1] }));
});

// --- 4. React SSR & Protected Admin UI Tests ---

test('AdminLoginForm renders accessible RTL login form with >= 44x44px submit button', () => {
  const html = renderToStaticMarkup(
    <AdminLoginForm onLogin={() => {}} onCancel={() => {}} error="بيانات الدخول غير صحيحة." />
  );

  assert.match(html, /dir="rtl"/);
  assert.ok(html.includes('تسجيل الدخول إلى لوحة الإدارة'));
  assert.match(html, /<label[^>]*for="admin-username"/);
  assert.match(html, /<input[^>]*id="admin-username"/);
  assert.match(html, /<label[^>]*for="admin-password"/);
  assert.match(html, /<input[^>]*id="admin-password"[^>]*type="password"/);
  assert.ok(html.includes('بيانات الدخول غير صحيحة.'));
  assert.match(html, /role="alert"/);
  assert.match(html, /min-height:\s*44px/);
  assert.match(html, /min-width:\s*44px/);
});

test('Unauthenticated AdminDashboard strictly hides all CRUD tabs, forms, and management panels', () => {
  const html = renderToStaticMarkup(<AdminDashboard />);

  assert.match(html, /dir="rtl"/);
  assert.ok(html.includes('تسجيل الدخول إلى لوحة الإدارة'));
  assert.doesNotMatch(html, /role="tablist"/);
  assert.doesNotMatch(html, /class="admin-panel"/);
  assert.ok(!html.includes('إضافة عضو لجنة جديد'));
  assert.ok(!html.includes('إضافة إعلان أو فعالية جديدة'));
  assert.ok(!html.includes('إضافة رابط وسائط خارجي'));
  assert.ok(!html.includes('إضافة رابط Google Form جديد'));
  assert.ok(!html.includes('حفظ التعديلات'));
  assert.ok(!html.includes('تأكيد الحذف'));
});

test('Authenticated AdminDashboard renders header, logout, 3 accessible tabs without separate media tab, and active section content', () => {
  assert.equal(ADMIN_SECTIONS.length, 3);
  assert.deepEqual(
    ADMIN_SECTIONS.map((section) => section.id),
    ['committee', 'posts', 'forms']
  );

  const initialData = {
    committee: [
      { id: 1, fullName: 'فادي وليد اغبارية', role: 'رئيس لجنة أولياء أمور الطلاب', email: 'Egb.fadi@gmail.com' },
    ],
    posts: [
      {
        id: 1,
        title: 'يوم التراث والهوية',
        summary: 'ملخص',
        category: 'upcoming_event',
        mediaLinks: [
          {
            id: 1,
            postId: 1,
            mediaType: 'video',
            provider: 'youtube',
            canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          },
        ],
      },
    ],
    forms: [
      {
        id: 1,
        formType: 'feedback',
        title: 'نموذج إبداء الرأي',
        description: 'وصف النموذج',
        embedUrl: 'https://docs.google.com/forms/d/e/1FAIpQLScMahjarFeedbackDefault01/viewform?embedded=true',
        active: true,
        displayOrder: 1,
      },
    ],
  };

  const baseHtml = renderToStaticMarkup(
    <AdminDashboard
      initialAuth={{ authenticated: true, username: 'admin' }}
      initialData={initialData}
      initialSection="committee"
      onExitAdmin={() => {}}
    />
  );

  assert.match(baseHtml, /dir="rtl"/);
  assert.ok(baseHtml.includes('لوحة إدارة محتوى اللجنة'));
  assert.ok(baseHtml.includes('admin'));
  assert.ok(baseHtml.includes('تسجيل الخروج'));
  assert.ok(baseHtml.includes('العودة للمنصة'));
  assert.match(baseHtml, /role="tablist"/);
  assert.ok(baseHtml.includes('أعضاء اللجنة'));
  assert.ok(baseHtml.includes('الإعلانات والفعاليات'));
  assert.ok(!baseHtml.includes('روابط الوسائط'));
  assert.ok(baseHtml.includes('نماذج Google Forms'));
  assert.ok(baseHtml.includes('فادي وليد اغبارية'));
  assert.match(baseHtml, /min-height:\s*44px/);
  assert.match(baseHtml, /min-width:\s*44px/);

  const postsHtml = renderToStaticMarkup(
    <AdminDashboard
      initialAuth={{ authenticated: true, username: 'admin' }}
      initialData={initialData}
      initialSection="posts"
    />
  );
  assert.ok(postsHtml.includes('يوم التراث والهوية'));
  assert.ok(postsHtml.includes('إضافة إعلان أو فعالية جديدة'));
  assert.ok(postsHtml.includes('روابط الوسائط الخارجية (اختياري)'));
  assert.ok(postsHtml.includes('id="post-media-link-0"'));
  assert.ok(postsHtml.includes('+ إضافة رابط وسائط آخر'));
  assert.ok(!postsHtml.includes('id="media-type"'));
  assert.ok(!postsHtml.includes('id="media-title"'));

  const formsHtml = renderToStaticMarkup(
    <AdminDashboard
      initialAuth={{ authenticated: true, username: 'admin' }}
      initialData={initialData}
      initialSection="forms"
    />
  );
  assert.ok(formsHtml.includes('نموذج إبداء الرأي'));
  assert.ok(formsHtml.includes('إضافة رابط Google Form جديد'));
});

test('Admin CRUD panels support edit mode with save/cancel actions and accessible buttons', () => {
  const committeeEditHtml = renderToStaticMarkup(
    <CommitteeAdminPanel
      members={[
        { id: 1, fullName: 'عضو أول', role: 'عضو لجنة' },
        { id: 2, fullName: 'عضو ثان', role: 'نائب الرئيس' },
      ]}
      initialEditingItem={{ id: 1, fullName: 'عضو أول', role: 'عضو لجنة', email: 'a@b.com' }}
    />
  );
  assert.ok(committeeEditHtml.includes('حفظ التعديلات'));
  assert.ok(committeeEditHtml.includes('إلغاء التعديل'));
  assert.ok(committeeEditHtml.includes('value="عضو أول"'));
  assert.ok(!committeeEditHtml.includes('id="committee-order"'));
  assert.ok(committeeEditHtml.includes('draggable="true"'));
  assert.ok(committeeEditHtml.includes('data-member-id="1"'));
  assert.ok(committeeEditHtml.includes('data-member-id="2"'));
  assert.ok(committeeEditHtml.includes('admin-drag-handle'));
  assert.ok(committeeEditHtml.includes('اسحب عضو اللجنة وأفلته لتغيير ترتيبه في دليل اللجنة.'));
  assert.ok(committeeEditHtml.includes('اسحب لتغيير ترتيب عضو اللجنة عضو أول'));
  assert.ok(committeeEditHtml.includes('اسحب لتغيير ترتيب عضو اللجنة عضو ثان'));

  const postEditHtml = renderToStaticMarkup(
    <PostsAdminPanel
      posts={[
        {
          id: 2,
          title: 'عنوان قديم',
          summary: 'ملخص',
          category: 'general',
          mediaLinks: [{ canonicalUrl: 'https://www.facebook.com/reel/1391452396433188' }],
        },
        {
          id: 3,
          title: 'إعلان ثاني',
          summary: 'ملخص ثاني',
          category: 'updates',
        },
      ]}
      initialEditingItem={{
        id: 2,
        title: 'عنوان قديم',
        summary: 'ملخص',
        category: 'general',
        mediaLinks: [{ canonicalUrl: 'https://www.facebook.com/reel/1391452396433188' }],
      }}
    />
  );
  assert.ok(postEditHtml.includes('حفظ التعديلات'));
  assert.ok(postEditHtml.includes('value="عنوان قديم"'));
  assert.ok(postEditHtml.includes('value="https://www.facebook.com/reel/1391452396433188"'));
  assert.ok(postEditHtml.includes('draggable="true"'));
  assert.ok(postEditHtml.includes('data-post-id="2"'));
  assert.ok(postEditHtml.includes('data-post-id="3"'));
  assert.ok(postEditHtml.includes('admin-drag-handle'));
  assert.ok(postEditHtml.includes('اسحب الإعلان وأفلته لتغيير ترتيبه في لوحة الإعلانات.'));
  assert.ok(postEditHtml.includes('اسحب لتغيير ترتيب الإعلان عنوان قديم'));
  assert.ok(postEditHtml.includes('اسحب لتغيير ترتيب الإعلان إعلان ثاني'));
  assert.ok(!postEditHtml.includes('↑ للأعلى'));
  assert.ok(!postEditHtml.includes('↓ للأسفل'));
  assert.ok(!postEditHtml.includes('id="media-type"'));
  assert.ok(!postEditHtml.includes('id="media-title"'));

  const mediaEditHtml = renderToStaticMarkup(
    <MediaLinksAdminPanel
      mediaLinks={[{ id: 3, postId: 2, title: 'رابط', mediaType: 'video', canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }]}
      posts={[{ id: 2, title: 'عنوان قديم' }]}
      initialEditingItem={{ id: 3, postId: 2, title: 'رابط', mediaType: 'video', canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }}
    />
  );
  assert.ok(mediaEditHtml.includes('حفظ التعديلات'));
  assert.ok(mediaEditHtml.includes('value="https://www.youtube.com/watch?v=dQw4w9WgXcQ"'));
  assert.ok(mediaEditHtml.includes('value="reel"'));
  assert.ok(mediaEditHtml.includes('value="post"'));
  assert.ok(mediaEditHtml.includes('value="image"'));

  const formEditHtml = renderToStaticMarkup(
    <FormsAdminPanel
      forms={[
        { id: 4, formType: 'feedback', title: 'استمارة', embedUrl: 'https://docs.google.com/forms/d/e/1234567890ab/viewform?embedded=true', active: true },
        { id: 5, formType: 'help_request', title: 'استمارة ثانية', embedUrl: 'https://docs.google.com/forms/d/e/1234567890cd/viewform?embedded=true', active: true },
      ]}
      initialEditingItem={{ id: 4, formType: 'feedback', title: 'استمارة', embedUrl: 'https://docs.google.com/forms/d/e/1234567890ab/viewform?embedded=true', active: true }}
    />
  );
  assert.ok(formEditHtml.includes('حفظ التعديلات'));
  assert.ok(formEditHtml.includes('value="استمارة"'));
  assert.ok(!formEditHtml.includes('id="form-order"'));
  assert.ok(formEditHtml.includes('draggable="true"'));
  assert.ok(formEditHtml.includes('data-form-id="4"'));
  assert.ok(formEditHtml.includes('data-form-id="5"'));
  assert.ok(formEditHtml.includes('admin-drag-handle'));
  assert.ok(formEditHtml.includes('اسحب النموذج وأفلته لتغيير ترتيبه في صفحة التواصل والمشاركة.'));
  assert.ok(formEditHtml.includes('اسحب لتغيير ترتيب النموذج استمارة'));
  assert.ok(formEditHtml.includes('اسحب لتغيير ترتيب النموذج استمارة ثانية'));
});

test('App renders public view with accessible admin entry button and renders protected admin login when initialView="admin"', () => {
  const publicHtml = renderToStaticMarkup(<App />);
  assert.match(publicHtml, /dir="rtl"/);
  assert.ok(publicHtml.includes('لوحة الإدارة'));
  assert.ok(publicHtml.includes('لوحة الإعلانات والفعاليات'));

  const adminHtml = renderToStaticMarkup(<App initialView="admin" />);
  assert.match(adminHtml, /dir="rtl"/);
  assert.ok(adminHtml.includes('تسجيل الدخول إلى لوحة الإدارة'));
  assert.doesNotMatch(adminHtml, /role="tablist"/);
});

test('styles.css defines mobile-first admin layout and responsive desktop breakpoints', () => {
  const cssPath = path.resolve(process.cwd(), 'src/styles.css');
  const cssContent = fs.readFileSync(cssPath, 'utf-8');

  assert.match(cssContent, /\.admin-panel\b/);
  assert.match(cssContent, /\.admin-form__grid\s*\{[^}]*grid-template-columns:\s*1fr/);
  assert.match(
    cssContent,
    /@media\s*\(min-width:\s*640px\)[\s\S]*?\.admin-form__grid\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*1fr\)/
  );
  assert.match(cssContent, /\.admin-item__desc\s*\{[^}]*white-space:\s*pre-line\s*;/s);
});

test('PostsAdminPanel and validatePostInput preserve paragraphs across create, reload/re-edit, save, and admin list display', () => {
  const createdInput = {
    title: 'إعلان متعدد الفقرات',
    category: 'general',
    summary:
      '\n\n<b>الفقرة الأولى:</b> اجتماع أولياء الأمور يوم الخميس.\nيرجى الحضور في الوقت المحدد.\n\n\n\n<script>alert(1)</script>الفقرة الثانية: مراجعة خطة الفعاليات المدرسية.\n\n  \n',
  };
  const createValidation = validatePostInput(createdInput);
  assert.equal(createValidation.valid, true);
  const expectedParagraphs =
    'الفقرة الأولى: اجتماع أولياء الأمور يوم الخميس.\nيرجى الحضور في الوقت المحدد.\n\nالفقرة الثانية: مراجعة خطة الفعاليات المدرسية.';
  assert.equal(createValidation.payload.summary, expectedParagraphs);

  const reloadedPost = {
    id: 77,
    title: createValidation.payload.title,
    category: 'general',
    summary: 'الفقرة الأولى: اجتماع أولياء الأمور يوم الخميس…',
    content: createValidation.payload.summary,
  };

  const hydratedState = buildPostFormState(reloadedPost);
  assert.equal(hydratedState.summary, expectedParagraphs);

  const fallbackSummaryState = buildPostFormState({
    id: 78,
    title: 'إعلان احتياطي',
    content: '',
    summary: 'سطر أول\n\nسطر ثان',
  });
  assert.equal(fallbackSummaryState.summary, 'سطر أول\n\nسطر ثان');

  const fallbackDescriptionState = buildPostFormState({
    id: 79,
    title: 'إعلان وصف',
    description: 'وصف أول\n\nوصف ثان',
  });
  assert.equal(fallbackDescriptionState.summary, 'وصف أول\n\nوصف ثان');

  const panelHtml = renderToStaticMarkup(
    <PostsAdminPanel posts={[reloadedPost]} initialEditingItem={reloadedPost} />
  );
  assert.ok(panelHtml.includes(`>${expectedParagraphs}</textarea>`));
  assert.ok(panelHtml.includes(`<p class="admin-item__desc">${expectedParagraphs}</p>`));

  const resavedValidation = validatePostInput({
    ...hydratedState,
    summary: `${hydratedState.summary}\n\nالفقرة الثالثة: ملاحظة ختامية.`,
  });
  assert.equal(resavedValidation.valid, true);
  assert.equal(
    resavedValidation.payload.summary,
    `${expectedParagraphs}\n\nالفقرة الثالثة: ملاحظة ختامية.`
  );
});

test('AdminDashboard and App keep onDataChanged callback stable to prevent infinite session-bootstrap loops', () => {
  const dashboardSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/admin/AdminDashboard.jsx'),
    'utf-8'
  );
  const appSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/App.jsx'),
    'utf-8'
  );

  assert.match(dashboardSrc, /useRef\(onDataChanged\)/);
  assert.doesNotMatch(dashboardSrc, /\[onDataChanged\]/);
  assert.doesNotMatch(dashboardSrc, /syncMediaLinksIntoPosts/);
  assert.match(appSrc, /const handleAdminDataChanged = useCallback\(/);
});
