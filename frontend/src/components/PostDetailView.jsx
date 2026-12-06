import React, { useEffect, useRef } from 'react';
import { CATEGORY_LABELS, formatArabicDate } from './AnnouncementCard.jsx';
import MarkdownContent from './MarkdownContent.jsx';
import PostMediaGallery from './PostMediaGallery.jsx';
import { AdminViewCountBadge, PostLikeButton } from './PostLikeButton.jsx';
import ShareActions from './ShareActions.jsx';

export function scheduleScrollToPostHeader(
  element,
  { behavior = 'instant', scheduleFrame, cancelFrame, onScrolled } = {}
) {
  if (!element || typeof element.scrollIntoView !== 'function') {
    return () => {};
  }

  let cancelled = false;
  let frameId1 = null;
  let frameId2 = null;

  const performScroll = () => {
    if (cancelled) return;
    try {
      element.scrollIntoView({ behavior, block: 'start' });
    } catch {
      element.scrollIntoView({ behavior: 'auto', block: 'start' });
    }
    if (typeof onScrolled === 'function') {
      onScrolled();
    }
  };

  if (typeof scheduleFrame === 'function') {
    frameId1 = scheduleFrame(performScroll);
    return () => {
      cancelled = true;
      if (frameId1 !== null && typeof cancelFrame === 'function') {
        cancelFrame(frameId1);
      }
    };
  }

  if (
    scheduleFrame === undefined &&
    typeof window !== 'undefined' &&
    typeof window.requestAnimationFrame === 'function'
  ) {
    const cancelRaf =
      typeof cancelFrame === 'function'
        ? cancelFrame
        : typeof window.cancelAnimationFrame === 'function'
          ? window.cancelAnimationFrame.bind(window)
          : null;

    frameId1 = window.requestAnimationFrame(() => {
      if (cancelled) return;
      frameId2 = window.requestAnimationFrame(performScroll);
    });

    return () => {
      cancelled = true;
      if (cancelRaf) {
        if (frameId1 !== null) cancelRaf(frameId1);
        if (frameId2 !== null) cancelRaf(frameId2);
      }
    };
  }

  performScroll();
  return () => {
    cancelled = true;
  };
}

export default function PostDetailView({
  post,
  onClose,
  shareBaseUrl,
  isLiked = false,
  likeCount,
  isLikeBusy = false,
  onToggleLike,
  showViewCount = false,
  viewCount,
  onPostViewed,
}) {
  const postId = post?.id;
  const normalizedPostId =
    postId !== null && postId !== undefined && String(postId).trim() !== ''
      ? String(postId).trim()
      : null;
  const headerRef = useRef(null);
  const lastScrolledPostIdRef = useRef(null);

  useEffect(() => {
    if (typeof onPostViewed === 'function' && normalizedPostId) {
      onPostViewed(postId);
    }
  }, [postId, normalizedPostId, onPostViewed]);

  useEffect(() => {
    if (!normalizedPostId || !headerRef.current) {
      return undefined;
    }
    if (lastScrolledPostIdRef.current === normalizedPostId) {
      return undefined;
    }
    return scheduleScrollToPostHeader(headerRef.current, {
      onScrolled: () => {
        lastScrolledPostIdRef.current = normalizedPostId;
      },
    });
  }, [normalizedPostId]);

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
  const body =
    [post.content, post.body, post.details, post.summary, post.description]
      .find((value) => typeof value === 'string' && value.trim().length > 0)
      ?.trim() ?? '';
  const category = (post.category ?? 'general').trim();
  const categoryLabel = CATEGORY_LABELS[category] ?? CATEGORY_LABELS.general;
  const publishedAt =
    post.publishedAt ?? post.published_at ?? post.createdAt ?? post.created_at ?? '';
  const eventDate = post.eventDate ?? post.event_date ?? '';

  const formattedPublishedDate = formatArabicDate(publishedAt);
  const formattedEventDate = formatArabicDate(eventDate);

  const touchTargetStyle = {
    minHeight: '44px',
    minWidth: '44px',
  };

  const postDomId =
    post.id !== null &&
    post.id !== undefined &&
    String(post.id).trim() !== ''
      ? `post-${String(post.id).trim()}`
      : undefined;

  return (
    <article
      id={postDomId}
      dir="rtl"
      className={`post-detail post-detail--${category}`}
      aria-labelledby="post-detail-title"
    >
      <div className="post-detail__toolbar">
        {typeof onClose === 'function' && (
          <button
            type="button"
            className="post-detail__back-btn"
            style={touchTargetStyle}
            onClick={onClose}
          >
            العودة إلى قائمة الإعلانات
          </button>
        )}
        <ShareActions
          item={post}
          entityType="post"
          baseUrl={shareBaseUrl}
          menuAlign="end"
        />
      </div>

      <header ref={headerRef} className="post-detail__header">
        <div className="post-detail__meta">
          <span
            className={`announcement-card__badge announcement-card__badge--${category}`}
          >
            {categoryLabel}
          </span>

          {formattedPublishedDate && (
            <time
              className="post-detail__date"
              dateTime={publishedAt}
            >
              {formattedPublishedDate}
            </time>
          )}
        </div>

        <h3 id="post-detail-title" className="post-detail__title">
          {title}
        </h3>

        {formattedEventDate && (
          <div className="announcement-card__event-date">
            <span className="announcement-card__event-label">موعد الفعالية:</span>{' '}
            <time dateTime={eventDate}>{formattedEventDate}</time>
          </div>
        )}
      </header>

      {body && <MarkdownContent content={body} className="post-detail__content" />}

      <PostMediaGallery post={post} />

      <div className="post-detail__engagement-bar">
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
      </div>
    </article>
  );
}
