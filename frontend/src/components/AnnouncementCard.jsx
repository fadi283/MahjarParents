import React, { useEffect, useRef, useState } from 'react';
import {
  ALLOWED_EXTERNAL_MEDIA_TYPES,
  MEDIA_TYPE_LABELS,
  extractPostMedia,
  sanitizeImageUrl,
} from '../utils/mediaEmbeds.js';
import LazyMediaImage from './LazyMediaImage.jsx';
import MarkdownContent from './MarkdownContent.jsx';
import PostMediaGallery from './PostMediaGallery.jsx';
import { AdminViewCountBadge, PostLikeButton } from './PostLikeButton.jsx';
import ShareActions from './ShareActions.jsx';

export const SUMMARY_PREVIEW_MAX_LENGTH = 1200;
export const SUMMARY_PREVIEW_MAX_LINES = 10;

export const CATEGORY_LABELS = {
  general: 'إعلان عام',
  upcoming_event: 'فعالية قادمة',
  student_activity: 'نشاط طلابي',
  updates: 'مستجدات',
};

export function formatArabicDate(isoDateString) {
  if (!isoDateString) return '';
  const parsed = new Date(isoDateString);
  if (Number.isNaN(parsed.getTime())) {
    return String(isoDateString);
  }
  try {
    return new Intl.DateTimeFormat('ar-EG', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    }).format(parsed);
  } catch {
    return isoDateString.slice(0, 10);
  }
}

/**
 * Compute full text, collapsed preview text, truncation status, and separate details
 * for an announcement card without duplicating truncated summaries.
 */
export function buildAnnouncementTextState(post) {
  const rawSummary = String(post?.summary ?? post?.description ?? '')
    .replace(/\r\n?/g, '\n')
    .trim();
  const rawContent = String(post?.content ?? post?.body ?? post?.details ?? '')
    .replace(/\r\n?/g, '\n')
    .trim();

  let fullText = '';
  let separateDetails = '';

  if (!rawContent || rawContent === rawSummary) {
    fullText = rawSummary;
  } else if (!rawSummary) {
    fullText = rawContent;
  } else {
    const normalizedContent = rawContent.replace(/\s+/g, ' ').trim();
    const normalizedSummaryPrefix = rawSummary
      .replace(/(?:…|\.{3})$/, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (
      normalizedSummaryPrefix.length > 0 &&
      normalizedContent.startsWith(normalizedSummaryPrefix)
    ) {
      fullText = rawContent;
    } else {
      fullText = rawSummary;
      separateDetails = rawContent;
    }
  }

  const lines = fullText ? fullText.split('\n') : [];
  let nonEmptyCount = 0;
  let cutoffLineIndex = lines.length;
  let exceedsLines = false;

  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim().length > 0) {
      nonEmptyCount += 1;
      if (nonEmptyCount > SUMMARY_PREVIEW_MAX_LINES) {
        cutoffLineIndex = i;
        exceedsLines = true;
        break;
      }
    }
  }

  const exceedsUnbrokenLength =
    !exceedsLines && nonEmptyCount <= 2 && fullText.length > SUMMARY_PREVIEW_MAX_LENGTH;

  if (!exceedsLines && !exceedsUnbrokenLength) {
    return {
      fullText,
      previewText: fullText,
      isTruncated: false,
      separateDetails,
    };
  }

  let candidate = exceedsLines
    ? lines.slice(0, cutoffLineIndex).join('\n').trimEnd()
    : fullText;

  if (exceedsUnbrokenLength) {
    const maxSlice = SUMMARY_PREVIEW_MAX_LENGTH - 1;
    const sliced = candidate.slice(0, maxSlice);
    const lastSpace = Math.max(sliced.lastIndexOf(' '), sliced.lastIndexOf('\n'));
    candidate =
      lastSpace >= Math.floor(maxSlice * 0.6) ? sliced.slice(0, lastSpace) : sliced;
    candidate = candidate.trimEnd();
  }

  // Close an unclosed Markdown code fence if truncation happened inside one
  const fenceCount = (candidate.match(/^```/gm) || []).length;
  if (fenceCount % 2 === 1) {
    candidate = `${candidate}\n\`\`\``;
  }

  const lastLine = candidate.split('\n').pop()?.trim() ?? '';
  const skipEllipsis =
    lastLine.startsWith('```') ||
    /^(?:---+|\*\*\*+|___+)$/.test(lastLine) ||
    /(?:…|\.{3})$/.test(candidate);
  const previewText = skipEllipsis ? candidate : `${candidate}…`;

  return {
    fullText,
    previewText,
    isTruncated: true,
    separateDetails,
  };
}

export default function AnnouncementCard({
  post,
  shareBaseUrl,
  initialExpanded = false,
  isLiked = false,
  likeCount,
  isLikeBusy = false,
  onToggleLike,
  showViewCount = false,
  viewCount,
  onPostViewed,
}) {
  const [isExpanded, setIsExpanded] = useState(Boolean(initialExpanded));
  const cardRef = useRef(null);
  const postId = post?.id;

  useEffect(() => {
    if (
      typeof onPostViewed !== 'function' ||
      postId === null ||
      postId === undefined ||
      String(postId).trim() === ''
    ) {
      return undefined;
    }

    if (typeof window === 'undefined') return undefined;

    if (typeof window.IntersectionObserver !== 'function' || !cardRef.current) {
      onPostViewed(postId);
      return undefined;
    }

    let triggered = false;
    const observer = new window.IntersectionObserver(
      (entries) => {
        if (triggered) return;
        const visible = entries.some(
          (entry) => entry.isIntersecting && entry.intersectionRatio > 0
        );
        if (visible) {
          triggered = true;
          onPostViewed(postId);
          observer.disconnect();
        }
      },
      { threshold: 0.05 }
    );
    observer.observe(cardRef.current);
    return () => observer.disconnect();
  }, [postId, onPostViewed]);

  if (!post) return null;

  const resolvedLikeCount =
    typeof likeCount === 'number'
      ? likeCount
      : Number(post.likeCount ?? post.like_count ?? 0) || 0;
  const resolvedViewCount = showViewCount
    ? typeof viewCount === 'number'
      ? viewCount
      : Number(post.viewCount ?? post.view_count ?? 0) || 0
    : null;

  const title = (post.title ?? '').trim();
  const { fullText, previewText, isTruncated, separateDetails } =
    buildAnnouncementTextState(post);
  const displayedText = isExpanded || !isTruncated ? fullText : previewText;
  const category = (post.category ?? 'general').trim();
  const categoryLabel = CATEGORY_LABELS[category] ?? CATEGORY_LABELS.general;
  const publishedAt =
    post.publishedAt ?? post.published_at ?? post.createdAt ?? post.created_at ?? '';
  const eventDate = post.eventDate ?? post.event_date ?? '';
  const rawImageUrl = post.imageUrl ?? post.image_url ?? '';
  const safeImageUrl = sanitizeImageUrl(rawImageUrl);

  const { embeds } = extractPostMedia(post);
  const presentMediaTypes = ALLOWED_EXTERNAL_MEDIA_TYPES.filter((type) =>
    embeds.some((embed) => embed.mediaType === type)
  );

  const formattedPublishedDate = formatArabicDate(publishedAt);
  const formattedEventDate = formatArabicDate(eventDate);

  const postDomId =
    post.id !== null &&
    post.id !== undefined &&
    String(post.id).trim() !== ''
      ? `post-${String(post.id).trim()}`
      : undefined;

  return (
    <article
      ref={cardRef}
      id={postDomId}
      dir="rtl"
      className={`announcement-card announcement-card--${category}`}
      aria-label={`${title} - ${categoryLabel}`}
    >
      <div className="announcement-card__body">
        <div className="announcement-card__meta">
          <span
            className={`announcement-card__badge announcement-card__badge--${category}`}
          >
            {categoryLabel}
          </span>

          {formattedPublishedDate && (
            <time
              className="announcement-card__date"
              dateTime={publishedAt}
            >
              {formattedPublishedDate}
            </time>
          )}
        </div>

        <h3 className="announcement-card__title">{title}</h3>

        <div className="announcement-card__summary-block">
          <MarkdownContent
            content={displayedText}
            className="announcement-card__summary"
          />
          {isTruncated && (
            <button
              type="button"
              className="announcement-card__toggle-btn"
              aria-expanded={isExpanded}
              onClick={() => setIsExpanded((prev) => !prev)}
            >
              {isExpanded ? 'عرض أقل' : 'اقرأ المزيد'}
            </button>
          )}
        </div>

        {formattedEventDate && (
          <div className="announcement-card__event-date">
            <span className="announcement-card__event-label">موعد الفعالية:</span>{' '}
            <time dateTime={eventDate}>{formattedEventDate}</time>
          </div>
        )}

        {safeImageUrl && (
          <div className="announcement-card__media">
            <LazyMediaImage
              src={safeImageUrl}
              alt={title}
              className="announcement-card__image"
            />
          </div>
        )}

        {(separateDetails || embeds.length > 0 || (post.images ?? post.gallery)?.length > 0) && (
          <div className="announcement-card__details">
            {separateDetails && (
              <MarkdownContent
                content={separateDetails}
                className="post-detail__content"
              />
            )}
            <PostMediaGallery
              post={post}
              excludeImageUrls={safeImageUrl ? [safeImageUrl] : []}
            />
          </div>
        )}

        <div className="announcement-card__footer">
          {presentMediaTypes.length > 0 && (
            <div className="announcement-card__media-badges">
              {presentMediaTypes.map((type) => (
                <span
                  key={type}
                  className={`announcement-card__media-pill announcement-card__media-pill--${type}`}
                >
                  {MEDIA_TYPE_LABELS[type]}
                </span>
              ))}
            </div>
          )}

          <div className="announcement-card__actions">
            <PostLikeButton
              postTitle={title}
              isLiked={Boolean(isLiked)}
              likeCount={resolvedLikeCount}
              isBusy={Boolean(isLikeBusy)}
              onToggle={() => {
                if (typeof onToggleLike === 'function') {
                  onToggleLike(post.id);
                }
              }}
            />
            {showViewCount && resolvedViewCount !== null && (
              <AdminViewCountBadge viewCount={resolvedViewCount} />
            )}
            <ShareActions
              item={post}
              entityType="post"
              baseUrl={shareBaseUrl}
              menuAlign="end"
            />
          </div>
        </div>
      </div>
    </article>
  );
}
