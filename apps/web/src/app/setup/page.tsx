'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/client-api';
import { Button, Input, Label, Select } from '@/components/ui';

interface Requirement { id: string; label: string; ok: boolean; detail: string; required: boolean }
interface SetupStatus { installed: boolean; ready: boolean; requirements: Requirement[] }

/** First-run install wizard: requirements, site title, admin, permalinks. */
export default function SetupPage() {
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [form, setForm] = useState({
    siteTitle: '', adminName: '', adminEmail: '', adminPassword: '',
    permalinkStructure: '/%postname%/', siteLanguage: 'en',
  });

  useEffect(() => {
    api<SetupStatus>('/setup/status')
      .then(setStatus)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : 'Could not check install status'));
  }, []);

  async function install(event: React.FormEvent) {
    event.preventDefault();
    setError('');
    try {
      await api('/setup', { method: 'POST', body: JSON.stringify(form) });
      setDone(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Install failed');
    }
  }

  if (!status) return <main className="mx-auto max-w-xl p-6">Loading…</main>;
  if (status.installed || done) {
    return (
      <main className="mx-auto max-w-xl p-6">
        <h1>OpenPress is installed</h1>
        <p><Link href="/admin/login">Sign in to the admin</Link></p>
      </main>
    );
  }

  const field = (key: keyof typeof form, label: string, type = 'text') => (
    <div>
      <Label>{label}</Label>
      <Input
        aria-label={label}
        type={type}
        value={form[key]}
        onChange={(e) => setForm({ ...form, [key]: e.target.value })}
        required
      />
    </div>
  );

  return (
    <main className="mx-auto max-w-xl p-6">
      <h1>Install OpenPress</h1>
      {error ? <p role="alert">{error}</p> : null}
      <h2>Requirements</h2>
      <ul>
        {status.requirements.map((req) => (
          <li key={req.id}>
            {req.ok ? '✓' : '✗'} {req.label} — {req.detail}
            {req.required && !req.ok ? ' (required)' : ''}
          </li>
        ))}
      </ul>
      <form onSubmit={install}>
        {field('siteTitle', 'Site title')}
        {field('adminName', 'Admin name')}
        {field('adminEmail', 'Admin email', 'email')}
        {field('adminPassword', 'Admin password (10+ characters)', 'password')}
        <div>
          <Label>Permalink structure</Label>
          <Select
            aria-label="Permalink structure"
            value={form.permalinkStructure}
            onChange={(e) => setForm({ ...form, permalinkStructure: e.target.value })}
          >
            <option value="/%postname%/">Post name</option>
            <option value="/%year%/%monthnum%/%postname%/">Day and name</option>
            <option value="/archives/%post_id%">Numeric</option>
          </Select>
        </div>
        <div>
          <Label>Site language</Label>
          <Select
            aria-label="Site language"
            value={form.siteLanguage}
            onChange={(e) => setForm({ ...form, siteLanguage: e.target.value })}
          >
            <option value="en">English</option>
            <option value="bn">বাংলা</option>
            <option value="es">Español</option>
          </Select>
        </div>
        <p><Button type="submit" disabled={!status.ready}>Install</Button></p>
        {!status.ready ? <p>Fix the required checks above, then reload.</p> : null}
      </form>
    </main>
  );
}
