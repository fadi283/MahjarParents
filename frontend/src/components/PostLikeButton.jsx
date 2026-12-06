import React from 'react';

const TOUCH_TARGET_STYLE = {
  minHeight: '44px',
  minWidth: '44px',
};

export function PostLikeButton({
  postTitle = '',
  isLiked = false,
  likeCount = 0,
  isBusy = false,
  onToggle,
}) {
  const safeCount =
    Number.isFinite(Number(likeCount)) && Number(likeCount) > 0
      ? Math.floor(Number(likeCount))
      : 0;

  const ariaLabel = isLiked
    ? `إلغاء الإعجاب بـ "${postTitle || 'الإعلان'}"${safeCount > 0 ? ` (${safeCount})` : ''}`
    : `أعجبني "${postTitle || 'الإعلان'}"${safeCount > 0 ? ` (${safeCount})` : ''}`;

  return (
    <button
      type="button"
      className={`post-like-btn${isLiked ? ' post-like-btn--liked' : ''}`}
      style={TOUCH_TARGET_STYLE}
      aria-pressed={isLiked ? 'true' : 'false'}
      aria-label={ariaLabel}
      disabled={isBusy}
      onClick={onToggle}
    >
      <svg
        className="post-like-btn__icon"
        viewBox="0 0 24 24"
        width="18"
        height="18"
        fill={isLiked ? 'currentColor' : 'none'}
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <path d="M14 9V5a3 3 0 0 0-3-3l-4 9v11h11.28a2 2 0 0 0 2-1.7l1.38-9a2 2 0 0 0-2-2.3zM7 22H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3" />
      </svg>
      <span className="post-like-btn__label">أعجبني</span>
      {safeCount > 0 && (
        <span className="post-like-btn__count" aria-hidden="true">
          {safeCount}
        </span>
      )}
    </button>
  );
}

export function AdminViewCountBadge({ viewCount = 0 }) {
  const safeViews =
    Number.isFinite(Number(viewCount)) && Number(viewCount) >= 0
      ? Math.floor(Number(viewCount))
      : 0;

  return (
    <span
      className="post-views-badge"
      title="عدد المشاهدات (مرئي للمدير فقط)"
      aria-label={`عدد المشاهدات: ${safeViews}`}
    >
      <svg
        className="post-views-badge__icon"
        viewBox="0 0 24 24"
        width="16"
        height="16"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
        <circle cx="12" cy="12" r="3" />
      </svg>
      <span>{safeViews} مشاهدة</span>
    </span>
  );
}
