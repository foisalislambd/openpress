'use client';

import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { api } from '@/lib/client-api';

function Confirm() {
  const params = useSearchParams();
  const [state, setState] = useState<'working' | 'done' | 'error'>('working');
  const [detail, setDetail] = useState('');

  useEffect(() => {
    const token = params.get('token') ?? '';
    // Scrub the token from the address bar/history immediately.
    window.history.replaceState(null, '', '/signup/confirm');
    api<{ slug: string; siteName: string }>('/network/signup/confirm', {
      method: 'POST',
      body: JSON.stringify({ token }),
    })
      .then((result) => {
        setState('done');
        setDetail(`${result.siteName} (${result.slug}) is ready. Sign in to start publishing.`);
      })
      .catch((err) => {
        setState('error');
        setDetail(err instanceof Error ? err.message : 'Confirmation failed');
      });
  }, [params]);

  return (
    <main className="mx-auto max-w-md px-4 py-16">
      <h1 className="mb-4 text-2xl font-semibold">Confirm your site</h1>
      {state === 'working' ? <p>Confirming…</p> : null}
      {state === 'done' ? (
        <>
          <p role="status" className="mb-4 border border-green-300 bg-green-50 p-3">{detail}</p>
          <Link href="/admin/login" className="underline">Sign in</Link>
        </>
      ) : null}
      {state === 'error' ? (
        <p role="alert" className="border border-red-300 bg-red-50 p-3">{detail}</p>
      ) : null}
    </main>
  );
}

export default function Page() {
  return (
    <Suspense>
      <Confirm />
    </Suspense>
  );
}
