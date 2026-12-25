'use client';

import { useState } from 'react';
import { api } from '@/lib/client-api';
import { Button, Input, Label, Select } from '@/components/ui';

/** Public personal-data request form (export / erase, email-confirmed). */
export default function PrivacyRequestPage() {
  const [email, setEmail] = useState('');
  const [kind, setKind] = useState('EXPORT');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError('');
    try {
      const result = await api<{ message: string }>('/privacy/requests', {
        method: 'POST',
        body: JSON.stringify({ email, kind }),
      });
      setMessage(result.message);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed');
    }
  }

  return (
    <main className="mx-auto max-w-xl p-6">
      <h1>Your personal data</h1>
      <p>
        Request an export or erasure of the personal data held for your email
        address. We email a confirmation link first; nothing happens until
        you confirm.
      </p>
      {error ? <p role="alert">{error}</p> : null}
      {message ? <p role="status">{message}</p> : null}
      <form onSubmit={submit}>
        <div>
          <Label>Email address</Label>
          <Input aria-label="Email address" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </div>
        <div>
          <Label>Request</Label>
          <Select aria-label="Request" value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="EXPORT">Export my data</option>
            <option value="ERASE">Erase my data</option>
          </Select>
        </div>
        <p><Button type="submit">Send confirmation email</Button></p>
      </form>
    </main>
  );
}
