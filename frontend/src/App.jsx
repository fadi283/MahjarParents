import React, { useCallback, useEffect, useRef, useState } from 'react';
import AnnouncementsFeed from './components/AnnouncementsFeed.jsx';
import CommitteeDirectory from './components/CommitteeDirectory.jsx';
import EngagementSection from './components/EngagementSection.jsx';
import SiteNav, { PAGES } from './components/SiteNav.jsx';
import AdminDashboard from './components/admin/AdminDashboard.jsx';
import { defaultAnnouncementsPosts } from './data/announcementsPosts.js';
import { defaultCommitteeMembers } from './data/committeeMembers.js';
import { defaultEngagementForms } from './data/engagementForms.js';
import { API_BASE_URL } from './utils/apiConfig.js';
import { applyDocumentMetaForPost } from './utils/documentMeta.js';
import {
  DEFAULT_HYDRATE_RETRY_DELAYS_MS,
  hydratePublicData,
  readCachedPublicSnapshot,
  writeCachedPublicSnapshot,
} from './utils/publicApi.js';
import { enforceDocumentRtl, RTL_ROOT_ATTRIBUTES } from './utils/rtlLayout.js';
import {
  parseFormIdFromLocation,
  parsePostIdFromLocation,
} from './utils/whatsappShare.js';
import './styles.css';

const PAGE_IDS = PAGES.map((p) => p.id);
const DEFAULT_PAGE = PAGE_IDS[0];

export function resolvePageFromHash(rawHash) {
  const sourceHash =
    typeof rawHash === 'string'
      ? rawHash
      : typeof window !== 'undefined'
        ? window.location.hash
        : '';
  const hash = sourceHash.replace(/^#\/?/, '');
  if (!hash) return DEFAULT_PAGE;
  if (hash.startsWith('form-') || hash === 'engagement-section') {
    return 'engagement';
  }
  if (hash.startsWith('post-') || hash === 'announcements-feed') {
    return 'announcements';
  }
  return PAGE_IDS.includes(hash) ? hash : DEFAULT_PAGE;
}

export function resolvePageFromLocation(loc) {
  const resolvedLoc =
    loc ?? (typeof window !== 'undefined' ? window.location : null);
  if (parsePostIdFromLocation(resolvedLoc)) {
    return 'announcements';
  }
  if (parseFormIdFromLocation(resolvedLoc)) {
    return 'engagement';
  }
  return resolvePageFromHash(resolvedLoc?.hash ?? '');
}

function resolveInitialView(explicitView) {
  if (explicitView === 'admin' || explicitView === 'public') {
    return explicitView;
  }
  if (typeof window !== 'undefined') {
    if (window.location.pathname === '/admin' || window.location.hash === '#admin') {
      return 'admin';
    }
  }
  return 'public';
}

export default function App({
  members = defaultCommitteeMembers,
  posts = defaultAnnouncementsPosts,
  forms = defaultEngagementForms,
  initialView,
  initialPage,
  initialPostId = null,
  shareBaseUrl,
  adminProps = {},
}) {
  const [view, setView] = useState(() => resolveInitialView(initialView));
  const [activePostId, setActivePostId] = useState(() =>
    initialPostId !== null && initialPostId !== undefined
      ? String(initialPostId)
      : typeof window !== 'undefined'
        ? parsePostIdFromLocation(window.location)
        : null
  );
  const [page, setPage] = useState(() =>
    PAGE_IDS.includes(initialPage)
      ? initialPage
      : initialPostId !== null && initialPostId !== undefined
        ? 'announcements'
        : resolvePageFromLocation()
  );
  const isBrowser = typeof window !== 'undefined';
  const usesDefaultMembers = members === defaultCommitteeMembers;
  const usesDefaultPosts = posts === defaultAnnouncementsPosts;
  const usesDefaultForms = forms === defaultEngagementForms;
  const requiresRemoteBootstrap =
    isBrowser &&
    Boolean(API_BASE_URL) &&
    (usesDefaultMembers || usesDefaultPosts || usesDefaultForms);

  const [initialSnapshot] = useState(() =>
    isBrowser && (usesDefaultMembers || usesDefaultPosts || usesDefaultForms)
      ? readCachedPublicSnapshot({ apiBaseUrl: API_BASE_URL })
      : null
  );

  const [liveMembers, setLiveMembers] = useState(() =>
    usesDefaultMembers && initialSnapshot?.committee
      ? initialSnapshot.committee
      : members
  );
  const [livePosts, setLivePosts] = useState(() =>
    usesDefaultPosts && initialSnapshot?.posts ? initialSnapshot.posts : posts
  );
  const [liveForms, setLiveForms] = useState(() =>
    usesDefaultForms && initialSnapshot?.forms ? initialSnapshot.forms : forms
  );
  const [postsHydrating, setPostsHydrating] = useState(
    () => usesDefaultPosts && typeof fetch === 'function'
  );
  const [formsHydrating, setFormsHydrating] = useState(
    () => usesDefaultForms && typeof fetch === 'function'
  );
  const [publicHydrationStatus, setPublicHydrationStatus] = useState(() =>
    requiresRemoteBootstrap && !initialSnapshot ? 'loading' : 'ready'
  );
  const [retryAttempt, setRetryAttempt] = useState(0);
  const liveHydratedRef = useRef(false);
  const isFirstPropSyncRef = useRef(true);
  const hasSnapshotRef = useRef(Boolean(initialSnapshot));

  useEffect(() => {
    enforceDocumentRtl();
  }, []);

  useEffect(() => {
    if (isFirstPropSyncRef.current) {
      isFirstPropSyncRef.current = false;
      return;
    }
    setLiveMembers(members);
    setLivePosts(posts);
    setLiveForms(forms);
  }, [members, posts, forms]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    const syncFromLocation = () => {
      if (initialView) return;
      setActivePostId(parsePostIdFromLocation(window.location));
      setPage(resolvePageFromLocation(window.location));
      if (window.location.pathname === '/admin' || window.location.hash === '#admin') {
        setView('admin');
      } else {
        setView('public');
      }
    };

    window.addEventListener('hashchange', syncFromLocation);
    window.addEventListener('popstate', syncFromLocation);
    return () => {
      window.removeEventListener('hashchange', syncFromLocation);
      window.removeEventListener('popstate', syncFromLocation);
    };
  }, [initialView]);

  useEffect(() => {
    if (typeof fetch !== 'function') return undefined;
    if (!usesDefaultMembers && !usesDefaultPosts && !usesDefaultForms) return undefined;

    let cancelled = false;
    if (requiresRemoteBootstrap && !hasSnapshotRef.current && !liveHydratedRef.current) {
      setPublicHydrationStatus('loading');
    }
    if (usesDefaultPosts) {
      setPostsHydrating(true);
    }
    if (usesDefaultForms) {
      setFormsHydrating(true);
    }

    const applyHydratedResult = ({
      members: fetchedMembers,
      posts: fetchedPosts,
      forms: fetchedForms,
      singlePost: fetchedSinglePost,
    }) => {
      if (cancelled) return;
      if (Array.isArray(fetchedMembers)) {
        setLiveMembers(fetchedMembers);
      }
      if (Array.isArray(fetchedPosts)) {
        const mergedPosts =
          fetchedSinglePost &&
          typeof fetchedSinglePost === 'object' &&
          fetchedSinglePost.id !== undefined &&
          !fetchedPosts.some((p) => String(p?.id) === String(fetchedSinglePost.id))
            ? [fetchedSinglePost, ...fetchedPosts]
            : fetchedPosts;
        setLivePosts(mergedPosts);
      } else if (
        fetchedSinglePost &&
        typeof fetchedSinglePost === 'object' &&
        fetchedSinglePost.id !== undefined
      ) {
        setLivePosts((prev) =>
          prev.some((p) => String(p?.id) === String(fetchedSinglePost.id))
            ? prev
            : [fetchedSinglePost, ...prev]
        );
      }
      if (Array.isArray(fetchedForms)) {
        setLiveForms(fetchedForms);
        setFormsHydrating(false);
      }
      if (
        Array.isArray(fetchedMembers) ||
        Array.isArray(fetchedPosts) ||
        Array.isArray(fetchedForms) ||
        (fetchedSinglePost && typeof fetchedSinglePost === 'object')
      ) {
        setPublicHydrationStatus('ready');
      }
      if (
        Array.isArray(fetchedMembers) &&
        Array.isArray(fetchedPosts) &&
        Array.isArray(fetchedForms)
      ) {
        hasSnapshotRef.current = true;
        writeCachedPublicSnapshot(
          {
            committee: fetchedMembers,
            posts: fetchedPosts,
            forms: fetchedForms,
          },
          { apiBaseUrl: API_BASE_URL }
        );
      }
    };

    async function hydratePublicContent() {
      try {
        const result = await hydratePublicData({
          fetchImpl: fetch,
          apiBaseUrl: API_BASE_URL,
          needMembers: usesDefaultMembers,
          needPosts: usesDefaultPosts,
          needForms: usesDefaultForms,
          activePostId,
          retryDelaysMs: DEFAULT_HYDRATE_RETRY_DELAYS_MS,
          onPartialData: applyHydratedResult,
          isCancelled: () => cancelled,
        });
        if (cancelled) return;
        applyHydratedResult(result);

        const missingRequired =
          (usesDefaultMembers && !Array.isArray(result.members)) ||
          (usesDefaultPosts && !Array.isArray(result.posts)) ||
          (usesDefaultForms && !Array.isArray(result.forms));

        if (!missingRequired) {
          liveHydratedRef.current = true;
          setPublicHydrationStatus('ready');
        } else if (
          requiresRemoteBootstrap &&
          !hasSnapshotRef.current &&
          !Array.isArray(result.members) &&
          !Array.isArray(result.posts) &&
          !Array.isArray(result.forms)
        ) {
          setPublicHydrationStatus('error');
        }
      } catch {
        if (!cancelled && requiresRemoteBootstrap && !hasSnapshotRef.current) {
          setPublicHydrationStatus('error');
        }
      } finally {
        if (!cancelled) {
          setPostsHydrating(false);
          setFormsHydrating(false);
        }
      }
    }

    hydratePublicContent();
    return () => {
      cancelled = true;
    };
  }, [
    usesDefaultMembers,
    usesDefaultPosts,
    usesDefaultForms,
    requiresRemoteBootstrap,
    activePostId,
    retryAttempt,
  ]);

  useEffect(() => {
    if (!isBrowser || !requiresRemoteBootstrap) return undefined;

    const triggerRecovery = () => {
      if (liveHydratedRef.current) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      setRetryAttempt((prev) => prev + 1);
    };

    window.addEventListener('online', triggerRecovery);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', triggerRecovery);
    }
    return () => {
      window.removeEventListener('online', triggerRecovery);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', triggerRecovery);
      }
    };
  }, [isBrowser, requiresRemoteBootstrap]);

  const navigateTo = (nextView) => {
    setView(nextView);
    if (nextView === 'admin') {
      setActivePostId(null);
    }
    if (typeof window !== 'undefined' && !initialView) {
      if (nextView === 'admin') {
        if (window.location.hash !== '#admin' || window.location.pathname !== '/') {
          window.history.pushState(null, '', '/#admin');
        }
      } else if (
        window.location.hash === '#admin' ||
        window.location.pathname === '/admin' ||
        parsePostIdFromLocation(window.location)
      ) {
        window.history.pushState(null, '', `/#${page}`);
      }
    }
  };

  const navigatePage = (nextPage) => {
    setView('public');
    setActivePostId(null);
    setPage(nextPage);
    if (typeof window !== 'undefined') {
      if (
        !initialView &&
        (window.location.pathname !== '/' || window.location.hash !== `#${nextPage}`)
      ) {
        window.history.pushState(null, '', `/#${nextPage}`);
      }
      window.scrollTo?.({ top: 0 });
    }
  };

  const handleClosePost = useCallback(() => {
    setView('public');
    setActivePostId(null);
    setPage('announcements');
    if (typeof window !== 'undefined') {
      if (!initialView) {
        window.history.pushState(null, '', '/#announcements');
      }
      window.scrollTo?.({ top: 0 });
    }
  }, [initialView]);

  const activePost =
    view === 'public' && page === 'announcements' && activePostId
      ? livePosts.find((p) => String(p?.id) === String(activePostId)) ?? null
      : null;

  useEffect(() => {
    applyDocumentMetaForPost(activePost, { baseUrl: shareBaseUrl });
  }, [activePost, shareBaseUrl]);

  const handleAdminDataChanged = useCallback(
    (nextData) => {
      const nextCommittee = Array.isArray(nextData?.committee)
        ? nextData.committee
        : liveMembers;
      const nextPosts = Array.isArray(nextData?.posts)
        ? nextData.posts
        : livePosts;
      const nextForms = Array.isArray(nextData?.forms)
        ? nextData.forms
        : liveForms;

      if (Array.isArray(nextData?.committee)) {
        setLiveMembers(nextData.committee);
      }
      if (Array.isArray(nextData?.posts)) {
        setLivePosts(nextData.posts);
      }
      if (Array.isArray(nextData?.forms)) {
        setLiveForms(nextData.forms);
      }
      liveHydratedRef.current = true;
      hasSnapshotRef.current = true;
      setPublicHydrationStatus('ready');
      writeCachedPublicSnapshot(
        {
          committee: nextCommittee,
          posts: nextPosts,
          forms: nextForms,
        },
        { apiBaseUrl: API_BASE_URL }
      );
    },
    [liveMembers, livePosts, liveForms]
  );

  const handleManualRetry = useCallback(() => {
    setPublicHydrationStatus('loading');
    setPostsHydrating(true);
    setFormsHydrating(true);
    setRetryAttempt((prev) => prev + 1);
  }, []);

  return (
    <main {...RTL_ROOT_ATTRIBUTES} className="app-container">
      <header className="app-header">
        <div className="app-header__inner app-header__brand">
          <div className="app-header__text">
            <span className="app-header__badge">مدرسة المحجر الابتدائية - أم الفحم</span>
            <h1 className="app-header__title">
              لجنة أولياء أمور الطلاب
            </h1>
            <p className="app-header__subtitle">
              المنصة الرقمية للتواصل المجتمعي والشراكة التربوية مع الأهالي
            </p>
          </div>
          <div className="app-header__logo-wrapper">
            <img
              src="/logo.jpg"
              alt="شعار لجنة أولياء أمور مدرسة المحجر الابتدائية"
              className="app-header__logo"
              width="140"
              height="140"
            />
          </div>
        </div>
      </header>

      <SiteNav
        view={view}
        currentPage={page}
        onNavigate={navigatePage}
        onOpenAdmin={() => navigateTo('admin')}
        onExitAdmin={() => navigateTo('public')}
      />

      <div className="app-content">
        {view === 'admin' ? (
          <AdminDashboard
            onExitAdmin={() => navigateTo('public')}
            onDataChanged={handleAdminDataChanged}
            {...adminProps}
          />
        ) : publicHydrationStatus === 'loading' ? (
          <section className="public-hydration-status" role="status" aria-live="polite" dir="rtl">
            <p>جاري تحميل بيانات المنصة والروابط، يرجى الانتظار لحظات...</p>
          </section>
        ) : publicHydrationStatus === 'error' ? (
          <section className="public-hydration-status" role="status" aria-live="polite" dir="rtl">
            <p>تعذر تحميل بيانات المنصة حالياً بسبب بطء استجابة الخادم.</p>
            <button
              type="button"
              className="public-hydration-status__retry-btn"
              style={{ minHeight: '44px', minWidth: '44px' }}
              onClick={handleManualRetry}
            >
              إعادة المحاولة
            </button>
          </section>
        ) : (
          <>
            {page === 'announcements' && (
              <AnnouncementsFeed
                posts={livePosts}
                shareBaseUrl={shareBaseUrl}
                activePostId={activePostId}
                onClosePost={handleClosePost}
                isLoadingPost={postsHydrating}
              />
            )}
            {page === 'engagement' && (
              <EngagementSection
                forms={liveForms}
                members={liveMembers}
                shareBaseUrl={shareBaseUrl}
                isHydrating={formsHydrating}
              />
            )}
            {page === 'committee' && <CommitteeDirectory members={liveMembers} />}
          </>
        )}
      </div>
    </main>
  );
}
