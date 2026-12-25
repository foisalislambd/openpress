'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { FormEvent, useEffect, useState, useSyncExternalStore } from 'react';
import { startAuthentication } from '@simplewebauthn/browser';
import { OpenPressMark } from '@/components/brand/openpress-mark';
import { api, setTokens } from '@/lib/client-api';

type SessionResponse = {
  accessToken?: string;
  refreshToken?: string;
  cookie?: boolean;
};

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(false);
  const [mode, setMode] = useState<'login' | 'register' | 'forgot'>('login');
  const [name, setName] = useState('');
  const [ticket, setTicket] = useState('');
  const [code, setCode] = useState('');
  const [providers, setProviders] = useState<{ google?: boolean; github?: boolean }>({});
  // Null until the public settings load: Register stays hidden rather than
  // being offered and then rejected when registration is closed.
  const [allowRegistration, setAllowRegistration] = useState<boolean | null>(null);
  const ready = useHydrated();

  /** Throws (caught by callers) when no usable session came back. */
  function finishSignIn(data: SessionResponse, redirectTo = '/admin') {
    if (data.cookie) setTokens();
    else if (data.accessToken && data.refreshToken) setTokens(data.accessToken, data.refreshToken);
    else throw new Error('Sign-in did not return a session');
    router.replace(redirectTo);
  }

  useEffect(() => {
    api<{ google?: boolean; github?: boolean }>('/auth/oauth/providers')
      .then(setProviders)
      .catch((err) => {
        console.error('Could not load sign-in providers:', err);
      });
    api<{ allowRegistration?: boolean }>('/settings')
      .then((settings) => setAllowRegistration(settings.allowRegistration === true))
      .catch((err) => {
        console.error('Could not load site settings:', err);
        setAllowRegistration(false);
        setError('Could not load site settings. Sign-in may be unavailable right now.');
      });

    // The OAuth callback delivers the one-time exchange code in the URL
    // fragment (#oauth=…), never the query string, so it stays out of
    // server logs and Referer headers. Read it from the hash only.
    const fragment = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const oauth = fragment.get('oauth');
    if (!oauth) return;
    // Scrub the one-time code from the URL/history before exchanging it, so
    // it is not left behind on failure or shared via a copied link.
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    api<SessionResponse>('/auth/oauth/exchange', {
      method: 'POST',
      body: JSON.stringify({ code: oauth }),
    })
      .then((data) => {
        // Account linking (Security screen) returns through this same
        // exchange; send the user back to their profile, where the
        // linked confirmation is shown.
        const linking = window.sessionStorage.getItem('op_oauth_link');
        finishSignIn(data, linking ? '/admin/profile' : '/admin');
      })
      .catch((err) => {
        window.sessionStorage.removeItem('op_oauth_link');
        console.error('OAuth sign-in exchange failed:', err);
        setError(
          err instanceof Error && err.message !== 'Sign-in did not return a session'
            ? err.message
            : 'The sign-in link expired. Try again.',
        );
      });
    // finishSignIn is stable for this mount; router is its only dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [router]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setNotice('');
    setLoading(true);
    try {
      if (mode === 'forgot') {
        // Enumeration-safe: the API returns the same generic message
        // whether or not the email has an account; show it verbatim.
        const data = await api<{ ok?: boolean; message?: string }>('/auth/password/forgot', {
          method: 'POST',
          body: JSON.stringify({ email }),
        });
        setNotice(
          data.message || 'If an account uses that email, a password reset link is on its way.',
        );
        return;
      }
      if (ticket) {
        const data = await api<SessionResponse>('/auth/mfa', {
          method: 'POST',
          body: JSON.stringify({ ticket, code }),
        });
        finishSignIn(data);
        return;
      }
      const data = await api<SessionResponse & { mfaRequired?: boolean; ticket?: string }>(
        mode === 'login' ? '/auth/login' : '/auth/register',
        {
          method: 'POST',
          body: JSON.stringify(
            mode === 'login' ? { email, password } : { email, password, name },
          ),
        },
      );
      if (data.mfaRequired && data.ticket) {
        setTicket(data.ticket);
        return;
      }
      finishSignIn(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong');
    } finally {
      setLoading(false);
    }
  }

  async function startOAuth(provider: 'google' | 'github') {
    setError('');
    setLoading(true);
    try {
      // api() always fetches with credentials: 'include' (client-api.ts),
      // which the start flow needs: the API binds the OAuth state to an
      // HttpOnly cookie it sets on this response, and the callback
      // requires that cookie.
      const start = await api<{ url: string }>(
        `/auth/oauth/${encodeURIComponent(provider)}/start`,
      );
      const url = new URL(start.url);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw new Error('The sign-in provider returned an invalid URL');
      }
      window.location.href = url.toString();
    } catch (err) {
      console.error(`Could not start ${provider} sign-in:`, err);
      setError(err instanceof Error ? err.message : 'Could not start sign-in. Try again.');
      setLoading(false);
    }
  }

  async function signInWithPasskey() {
    setError('');
    setLoading(true);
    try {
      const options = await api<Record<string, unknown>>('/auth/passkeys/login/options', {
        method: 'POST',
        body: JSON.stringify({ email: email || undefined }),
      });
      const response = await startAuthentication({ optionsJSON: options as never });
      const data = await api<SessionResponse>('/auth/passkeys/login/verify', {
        method: 'POST',
        body: JSON.stringify({ response }),
      });
      finishSignIn(data);
    } catch (err) {
      console.error('Passkey sign-in failed:', err);
      setError(
        err instanceof Error && err.name === 'NotAllowedError'
          ? 'Passkey sign-in was cancelled or timed out.'
          : err instanceof Error
            ? err.message
            : 'Passkey sign-in failed. Try again.',
      );
    } finally {
      setLoading(false);
    }
  }

  const showRegisterToggle = allowRegistration === true || mode === 'register';

  return (
    <div className="op-login">
      <div className="op-login-box">
        <Link className="op-login-logo" href="/">
          <OpenPressMark size={84} />
          <span>OpenPress</span>
        </Link>
        <form onSubmit={submit}>
          {mode === 'register' ? (
            <>
              <label htmlFor="name">Name</label>
              <input
                id="name"
                name="name"
                autoComplete="name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </>
          ) : null}
          <label htmlFor="email">Email</label>
          <input
            id="email"
            name="email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
          {mode !== 'forgot' ? (
            <>
              <label htmlFor="password">Password</label>
              <input
                id="password"
                name="password"
                type="password"
                autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required={!ticket}
              />
            </>
          ) : (
            <p>Enter your account email and we will send you a link to reset your password.</p>
          )}
          {ticket ? (
            <>
              <label htmlFor="code">Authenticator code</label>
              <input
                id="code"
                name="code"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                required
              />
            </>
          ) : null}
          {error ? (
            <p style={{ color: '#d63638' }} role="alert">
              {error}
            </p>
          ) : null}
          {notice ? (
            <p style={{ color: '#007017' }} role="status">
              {notice}
            </p>
          ) : null}
          <p className="op-login-submit">
            <button
              type="submit"
              disabled={!ready || loading}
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
              {loading
                ? 'Please wait…'
                : ticket
                  ? 'Verify'
                  : mode === 'login'
                    ? 'Log In'
                    : mode === 'register'
                      ? 'Register'
                      : 'Send reset link'}
            </button>
          </p>
        </form>
        {mode === 'login' ? (
          <p className="op-login-nav">
            {providers.google ? (
              <button type="button" disabled={loading} onClick={() => startOAuth('google')}>
                Google
              </button>
            ) : null}
            {providers.github ? (
              <button type="button" disabled={loading} onClick={() => startOAuth('github')}>
                GitHub
              </button>
            ) : null}
            <button type="button" disabled={loading} onClick={signInWithPasskey}>
              Use a passkey
            </button>
          </p>
        ) : null}
        <p className="op-login-nav">
          {mode === 'login' ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setError('');
                  setNotice('');
                  setMode('forgot');
                }}
              >
                Lost your password?
              </button>
              {' | '}
            </>
          ) : null}
          {showRegisterToggle || mode === 'forgot' ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setError('');
                  setNotice('');
                  setMode(mode === 'login' ? 'register' : 'login');
                }}
              >
                {mode === 'login' ? 'Register' : 'Log in'}
              </button>
              {' | '}
            </>
          ) : null}
          <Link href="/">← Go to OpenPress</Link>
        </p>
      </div>
    </div>
  );
}

function useHydrated() {
  return useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );
}
