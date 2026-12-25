'use client';

import { useState, useSyncExternalStore } from 'react';

/**
 * Cookie consent banner (P10): shown only when the admin enables it in
 * Privacy settings. The choice is stored locally; essential cookies
 * (sign-in, CSRF) are not gated, matching the generated policy text.
 */
export function CookieConsent({ text }: { text?: string }) {
  const stored = useSyncExternalStore(
    () => () => undefined,
    () => localStorage.getItem('op_cookie_consent'),
    () => 'accepted',
  );
  const [dismissed, setDismissed] = useState(false);
  const visible = !stored && !dismissed;

  if (!visible) return null;
  const choose = (value: 'accepted' | 'declined') => {
    localStorage.setItem('op_cookie_consent', value);
    document.cookie = `op_cookie_consent=${value}; Path=/; Max-Age=${60 * 60 * 24 * 180}; SameSite=Lax`;
    setDismissed(true);
  };

  return (
    <div
      role="region"
      aria-label="Cookie consent"
      className="fixed inset-x-0 bottom-0 z-50 flex flex-wrap items-center justify-center gap-3 bg-[#1d2327] px-4 py-3 text-[13px] text-white"
    >
      <span>
        {text?.trim() ||
          'This site uses essential cookies for sign-in and preferences. Accept to record your choice.'}
      </span>
      <button type="button" onClick={() => choose('accepted')} className="rounded bg-white px-3 py-1 font-medium text-[#1d2327]">
        Accept
      </button>
      <button type="button" onClick={() => choose('declined')} className="rounded border border-white px-3 py-1">
        Decline
      </button>
    </div>
  );
}
