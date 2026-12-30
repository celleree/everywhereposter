'use client';

import { useSearchParams } from 'next/navigation';
import { FC, useCallback, useEffect } from 'react';

const approvalPath = '/oauth/approve-post';
const approvalKey = 'oauthPostApprovalFragment';
const approvalFragment = /^#[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const getSafeReturnUrl = (url: string) => {
  if (typeof window === 'undefined') {
    return;
  }

  try {
    const parsed = new URL(url, window.location.origin);
    const path = `${parsed.pathname}${parsed.search}${parsed.hash}` || '/';

    if (parsed.origin === window.location.origin) {
      return path;
    }

    if (['localhost', '127.0.0.1'].includes(parsed.hostname)) {
      return path;
    }
  } catch {}
};

const ReturnUrlComponent: FC = () => {
  const params = useSearchParams();
  const url = params.get('returnUrl');
  useEffect(() => {
    if (url) {
      const safeReturnUrl = getSafeReturnUrl(url);
      if (safeReturnUrl) {
        // The browser inherits the fragment on the login redirect. The server
        // never sees it, so preserve it only in the tab that opened the link.
        if (safeReturnUrl === approvalPath && approvalFragment.test(window.location.hash)) {
          sessionStorage.setItem(approvalKey, window.location.hash);
          return;
        }
        sessionStorage.removeItem(approvalKey);
        localStorage.setItem('returnUrl', safeReturnUrl);
      }
    }
  }, [url]);
  return null;
};
export const useReturnUrl = () => {
  return {
    getAndClear: useCallback(() => {
      const fragment = sessionStorage.getItem(approvalKey);
      sessionStorage.removeItem(approvalKey);
      if (fragment && approvalFragment.test(fragment)) return approvalPath + fragment;
      const data = localStorage.getItem('returnUrl');
      localStorage.removeItem('returnUrl');
      return data;
    }, []),
  };
};
export default ReturnUrlComponent;
