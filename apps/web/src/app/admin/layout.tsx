'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import type { User } from '@openpress/shared';
import { AdminShell } from '@/components/admin/shell';
import { CommandPalette } from '@/components/command-palette';
import { api, clearTokens } from '@/lib/client-api';
import { I18nProvider } from '@/lib/i18n';

export default function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const [user, setUser] = useState<
    | (User & {
        twoFactorSetupRequired?: boolean;
        twoFactor?: { required?: boolean; warning?: boolean; graceUntil?: string | null };
      })
    | null
  >(null);
  // Signed-out auth pages: login and the password-reset landing page.
  const isLogin =
    pathname === '/admin/login' ||
    pathname === '/admin/reset-password' ||
    pathname === '/admin/verify-email';

  useEffect(() => {
    if (isLogin) return;
    api<User>('/auth/me')
      .then(setUser)
      .catch((error: unknown) => {
        // A navigation aborts the in-flight session check. That is not a logged-out session.
        const message = error instanceof Error ? error.message : '';
        if (!/401|403|unauthorized|sign in/i.test(message)) {
          console.error('Could not check the admin session', error);
          return;
        }
        clearTokens();
        router.replace('/admin/login');
      });
  }, [isLogin, pathname, router]);

  // Enforced 2FA policy: past the grace window, send the user to the
  // security setup on their profile until they enroll. The sole admin
  // is never redirected (server flags warning only) — no lockout.
  const needsTwoFactorSetup = Boolean(user?.twoFactorSetupRequired);
  const onProfile = pathname === '/admin/profile';
  useEffect(() => {
    if (needsTwoFactorSetup && !onProfile && !isLogin) {
      router.replace('/admin/profile');
    }
  }, [needsTwoFactorSetup, onProfile, isLogin, router]);

  if (isLogin) {
    return (
      <>
        <meta name="robots" content="noindex, nofollow" />
        <link rel="stylesheet" href="/dashicons/css/dashicons.css" />
        {children}
      </>
    );
  }

  if (!user) {
    return (
      <>
        <meta name="robots" content="noindex, nofollow" />
        <div className="flex min-h-screen items-center justify-center bg-[#f0f0f0] text-[13px] text-[#50575e]">
          Loading…
        </div>
      </>
    );
  }

  return (
    <>
      <meta name="robots" content="noindex, nofollow" />
      <link rel="stylesheet" href="/dashicons/css/dashicons.css" />
      <I18nProvider>
        {user.twoFactor?.required && (needsTwoFactorSetup || user.twoFactor.warning) ? (
        <div
          role="alert"
          className="border-b border-[#dba617] bg-[#fcf9e8] px-4 py-2 text-[13px] text-[#50575e]"
        >
          {needsTwoFactorSetup
            ? 'Two-factor authentication is required for your role. Set up an authenticator app or passkey below to continue.'
            : `Two-factor authentication is required for your role${
                user.twoFactor.graceUntil
                  ? ` by ${new Date(user.twoFactor.graceUntil).toLocaleDateString()}`
                  : ''
              }. Set it up on your profile.`}{' '}
          <Link href="/admin/profile" className="underline">
            Open security settings
          </Link>
        </div>
      ) : null}
      <AdminShell user={user}>{children}</AdminShell>
        <CommandPalette />
      </I18nProvider>
    </>
  );
}
