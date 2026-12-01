import React, { useEffect, useRef, useState } from 'react';
import { API_BASE_URL, resolveMediaUrl } from '../utils/apiConfig.js';
import { sanitizeImageUrl } from '../utils/mediaEmbeds.js';

export const MEDIA_RETRY_DELAYS_MS = [2000, 4000, 7000, 12000, 18000];

export function buildMediaRetrySrc(resolvedSrc, retryAttempt = 0) {
  if (typeof resolvedSrc !== 'string' || !resolvedSrc) return '';
  if (!Number.isInteger(retryAttempt) || retryAttempt <= 0) {
    return resolvedSrc;
  }
  if (!resolvedSrc.includes('/api/media/images/')) {
    return resolvedSrc;
  }
  const separator = resolvedSrc.includes('?') ? '&' : '?';
  return `${resolvedSrc}${separator}retry=${retryAttempt}`;
}

export default function LazyMediaImage({
  src,
  alt = '',
  className = '',
  figureClassName = '',
  caption = '',
  width,
  height,
  apiBaseUrl = API_BASE_URL,
}) {
  const safeSrc = sanitizeImageUrl(src);
  const resolvedSrc = safeSrc ? resolveMediaUrl(safeSrc, apiBaseUrl) : '';
  const isBackendMedia = Boolean(safeSrc && safeSrc.startsWith('/api/media/'));
  const [retryCount, setRetryCount] = useState(0);
  const retryTimerRef = useRef(null);

  useEffect(() => {
    setRetryCount(0);
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    return () => {
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, [resolvedSrc]);

  if (!safeSrc) return null;

  const currentSrc = buildMediaRetrySrc(resolvedSrc, retryCount);

  const handleImageError = () => {
    if (!isBackendMedia || retryCount >= MEDIA_RETRY_DELAYS_MS.length) {
      return;
    }
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
    }
    const delayMs = MEDIA_RETRY_DELAYS_MS[retryCount];
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      setRetryCount((prev) => prev + 1);
    }, delayMs);
  };

  const trimmedCaption = typeof caption === 'string' ? caption.trim() : '';
  const imgClassName = ['lazy-media-image__img', className]
    .filter(Boolean)
    .join(' ');

  const imgElement = (
    <img
      src={currentSrc}
      alt={alt}
      loading="lazy"
      decoding="async"
      className={imgClassName}
      width={width}
      height={height}
      onError={isBackendMedia ? handleImageError : undefined}
    />
  );

  if (!trimmedCaption) {
    return imgElement;
  }

  const wrapperClassName = ['lazy-media-image__figure', figureClassName]
    .filter(Boolean)
    .join(' ');

  return (
    <figure dir="rtl" className={wrapperClassName}>
      {imgElement}
      <figcaption className="lazy-media-image__caption">
        {trimmedCaption}
      </figcaption>
    </figure>
  );
}
