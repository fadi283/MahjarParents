import React, { useEffect, useRef, useState } from 'react';
import {
  ENGAGEMENT_FORM_META,
  fetchFormEmbedHeight,
  getCachedFormEmbedHeight,
  normalizeEmbedHeight,
  normalizeEngagementForm,
} from '../utils/engagementForms.js';
import ShareActions from './ShareActions.jsx';

const TOUCH_TARGET_STYLE = {
  minHeight: '44px',
  minWidth: '44px',
};

/**
 * Resolve optional custom iframe height override for a Google Form record.
 */
export function resolveEmbedIframeHeight(form) {
  return normalizeEmbedHeight(form?.embedHeight ?? form?.embed_height);
}

/**
 * Scroll back to the top of the embedded form only after post-submit reloads (loadCount > 1).
 */
export function shouldScrollOnEmbedReload(loadCount) {
  return typeof loadCount === 'number' && Number.isFinite(loadCount) && loadCount > 1;
}

/**
 * Build inline CSS custom properties for either an explicit height override or dynamic heights.
 */
export function buildEmbedIframeStyle({
  explicitHeight = null,
  dynamicHeights = null,
} = {}) {
  if (explicitHeight) {
    return {
      '--engagement-embed-height': `${explicitHeight}px`,
      minHeight: `${explicitHeight}px`,
    };
  }
  if (dynamicHeights?.desktopHeight && dynamicHeights?.mobileHeight) {
    return {
      '--engagement-embed-height-desktop': `${dynamicHeights.desktopHeight}px`,
      '--engagement-embed-height-mobile': `${dynamicHeights.mobileHeight}px`,
    };
  }
  return undefined;
}

export default function GoogleFormEmbed({ form, className = '', shareBaseUrl }) {
  const resolved = normalizeEngagementForm(form);
  const customHeight = resolveEmbedIframeHeight(resolved);
  const resolvedFormId = resolved?.id ?? null;
  const resolvedEmbedUrl = resolved?.embedUrl ?? null;

  const [isLoaded, setIsLoaded] = useState(false);
  const [dynamicHeights, setDynamicHeights] = useState(() =>
    !customHeight && resolvedFormId !== null
      ? getCachedFormEmbedHeight(resolvedFormId)
      : null
  );
  const wrapperRef = useRef(null);
  const loadCountRef = useRef(0);

  useEffect(() => {
    setIsLoaded(false);
    loadCountRef.current = 0;
  }, [resolvedEmbedUrl]);

  useEffect(() => {
    if (
      customHeight ||
      resolvedFormId === null ||
      typeof fetch !== 'function'
    ) {
      setDynamicHeights(null);
      return undefined;
    }

    const cached = getCachedFormEmbedHeight(resolvedFormId);
    if (cached) {
      setDynamicHeights(cached);
      return undefined;
    }

    let cancelled = false;
    setDynamicHeights(null);
    const controller =
      typeof AbortController === 'function' ? new AbortController() : null;

    fetchFormEmbedHeight(resolvedFormId, fetch, {
      signal: controller?.signal,
    }).then((result) => {
      if (!cancelled && result) {
        setDynamicHeights(result);
      }
    });

    return () => {
      cancelled = true;
      controller?.abort();
    };
  }, [resolvedFormId, resolvedEmbedUrl, customHeight]);

  if (!resolved) return null;

  const iframeStyle = buildEmbedIframeStyle({
    explicitHeight: customHeight,
    dynamicHeights,
  });

  const meta = ENGAGEMENT_FORM_META[resolved.formType] ?? {
    label: resolved.formType,
    badge: resolved.formType,
  };

  const wrapperClassName = [
    'engagement-embed',
    `engagement-embed--${resolved.formType}`,
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      ref={wrapperRef}
      dir="rtl"
      className={wrapperClassName}
      data-form-id={String(resolved.id)}
      data-form-type={resolved.formType}
    >
      <div className="engagement-embed__header">
        <div className="engagement-embed__heading-group">
          <span
            className={`engagement-card__badge engagement-card__badge--${resolved.formType}`}
          >
            {meta.badge}
          </span>
          <h3 className="engagement-embed__title">{resolved.title}</h3>
          {resolved.description && (
            <p className="engagement-embed__description">{resolved.description}</p>
          )}
        </div>

        <div className="engagement-embed__header-actions">
          <ShareActions
            item={resolved}
            entityType="form"
            baseUrl={shareBaseUrl}
          />
        </div>
      </div>

      <div className="engagement-embed__frame-wrapper">
        {!isLoaded && (
          <p className="engagement-embed__loading" aria-live="polite">
            يتم تحميل النموذج المضمّن... يمكنك أيضاً استخدام الرابط المباشر أدناه في أي وقت.
          </p>
        )}
        <iframe
          loading="lazy"
          src={resolved.embedUrl}
          title={resolved.title}
          referrerPolicy="strict-origin-when-cross-origin"
          sandbox="allow-scripts allow-forms allow-same-origin allow-popups allow-popups-to-escape-sandbox"
          className="engagement-embed__iframe"
          style={iframeStyle}
          onLoad={() => {
            loadCountRef.current += 1;
            setIsLoaded(true);
            if (
              shouldScrollOnEmbedReload(loadCountRef.current) &&
              wrapperRef.current &&
              typeof wrapperRef.current.scrollIntoView === 'function'
            ) {
              wrapperRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
          }}
        />
      </div>

      <div className="engagement-embed__footer">
        <p className="engagement-embed__fallback-note">
          في حال عدم ظهور النموذج داخل الصفحة على هاتفك أو متصفحك، افتحه مباشرة عبر Google Forms:
        </p>
        <a
          href={resolved.directUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="engagement-embed__fallback-btn"
          style={TOUCH_TARGET_STYLE}
        >
          الانتقال المباشر للنموذج
        </a>
      </div>
    </div>
  );
}
