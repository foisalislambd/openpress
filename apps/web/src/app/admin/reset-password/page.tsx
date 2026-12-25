'use client';

import Link from 'next/link';
import { FormEvent, Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { OpenPressMark } from '@/components/brand/openpress-mark';
import { api } from '@/lib/client-api';

// Landing page for the password-reset email link
// (/admin/reset-password?token=… -> POST /auth/password/reset).
// Reachable signed out: the admin layout exempts this path like login.
function ResetPasswordForm() {
  const searchParams = useSearchParams();
  // Capture the token once, then scrub it from the URL/history so it is not
  // left behind in a copied link or browser history.
  const [token] = useState(() => searchParams.get('token') ?? '');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (window.location.search) {
      window.history.replaceState(null, '', window.location.pathname);
    }
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError('');
    if (password.length < 8) {
      setError('Choose a password of at least 8 characters.');
      return;
    }
    if (password !== confirm) {
      setError('The passwords do not match.');
      return;
    }
    setLoading(true);
    try {
      await api('/auth/password/reset', {
        method: 'POST',
        body: JSON.stringify({ token, password }),
      });
      setPassword('');
      setConfirm('');
      setDone(true);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'That reset link is invalid or has expired.',
      );
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="op-login">
      <div className="op-login-box">
        <Link className="op-login-logo" href="/">
          <OpenPressMark size={84} />
          <span>OpenPress</span>
        </Link>
        {done ? (
          <>
            <p role="status">
              Your password has been reset. Sign in with your new password.
            </p>
            <p className="op-login-nav">
              <Link href="/admin/login">Log in</Link>
            </p>
          </>
        ) : !token ? (
          <>
            <p style={{ color: '#d63638' }} role="alert">
              This reset link is missing its token. Request a new one from the login page.
            </p>
            <p className="op-login-nav">
              <Link href="/admin/login">Log in</Link>
            </p>
          </>
        ) : (
          <form onSubmit={submit}>
            <label htmlFor="new-password">New password</label>
            <input
              id="new-password"
              name="new-password"
              type="password"
              autoComplete="new-password"
              minLength={8}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
            />
            <label htmlFor="confirm-password">Confirm new password</label>
            <input
              id="confirm-password"
              name="confirm-password"
              type="password"
              autoComplete="new-password"
              minLength={8}
              value={confirm}
              onChange={(event) => setConfirm(event.target.value)}
              required
            />
            {error ? (
              <p style={{ color: '#d63638' }} role="alert">
                {error}
              </p>
            ) : null}
            <p className="op-login-submit">
              <button
                type="submit"
                disabled={loading}
                style={{
                  float: 'right',
                  minHeight: 32,
                  padding: '0 12px',
                  border: '1px solid #3858e9',
                  borderRadius: 3,
                  background: '#3858e9',
                  color: '#fff',
                  fontSize: 13,
                }}
              >
                {loading ? 'Please wait…' : 'Reset password'}
              </button>
            </p>
          </form>
        )}
        <p className="op-login-nav">
          <Link href="/">← Go to OpenPress</Link>
        </p>
      </div>
    </div>
  );
}

export default function ResetPasswordPage() {
  return (
    <Suspense fallback={null}>
      <ResetPasswordForm />
    </Suspense>
  );
}
