import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  POST_CONTENT_MAX_LENGTH,
  sanitizeAdminText,
  validatePostInput,
} from '../../utils/adminValidation.js';
import {
  parseMarkdownBlocks,
  sanitizeMarkdownHref,
} from '../../utils/markdownParser.js';
import MarkdownContent from '../../components/MarkdownContent.jsx';
import AnnouncementCard from '../../components/AnnouncementCard.jsx';
import PostDetailView from '../../components/PostDetailView.jsx';
import PostsAdminPanel from '../../components/admin/PostsAdminPanel.jsx';

test('validatePostInput accepts up to 100,000 characters and rejects 100,001 characters', () => {
  assert.equal(POST_CONTENT_MAX_LENGTH, 100000);

  const ok = validatePostInput({
    title: 'إعلان مطوّل جداً',
    summary: 'أ'.repeat(100000),
    category: 'general',
  });
  assert.equal(ok.valid, true, '100,000 characters must be accepted');
  assert.equal(ok.payload.summary.length, 100000);

  const tooLong = validatePostInput({
    title: 'إعلان يتجاوز الحد',
    summary: 'أ'.repeat(100001),
    category: 'general',
  });
  assert.equal(tooLong.valid, false, '100,001 characters must be rejected');
  assert.ok(
    tooLong.errors.summary.includes('100,000'),
    'Arabic error message must mention 100,000 character limit'
  );
});

test('validatePostInput preserves safe Markdown blockquotes and formatting while stripping XSS', () => {
  const result = validatePostInput({
    title: 'إعلان منسّق',
    summary:
      '## عنوان فرعي\n\n> اقتباس من اللجنة\n\n**نص مهم** و*مائل* و- عنصر\n\n<script>alert(1)</script>javascript:alert(1) نص > عادي',
    category: 'updates',
  });

  assert.equal(result.valid, true);
  assert.ok(result.payload.summary.includes('## عنوان فرعي'));
  assert.ok(result.payload.summary.includes('> اقتباس من اللجنة'));
  assert.ok(result.payload.summary.includes('**نص مهم**'));
  assert.ok(!result.payload.summary.includes('<script>'));
  assert.ok(!result.payload.summary.toLowerCase().includes('javascript:'));
  assert.ok(!result.payload.summary.includes('نص > عادي'));

  // Default sanitizeAdminText without allowMarkdown still strips '>'
  assert.equal(sanitizeAdminText('> اقتباس', { allowNewlines: true }), 'اقتباس');
});

test('sanitizeMarkdownHref allows only safe protocols and blocks XSS schemes', () => {
  assert.equal(
    sanitizeMarkdownHref('https://mahjar.example.org/page'),
    'https://mahjar.example.org/page'
  );
  assert.equal(sanitizeMarkdownHref('mailto:info@mahjar.org'), 'mailto:info@mahjar.org');
  assert.equal(sanitizeMarkdownHref('tel:+972501234567'), 'tel:+972501234567');
  assert.equal(sanitizeMarkdownHref('javascript:alert(1)'), '');
  assert.equal(sanitizeMarkdownHref('vbscript:msgbox(1)'), '');
  assert.equal(sanitizeMarkdownHref('data:text/html,<script>alert(1)</script>'), '');
});

test('parseMarkdownBlocks and MarkdownContent render headings, bold, italic, lists, blockquotes, links, tables, code, and hr safely', () => {
  const md = [
    '# يوم التراث السنوي',
    '',
    'مرحباً بكم في **مدرسة المحجر** مع *فعاليات متنوعة* و~~موعد قديم~~ و`رمز`.',
    '',
    '> حضوركم يدعم أبناءنا الطلاب.',
    '',
    '- الزاوية التراثية',
    '- عروض طلابية',
    '',
    '1. الاستقبال الساعة 9:00',
    '2. الفعاليات الساعة 9:30',
    '',
    '---',
    '',
    '| النشاط | الوقت |',
    '| --- | --- |',
    '| الاستقبال | 09:00 |',
    '',
    '```',
    'code_line_1',
    '```',
    '',
    '[التسجيل هنا](https://docs.google.com/forms/d/e/test/viewform) و[رابط خبيث](javascript:alert(1))',
  ].join('\n');

  const blocks = parseMarkdownBlocks(md);
  assert.ok(blocks.length >= 7);

  const html = renderToStaticMarkup(<MarkdownContent content={md} />);
  assert.match(html, /<h4[^>]*class="markdown-content__heading markdown-content__heading--1"[^>]*>يوم التراث السنوي<\/h4>/);
  assert.ok(html.includes('<strong>مدرسة المحجر</strong>'));
  assert.ok(html.includes('<em>فعاليات متنوعة</em>'));
  assert.ok(html.includes('<del>موعد قديم</del>'));
  assert.match(html, /<code[^>]*>رمز<\/code>/);
  assert.match(html, /<blockquote>[\s\S]*حضوركم يدعم أبناءنا الطلاب\.[\s\S]*<\/blockquote>/);
  assert.match(html, /<ul>[\s\S]*<li>الزاوية التراثية<\/li>[\s\S]*<li>عروض طلابية<\/li>[\s\S]*<\/ul>/);
  assert.match(html, /<ol>[\s\S]*<li>الاستقبال الساعة 9:00<\/li>[\s\S]*<\/ol>/);
  assert.ok(html.includes('<hr'));
  assert.match(html, /<table>[\s\S]*<th>النشاط<\/th>[\s\S]*<td>09:00<\/td>[\s\S]*<\/table>/);
  assert.match(html, /<pre[^>]*><code>code_line_1<\/code><\/pre>/);
  assert.match(
    html,
    /<a[^>]+href="https:\/\/docs\.google\.com\/forms\/d\/e\/test\/viewform"[^>]+target="_blank"[^>]+rel="noopener noreferrer"[^>]*>التسجيل هنا<\/a>/
  );
  assert.ok(!html.includes('javascript:'), 'Unsafe markdown links must never render javascript: href');
  assert.ok(html.includes('رابط خبيث'), 'Blocked link should gracefully keep its readable text');
});

test('AnnouncementCard and PostDetailView render Markdown content cleanly', () => {
  const mdPost = {
    id: 301,
    title: 'تعميم منسّق',
    summary: '## تفاصيل هامة\n\nيرجى قراءة **التعليمات** التالية:\n- الالتزام بالموعد',
    content: '## تفاصيل هامة\n\nيرجى قراءة **التعليمات** التالية:\n- الالتزام بالموعد',
    category: 'general',
    publishedAt: '2026-12-01T08:00:00Z',
  };

  const cardHtml = renderToStaticMarkup(<AnnouncementCard post={mdPost} />);
  assert.ok(cardHtml.includes('markdown-content'));
  assert.ok(cardHtml.includes('<strong>التعليمات</strong>'));
  assert.ok(cardHtml.includes('<li>الالتزام بالموعد</li>'));

  const detailHtml = renderToStaticMarkup(<PostDetailView post={mdPost} />);
  assert.ok(detailHtml.includes('markdown-content'));
  assert.ok(detailHtml.includes('<strong>التعليمات</strong>'));
  assert.ok(detailHtml.includes('<li>الالتزام بالموعد</li>'));
});

test('PostsAdminPanel shows 100,000 char counter, Markdown preview toggle, truncated long list preview, and full text in editor', () => {
  const longText = `## عنوان طويل\n\n${'فقرة تفصيلية طويلة جداً '.repeat(30)}نهاية النص الكامل`;
  const longPost = {
    id: 501,
    title: 'إعلان طويل',
    summary: longText.slice(0, 200),
    content: longText,
    category: 'general',
    publishedAt: '2026-12-01T08:00:00Z',
    mediaLinks: [],
  };

  const html = renderToStaticMarkup(
    <PostsAdminPanel posts={[longPost]} initialEditingItem={longPost} />
  );

  assert.ok(html.includes('100,000'), 'Admin editor should display 100,000 max length counter');
  assert.ok(html.includes('معاينة التنسيق'), 'Admin editor should offer a Markdown preview toggle');
  assert.ok(
    html.includes('نهاية النص الكامل</textarea>'),
    'Editor textarea must contain the full untruncated Markdown text'
  );

  const descMatch = html.match(/<p class="admin-item__desc">([\s\S]*?)<\/p>/);
  assert.ok(descMatch, 'Admin list item description must render');
  assert.ok(
    descMatch[1].length < longText.length && descMatch[1].endsWith('…'),
    'Very long announcement should show a concise truncated preview in the admin list'
  );
});

test('styles.css defines RTL Markdown typography and character counter classes', () => {
  const cssPath = path.resolve(process.cwd(), 'src', 'styles.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  assert.match(css, /\.markdown-content\b/);
  assert.match(css, /\.markdown-content\s+blockquote\b/);
  assert.match(css, /\.admin-field__counter\b/);
});
