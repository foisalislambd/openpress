'use client';

import { FormEvent, useState } from 'react';
import { useRouter } from 'next/navigation';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

/**
 * Cookie-safe unlock cookie name for a slug. Must stay in sync with the same
 * helper in app/(site)/[slug]/page.tsx, which reads the cookie. Encoding the
 * slug keeps characters that are invalid in cookie names from silently
 * dropping the cookie and looping the unlock form.
 */
function unlockCookieName(slug: string): string {
  const encoded = encodeURIComponent(slug).replace(/_/g, '__').replace(/%/g, '_');
  return `op_unlock_${encoded}`;
}

export function PasswordGate({
  slug,
  title,
  excerpt,
}: {
  slug: string;
  title: string;
  excerpt?: string | null;
}) {
  const router = useRouter();
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`${API_URL}/api/content/public/slug/${encodeURIComponent(slug)}/unlock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        message?: unknown;
        token?: unknown;
      };
      if (!res.ok) {
        setError(typeof body.message === 'string' ? body.message : 'Incorrect password');
        return;
      }
      if (typeof body.token !== 'string' || !body.token) {
        setError('Could not unlock this post');
        return;
      }
      const secure = window.location.protocol === 'https:' ? '; Secure' : '';
      document.cookie =
        `${unlockCookieName(slug)}=${encodeURIComponent(body.token)}` +
        `; Path=/; Max-Age=3600; SameSite=Lax${secure}`;
      router.refresh();
    } catch (err) {
      console.error('Password unlock request failed:', err);
      setError('Could not unlock this post');
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="mx-auto max-w-lg">
      <h1 className="text-3xl font-extrabold tracking-tight">{title}</h1>
      {excerpt ? <p className="mt-3 text-zinc-600">{excerpt}</p> : null}
      <form onSubmit={submit} className="mt-6 space-y-3 rounded-xl border border-zinc-200 p-4">
        <p className="text-sm">This content is password protected.</p>
        <label className="block text-sm font-medium" htmlFor="post-password">
          Password
        </label>
        <input
          id="post-password"
          type="password"
          autoComplete="off"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="w-full rounded border border-zinc-300 px-3 py-2"
          required
        />
        {error ? (
          <p className="text-sm text-red-600" role="alert">
            {error}
          </p>
        ) : null}
        <button
          type="submit"
          disabled={busy}
          className="rounded bg-indigo-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
        >
          {busy ? 'Checking…' : 'Enter'}
        </button>
      </form>
    </article>
  );
}
