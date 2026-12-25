'use client';

import { FormEvent, useState } from 'react';
import { api } from '@/lib/client-api';
import { Button, Input } from '@/components/ui';

/** Public site signup (network setting-gated, email confirmation). */
export default function SignupPage() {
  const [form, setForm] = useState({ email: '', name: '', password: '', siteName: '', siteSlug: '' });
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await api<{ message: string }>('/network/signup', {
        method: 'POST',
        body: JSON.stringify(form),
      });
      setMessage(result.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Signup failed');
    } finally {
      setBusy(false);
    }
  }

  const set = (key: keyof typeof form) => (event: React.ChangeEvent<HTMLInputElement>) =>
    setForm({ ...form, [key]: event.target.value });

  return (
    <main className="mx-auto max-w-md px-4 py-16">
      <h1 className="mb-2 text-2xl font-semibold">Create your site</h1>
      <p className="mb-6 text-sm text-zinc-600">
        Pick a site name and address, confirm by email, and your site is ready.
      </p>
      {message ? <p role="status" className="mb-4 border border-green-300 bg-green-50 p-3">{message}</p> : null}
      {error ? <p role="alert" className="mb-4 border border-red-300 bg-red-50 p-3">{error}</p> : null}
      <form onSubmit={submit} className="space-y-3">
        <label className="block">
          Your name
          <Input value={form.name} onChange={set('name')} autoComplete="name" />
        </label>
        <label className="block">
          Email
          <Input type="email" required value={form.email} onChange={set('email')} autoComplete="email" />
        </label>
        <label className="block">
          Password (10+ characters)
          <Input
            type="password"
            required
            minLength={10}
            value={form.password}
            onChange={set('password')}
            autoComplete="new-password"
          />
        </label>
        <label className="block">
          Site name
          <Input required value={form.siteName} onChange={set('siteName')} />
        </label>
        <label className="block">
          Site address (slug)
          <Input
            required
            pattern="[a-z0-9][a-z0-9-]{2,40}"
            value={form.siteSlug}
            onChange={set('siteSlug')}
            placeholder="my-site"
          />
        </label>
        <Button type="submit" disabled={busy}>
          {busy ? 'Sending…' : 'Create site'}
        </Button>
      </form>
    </main>
  );
}
