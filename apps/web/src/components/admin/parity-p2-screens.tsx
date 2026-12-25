'use client';

/**
 * WP-parity wave 1 (P2) screens: discussion depth settings, profile
 * fields/avatar/email-change, user invite, and the email verification
 * landing page. Kept out of extra-screens.tsx so parallel waves do not
 * collide there.
 */

import { FormEvent, useEffect, useState } from 'react';
import Link from 'next/link';
import type { SiteSettings, User } from '@openpress/shared';
import { api } from '@/lib/client-api';
import { Button, Input, Label, Select, Textarea } from '@/components/ui';
import { Notice, Screen, SettingsForm } from '@/components/admin/screen';
import { useStepUp } from '@/components/admin/step-up';

function Row({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <tr>
      <th>
        <Label>{label}</Label>
      </th>
      <td>
        {children}
        {hint ? <p className="op-description">{hint}</p> : null}
      </td>
    </tr>
  );
}

function Check({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <label className="flex items-center gap-2 text-[13px]">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

/** Discussion settings depth beyond the four basic toggles. */
export function DiscussionDepthSettings() {
  return (
    <SettingsForm title="Discussion — moderation, avatars, registration">
      {(settings: SiteSettings, set) => (
        <>
          <Row label="Commenter identity">
            <Check
              label="Guest commenters must fill in name and email"
              checked={settings.commentRequireNameEmail === true}
              onChange={(value) => set({ commentRequireNameEmail: value })}
            />
          </Row>
          <Row label="Close old posts" hint="0 keeps comments open forever.">
            <label className="flex items-center gap-2 text-[13px]">
              Close comments on posts older than
              <Input
                aria-label="Close comments after days"
                type="number"
                min={0}
                max={3650}
                className="w-20"
                value={Number(settings.commentCloseAfterDays ?? 0)}
                onChange={(e) => set({ commentCloseAfterDays: Number(e.target.value) || 0 })}
              />
              days
            </label>
          </Row>
          <Row label="Threading">
            <label className="flex items-center gap-2 text-[13px]">
              Nest replies up to
              <Select
                aria-label="Comment nesting levels"
                value={String(settings.commentMaxDepth ?? 5)}
                onChange={(e) => set({ commentMaxDepth: Number(e.target.value) })}
              >
                {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((depth) => (
                  <option key={depth} value={depth}>
                    {depth} level{depth === 1 ? '' : 's'}
                  </option>
                ))}
              </Select>
            </label>
          </Row>
          <Row label="Comment pages" hint="0 shows every comment on one page.">
            <div className="flex flex-wrap items-center gap-2 text-[13px]">
              <Input
                aria-label="Comments per page"
                type="number"
                min={0}
                max={200}
                className="w-20"
                value={Number(settings.commentPageSize ?? 0)}
                onChange={(e) => set({ commentPageSize: Number(e.target.value) || 0 })}
              />
              top-level comments per page, shown
              <Select
                aria-label="Comment order"
                value={settings.commentOrder === 'desc' ? 'desc' : 'asc'}
                onChange={(e) => set({ commentOrder: e.target.value })}
              >
                <option value="asc">oldest first</option>
                <option value="desc">newest first</option>
              </Select>
            </div>
          </Row>
          <Row
            label="Moderation words"
            hint="One per line. A comment containing any of these (in the body, name, email, website, or IP) is held for moderation. This list is never shown publicly."
          >
            <Textarea
              aria-label="Moderation words"
              rows={4}
              value={String(settings.commentModerationWords ?? '')}
              onChange={(e) => set({ commentModerationWords: e.target.value })}
            />
          </Row>
          <Row
            label="Disallowed words"
            hint="One per line. Matching comments go straight to spam. This list is never shown publicly."
          >
            <Textarea
              aria-label="Disallowed words"
              rows={4}
              value={String(settings.commentDisallowedWords ?? '')}
              onChange={(e) => set({ commentDisallowedWords: e.target.value })}
            />
          </Row>
          <Row label="Avatars" hint="Avatars are uploaded here or initials — no external avatar service is contacted.">
            <div className="space-y-2">
              <Check
                label="Show avatars next to comments"
                checked={settings.commentAvatars !== false}
                onChange={(value) => set({ commentAvatars: value })}
              />
              <label className="flex items-center gap-2 text-[13px]">
                Fallback for people without an avatar
                <Select
                  aria-label="Avatar fallback style"
                  value={String(settings.commentAvatarStyle ?? 'initials')}
                  onChange={(e) => set({ commentAvatarStyle: e.target.value })}
                >
                  <option value="initials">Initials</option>
                  <option value="pattern">Pattern</option>
                  <option value="blank">Blank</option>
                </Select>
              </label>
              <label className="flex items-center gap-2 text-[13px]">
                Maximum avatar rating shown
                <Select
                  aria-label="Maximum avatar rating"
                  value={String(settings.commentAvatarMaxRating ?? 'g')}
                  onChange={(e) => set({ commentAvatarMaxRating: e.target.value })}
                >
                  <option value="g">G — suitable for all audiences</option>
                  <option value="pg">PG — possibly offensive, 13+</option>
                  <option value="r">R — adult themes, 17+</option>
                  <option value="x">X — more adult than R</option>
                </Select>
              </label>
            </div>
          </Row>
          <Row label="Registration">
            <Check
              label="New accounts must verify their email address before signing in"
              checked={settings.registrationEmailVerification === true}
              onChange={(value) => set({ registrationEmailVerification: value })}
            />
          </Row>
        </>
      )}
    </SettingsForm>
  );
}

/** Profile depth: display name, nickname, names, website, avatar, email change. */
export function ProfileExtras() {
  const [user, setUser] = useState<User | null>(null);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const { requestStepUp, stepUpDialog } = useStepUp();

  useEffect(() => {
    api<User>('/auth/me')
      .then(setUser)
      .catch((err) => {
        console.error('Could not load profile', err);
        setError(err instanceof Error ? err.message : 'Could not load profile');
      });
  }, []);

  if (!user) {
    return (
      <Screen title="Profile details">
        {error ? <Notice kind="error">{error}</Notice> : <p>Loading…</p>}
      </Screen>
    );
  }

  const field = (label: string, key: keyof User, hint?: string) => (
    <Row label={label} hint={hint}>
      <Input
        aria-label={label}
        value={String(user[key] ?? '')}
        onChange={(e) => setUser({ ...user, [key]: e.target.value })}
      />
    </Row>
  );

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!user) return;
    setError('');
    setSaved('');
    try {
      const updated = await api<User>('/auth/profile', {
        method: 'PATCH',
        body: JSON.stringify({
          displayName: user.displayName ?? '',
          nickname: user.nickname ?? '',
          firstName: user.firstName ?? '',
          lastName: user.lastName ?? '',
          website: user.website ?? '',
          avatarUrl: user.avatarUrl ?? '',
          avatarRating: user.avatarRating ?? 'g',
        }),
      });
      setUser(updated);
      setSaved('Profile details saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save profile details');
    }
  }

  async function uploadAvatar(file: File | undefined) {
    if (!file) return;
    setError('');
    setSaved('');
    try {
      const form = new FormData();
      form.append('file', file);
      const updated = await api<User>('/auth/profile/avatar', { method: 'POST', body: form });
      setUser(updated);
      setSaved('Avatar updated.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not upload that avatar');
    }
  }

  async function changeEmail(event: FormEvent) {
    event.preventDefault();
    setError('');
    setSaved('');
    const proof = await requestStepUp('change your email address');
    if (!proof) return;
    try {
      const result = await api<{ message: string }>('/auth/profile/email', {
        method: 'POST',
        body: JSON.stringify({ email: newEmail, ...proof }),
      });
      setSaved(result.message);
      setNewEmail('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start the email change');
    }
  }

  return (
    <Screen title="Profile details">
      {error ? <Notice kind="error">{error}</Notice> : null}
      {saved ? <Notice kind="success">{saved}</Notice> : null}
      <form onSubmit={save}>
        <table className="op-form">
          <tbody>
            {field('Display name', 'displayName', 'Shown publicly instead of your account name.')}
            {field('Nickname', 'nickname')}
            {field('First name', 'firstName')}
            {field('Last name', 'lastName')}
            {field('Website', 'website')}
            <Row label="Avatar" hint="Upload an image (max 2 MB) or paste an image URL. No external avatar service is used.">
              <div className="flex items-center gap-3">
                {user.avatarUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={user.avatarUrl} alt="" className="h-12 w-12 rounded-full object-cover" />
                ) : (
                  <span className="flex h-12 w-12 items-center justify-center rounded-full bg-[#dcdcde] text-sm font-semibold">
                    {(user.displayName || user.name || '?').slice(0, 2).toUpperCase()}
                  </span>
                )}
                <input
                  aria-label="Upload avatar"
                  type="file"
                  accept="image/jpeg,image/png,image/gif,image/webp,image/avif"
                  onChange={(e) => void uploadAvatar(e.target.files?.[0])}
                />
              </div>
              <Input
                aria-label="Avatar URL"
                className="mt-2"
                placeholder="https://… or /uploads/…"
                value={user.avatarUrl ?? ''}
                onChange={(e) => setUser({ ...user, avatarUrl: e.target.value })}
              />
            </Row>
            <Row label="Avatar rating" hint="Sites only show your avatar when their maximum rating allows it.">
              <Select
                aria-label="Avatar rating"
                value={user.avatarRating ?? 'g'}
                onChange={(e) => setUser({ ...user, avatarRating: e.target.value })}
              >
                <option value="g">G — suitable for all audiences</option>
                <option value="pg">PG — possibly offensive, 13+</option>
                <option value="r">R — adult themes, 17+</option>
                <option value="x">X — more adult than R</option>
              </Select>
            </Row>
            {user.slug ? (
              <Row label="Author page">
                <span className="text-[13px]">/author/{user.slug}</span>
              </Row>
            ) : null}
          </tbody>
        </table>
        <p>
          <Button type="submit">Save profile details</Button>
        </p>
      </form>
      <form onSubmit={changeEmail} className="mt-6">
        <h2 className="mb-2 text-sm font-semibold">Change email address</h2>
        <p className="op-description">
          Current: {user.email}
          {user.pendingEmail ? ` · confirmation pending for ${user.pendingEmail}` : ''}
          {user.emailVerifiedAt ? '' : ' · not verified yet'}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            aria-label="New email address"
            type="email"
            required
            placeholder="new@example.com"
            value={newEmail}
            onChange={(e) => setNewEmail(e.target.value)}
          />
          <Button type="submit" variant="secondary">
            Send confirmation link
          </Button>
        </div>
        <p className="op-description">
          The link goes to the new address; your email only changes when it is opened.
        </p>
      </form>
      {stepUpDialog}
    </Screen>
  );
}

/** Invite a user by email: they choose their own password from the link. */
export function InviteUserForm() {
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [role, setRole] = useState('AUTHOR');
  const [error, setError] = useState('');
  const [sent, setSent] = useState('');

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError('');
    setSent('');
    try {
      await api('/users', {
        method: 'POST',
        body: JSON.stringify({ email, name, role, invite: true }),
      });
      setSent(`Invitation sent to ${email}. They choose their own password from the link.`);
      setEmail('');
      setName('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not invite that user');
    }
  }

  return (
    <Screen title="Invite user by email">
      {error ? <Notice kind="error">{error}</Notice> : null}
      {sent ? <Notice kind="success">{sent}</Notice> : null}
      <form onSubmit={submit}>
        <table className="op-form">
          <tbody>
            <Row label="Email">
              <Input aria-label="Invite email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
            </Row>
            <Row label="Name">
              <Input aria-label="Invite name" required minLength={2} value={name} onChange={(e) => setName(e.target.value)} />
            </Row>
            <Row label="Role">
              <Select aria-label="Invite role" value={role} onChange={(e) => setRole(e.target.value)}>
                <option value="ADMIN">Administrator</option>
                <option value="EDITOR">Editor</option>
                <option value="AUTHOR">Author</option>
                <option value="CONTRIBUTOR">Contributor</option>
                <option value="SUBSCRIBER">Subscriber</option>
              </Select>
            </Row>
          </tbody>
        </table>
        <p>
          <Button type="submit">Send invitation</Button>
        </p>
      </form>
    </Screen>
  );
}

/** Landing page for verification / email-change links (signed-out safe). */
export function VerifyEmailScreen() {
  const [state, setState] = useState<'working' | 'done' | 'failed'>('working');
  const [message, setMessage] = useState('');

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const token = params.get('token') ?? '';
    const change = params.get('change') === '1';
    // Scrub the token from the address bar/history immediately.
    window.history.replaceState(null, '', window.location.pathname);
    if (!token) {
      void Promise.resolve().then(() => {
        setState('failed');
        setMessage('That link is missing its token. Request a new one.');
      });
      return;
    }
    api(change ? '/auth/email-change/confirm' : '/auth/email-verification/confirm', {
      method: 'POST',
      body: JSON.stringify({ token }),
    })
      .then(() => {
        setState('done');
        setMessage(
          change
            ? 'Your email address has been changed. Sign in with the new address.'
            : 'Your email address is verified. You can sign in now.',
        );
      })
      .catch((err) => {
        setState('failed');
        setMessage(err instanceof Error ? err.message : 'That link is invalid or has expired.');
      });
  }, []);

  return (
    <main className="flex min-h-screen items-center justify-center bg-[#f0f0f0] p-4">
      <div className="w-full max-w-sm border border-[#c3c4c7] bg-white p-6">
        <h1 className="mb-3 text-lg font-semibold">Email confirmation</h1>
        {state === 'working' ? <p className="text-sm">Confirming…</p> : null}
        {state === 'done' ? <Notice kind="success">{message}</Notice> : null}
        {state === 'failed' ? <Notice kind="error">{message}</Notice> : null}
        <p className="mt-4 text-sm">
          <Link href="/admin/login" className="text-[#2271b1] underline">
            Go to sign in
          </Link>
        </p>
      </div>
    </main>
  );
}
