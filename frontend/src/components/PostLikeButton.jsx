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
    ? `إلغاء التأييد والمباركة لـ "${postTitle || 'الإعلان'}"${safeCount > 0 ? ` (${safeCount})` : ''}`
    : `بوركت جهودكم — تأييد ومساندة "${postTitle || 'الإعلان'}"${safeCount > 0 ? ` (${safeCount})` : ''}`;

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
        data-icon="solidarity-handshake"
        viewBox="0 0 24 24"
        width="19"
        height="19"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <path d="m11 17 2 2a1 1 0 1 0 3-3" />
        <path d="m14 14 2.5 2.5a1 1 0 1 0 3-3l-3.88-3.88a3 3 0 0 0-4.24 0l-.88.88a1 1 0 1 1-3-3l2.81-2.81a5.79 5.79 0 0 1 7.06-.87l.47.28a2 2 0 0 0 1.42.25L21 4" />
        <path d="m21 3 1 11h-2" />
        <path d="M3 3 2 14l6.5 6.5a1 1 0 1 0 3-3" />
        <path d="M3 4h8" />
      </svg>
      <span className="post-like-btn__label">بوركت جهودكم</span>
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
