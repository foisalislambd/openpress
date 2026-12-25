'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/client-api';

export default function PrivacyConfirmPage() {
  const [state, setState] = useState<'working' | 'done' | 'error'>('working');
  const [detail, setDetail] = useState('');

  useEffect(() => {
    const token = new URLSearchParams(window.location.search).get('token') ?? '';
    api<{ kind: string }>('/privacy/confirm', {
      method: 'POST',
      body: JSON.stringify({ token }),
    })
      .then((result) => {
        setState('done');
        setDetail(
          result.kind === 'ERASE'
            ? 'Your erasure request is confirmed and queued for an administrator.'
            : 'Your export request is confirmed and queued; the export will be emailed to you.',
        );
      })
      .catch((e: unknown) => {
        setState('error');
        setDetail(e instanceof Error ? e.message : 'Confirmation failed');
      });
  }, []);

  return (
    <main className="mx-auto max-w-xl p-6">
      <h1>Personal data request</h1>
      <p role="status">{state === 'working' ? 'Confirming…' : detail}</p>
    </main>
  );
}
