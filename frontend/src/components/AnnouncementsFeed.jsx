import React from 'react';
import AnnouncementCard, { CATEGORY_LABELS } from './AnnouncementCard.jsx';
import PostDetailView from './PostDetailView.jsx';

export const POST_CATEGORIES = [
  { id: 'all', label: 'الكل' },
  { id: 'general', label: CATEGORY_LABELS.general },
  { id: 'upcoming_event', label: CATEGORY_LABELS.upcoming_event },
  { id: 'student_activity', label: CATEGORY_LABELS.student_activity },
  { id: 'updates', label: CATEGORY_LABELS.updates },
];

function parsePostDisplayOrder(post) {
  const raw = post?.displayOrder ?? post?.display_order;
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') {
    return null;
  }
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : null;
}

export function sortAndFilterPosts(posts = [], selectedCategory = 'all') {
  if (!Array.isArray(posts)) return [];

  const normalizedCategory = (selectedCategory || 'all').trim();

  const filtered =
    normalizedCategory === 'all'
      ? [...posts]
      : posts.filter((post) => (post?.category ?? 'general') === normalizedCategory);

  return filtered.sort((a, b) => {
    const orderA = parsePostDisplayOrder(a);
    const orderB = parsePostDisplayOrder(b);
    if (orderA !== null || orderB !== null) {
      if (orderA === null) return 1;
      if (orderB === null) return -1;
      if (orderA !== orderB) {
        return orderA - orderB;
      }
    }

    const rawDateA =
      a?.publishedAt ?? a?.published_at ?? a?.createdAt ?? a?.created_at ?? '';
    const rawDateB =
      b?.publishedAt ?? b?.published_at ?? b?.createdAt ?? b?.created_at ?? '';

    const timeA = rawDateA ? new Date(rawDateA).getTime() : 0;
    const timeB = rawDateB ? new Date(rawDateB).getTime() : 0;

    const validTimeA = Number.isNaN(timeA) ? 0 : timeA;
    const validTimeB = Number.isNaN(timeB) ? 0 : timeB;

    if (validTimeB !== validTimeA) {
      return validTimeB - validTimeA;
    }

    return (Number(b?.id) || 0) - (Number(a?.id) || 0);
  });
}

export default function AnnouncementsFeed({
  posts = [],
  shareBaseUrl,
  activePostId = null,
  onClosePost,
  isLoadingPost = false,
  likedPostIds = [],
  likeCountsByPostId = {},
  pendingLikePostIds = [],
  onToggleLike,
  showViewCount = false,
  adminViewCountsByPostId = {},
  onPostViewed,
}) {
  const visiblePosts = sortAndFilterPosts(posts, 'all');
  const likedSet = new Set(
    Array.isArray(likedPostIds) ? likedPostIds.map((id) => String(id)) : []
  );
  const pendingLikeSet = new Set(
    Array.isArray(pendingLikePostIds)
      ? pendingLikePostIds.map((id) => String(id))
      : []
  );
  const resolveLikeCount = (post) => {
    const key = String(post?.id ?? '');
    if (
      likeCountsByPostId &&
      Object.prototype.hasOwnProperty.call(likeCountsByPostId, key)
    ) {
      return Number(likeCountsByPostId[key]) || 0;
    }
    return Number(post?.likeCount ?? post?.like_count ?? 0) || 0;
  };
  const resolveAdminViewCount = (post) => {
    if (!showViewCount) return undefined;
    const key = String(post?.id ?? '');
    if (
      adminViewCountsByPostId &&
      Object.prototype.hasOwnProperty.call(adminViewCountsByPostId, key)
    ) {
      return Number(adminViewCountsByPostId[key]) || 0;
    }
    return Number(post?.viewCount ?? post?.view_count ?? 0) || 0;
  };
  const normalizedActivePostId =
    activePostId !== null &&
    activePostId !== undefined &&
    String(activePostId).trim() !== ''
      ? String(activePostId).trim()
      : null;

  if (normalizedActivePostId) {
    const matchedPost =
      visiblePosts.find((p) => String(p?.id) === normalizedActivePostId) ?? null;

    return (
      <section
        id="announcements-feed"
        dir="rtl"
        className="announcements-feed announcements-feed--detail"
        aria-labelledby="announcements-feed-heading"
      >
        <h2 id="announcements-feed-heading" className="sr-only">
          تفاصيل الإعلان
        </h2>

        {matchedPost ? (
          <PostDetailView
            post={matchedPost}
            onClose={onClosePost}
            shareBaseUrl={shareBaseUrl}
            isLiked={likedSet.has(String(matchedPost.id))}
            likeCount={resolveLikeCount(matchedPost)}
            isLikeBusy={pendingLikeSet.has(String(matchedPost.id))}
            onToggleLike={onToggleLike}
            showViewCount={showViewCount}
            viewCount={resolveAdminViewCount(matchedPost)}
            onPostViewed={onPostViewed}
          />
        ) : isLoadingPost ? (
          <div className="post-detail__status" role="status">
            <p>جاري تحميل الإعلان...</p>
          </div>
        ) : (
          <div className="post-detail__not-found" role="status">
            <p>الإعلان المطلوب غير موجود أو تم حذفه.</p>
            {typeof onClosePost === 'function' && (
              <button
                type="button"
                className="post-detail__back-btn"
                style={{ minHeight: '44px', minWidth: '44px' }}
                onClick={onClosePost}
              >
                العودة إلى قائمة الإعلانات
              </button>
            )}
          </div>
        )}
      </section>
    );
  }

  return (
    <section
      id="announcements-feed"
      dir="rtl"
      className="announcements-feed"
      aria-labelledby="announcements-feed-heading"
    >
      <div className="announcements-feed__header">
        <div className="announcements-feed__title-group">
          <h2
            id="announcements-feed-heading"
            className="announcements-feed__title"
          >
            لوحة الإعلانات والفعاليات
          </h2>
          <p className="announcements-feed__subtitle">
            تابع أحدث الإعلانات المدرسية، الفعاليات القادمة، والأنشطة الطلابية والمستجدات مرتبة من الأحدث إلى الأقدم.
          </p>
        </div>
      </div>

      {visiblePosts.length === 0 ? (
        <div className="announcements-feed__empty" role="status">
          <p>لا توجد إعلانات أو فعاليات منشورة حالياً.</p>
        </div>
      ) : (
        <div className="announcements-feed__grid" role="feed" aria-busy="false">
          {visiblePosts.map((post, index) => (
            <div
              key={post.id ?? `${post.title}-${index}`}
              className="announcements-feed__item"
            >
              <AnnouncementCard
                post={post}
                shareBaseUrl={shareBaseUrl}
                isLiked={likedSet.has(String(post.id))}
                likeCount={resolveLikeCount(post)}
                isLikeBusy={pendingLikeSet.has(String(post.id))}
                onToggleLike={onToggleLike}
                showViewCount={showViewCount}
                viewCount={resolveAdminViewCount(post)}
                onPostViewed={onPostViewed}
              />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
