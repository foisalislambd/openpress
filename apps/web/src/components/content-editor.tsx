'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Category, Content, ContentMeta, Tag } from '@openpress/shared';
import { api } from '@/lib/client-api';
import { Button, Input, Label, Textarea } from '@/components/ui';
import { Notice } from '@/components/admin/screen';
import { RevisionsPanel } from '@/components/revisions-panel';
import { FieldGroups, TranslationBox } from '@/components/editor-tools';
import { EditorShell } from '@/components/gutenberg/editor-shell';
import { datetimeLocalToUtcIso, utcIsoToDatetimeLocal } from '@/components/datetime-local';

export function ContentEditor({
  type,
  contentId,
  postType: initialPostType,
}: {
  type: 'POST' | 'PAGE';
  contentId?: string;
  postType?: string;
}) {
  const router = useRouter();
  const base = type === 'POST' ? '/admin/posts' : '/admin/pages';
  const [loaded, setLoaded] = useState(!contentId);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [existing, setExisting] = useState<Content | null>(null);

  const [title, setTitle] = useState('');
  const [slug, setSlug] = useState('');
  const [excerpt, setExcerpt] = useState('');
  const [blocks, setBlocks] = useState<unknown[]>([]);
  const [seoTitle, setSeoTitle] = useState('');
  const [seoDescription, setSeoDescription] = useState('');
  const [seoCanonical, setSeoCanonical] = useState('');
  const [seoRobots, setSeoRobots] = useState('index, follow');
  const [seoImage, setSeoImage] = useState('');
  const [locale, setLocale] = useState('en');
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [postType, setPostType] = useState(initialPostType || (type === 'PAGE' ? 'page' : 'post'));
  const [metaBoxes, setMetaBoxes] = useState<{ id: string; title: string; postTypes: string[]; fields: { key: string; label: string; type?: string }[] }[]>([]);
  const [coverImage, setCoverImage] = useState('');
  const [categories, setCategories] = useState<Category[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [categoryIds, setCategoryIds] = useState<string[]>([]);
  const [tagIds, setTagIds] = useState<string[]>([]);
  const [visibility, setVisibility] = useState<'PUBLIC' | 'PRIVATE' | 'PASSWORD'>('PUBLIC');
  const [password, setPassword] = useState('');
  const [sticky, setSticky] = useState(false);
  const [commentStatus, setCommentStatus] = useState<'open' | 'closed'>('open');
  const [scheduledAt, setScheduledAt] = useState('');
  const [meta, setMeta] = useState<ContentMeta[]>([]);
  const [metaKey, setMetaKey] = useState('');
  const [metaValue, setMetaValue] = useState('');
  const [editorKey, setEditorKey] = useState(0);
  const [revisionRefresh, setRevisionRefresh] = useState(0);
  const [notice, setNotice] = useState('');
  const [autosave, setAutosave] = useState<{ title: string; blocks: unknown[]; excerpt?: string | null; updatedAt: string } | null>(null);
  // The editor's timezone only exists on the client: server snapshot is
  // empty, the client snapshot reads Intl directly (no setState-in-effect).
  const localTimeZone = useSyncExternalStore(
    () => () => {},
    () => Intl.DateTimeFormat().resolvedOptions().timeZone ?? '',
    () => '',
  );
  // Autosave dirty tracking: snapshot of the last saved/autosaved
  // title/blocks/excerpt, plus the latest values for the fixed interval.
  const autosaveSnapshotRef = useRef<string | null>(null);
  const autosaveDirtyRef = useRef(false);
  const autosaveLatestRef = useRef({ title, blocks, excerpt });

  useEffect(() => {
    api<Category[]>('/taxonomy/categories')
      .then(setCategories)
      .catch((err: unknown) => {
        console.error('Failed to load categories', err);
        setError('Failed to load categories. Category selection may be unavailable.');
      });
    api<Tag[]>('/taxonomy/tags')
      .then(setTags)
      .catch((err: unknown) => {
        console.error('Failed to load tags', err);
        setError('Failed to load tags. Tag selection may be unavailable.');
      });
    if (contentId) {
      api<Content>(`/content/${encodeURIComponent(contentId)}`)
        .then((c) => {
          setExisting(c);
          setTitle(c.title);
          setSlug(c.slug);
          setExcerpt(c.excerpt ?? '');
          setBlocks(c.blocks ?? []);
          const seo = c.seo as { title?: string; description?: string; canonical?: string; robots?: string; ogImage?: string };
          setSeoTitle(seo?.title ?? '');
          setSeoDescription(seo?.description ?? '');
          setSeoCanonical(seo?.canonical ?? '');
          setSeoRobots(seo?.robots || 'index, follow');
          setSeoImage(seo?.ogImage ?? '');
          setLocale(c.locale || 'en');
          const nextFields: Record<string, string> = {};
          for (const field of c.meta ?? []) {
            if (typeof field.value === 'string' || typeof field.value === 'number' || typeof field.value === 'boolean') {
              nextFields[field.key] = String(field.value);
            }
          }
          setFieldValues(nextFields);
          setCoverImage(c.coverImage ?? '');
          setCategoryIds(c.categories?.map((x) => x.id) ?? []);
          setTagIds(c.tags?.map((x) => x.id) ?? []);
          setVisibility(c.visibility ?? 'PUBLIC');
          setSticky(Boolean(c.sticky));
          setCommentStatus(c.commentStatus ?? 'open');
          setScheduledAt(utcIsoToDatetimeLocal(c.scheduledAt));
          setMeta(c.meta ?? []);
          if (c.postType) setPostType(c.postType);
          setLoaded(true);
          api<{ title: string; blocks: unknown[]; excerpt?: string | null; updatedAt: string } | null>(
            `/content/${encodeURIComponent(contentId)}/autosave`,
          )
            .then((saved) => {
              if (saved && new Date(saved.updatedAt).getTime() > new Date(c.updatedAt).getTime()) {
                setAutosave(saved);
              }
            })
            .catch((err: unknown) => {
              console.error('Failed to check for an autosave', err);
              setError('Could not check for a newer autosave.');
            });
        })
        .catch((err: unknown) => {
          console.error('Failed to load content', err);
          setError('Failed to load content');
        });
    }
  }, [contentId]);

  useEffect(() => {
    api<{ metaBoxes?: { id: string; title: string; postTypes: string[]; fields: { key: string; label: string; type?: string }[] }[] }>('/plugins/chrome')
      .then((chrome) => setMetaBoxes(chrome.metaBoxes ?? []))
      .catch((err: unknown) => {
        console.error('Failed to load plugin meta boxes', err);
        setMetaBoxes([]);
        setError('Failed to load plugin meta boxes.');
      });
  }, []);

  // Track the latest autosaveable values and whether they differ from the
  // last saved/autosaved snapshot. The first snapshot after load is the
  // baseline, so merely opening the editor does not mark it dirty.
  useEffect(() => {
    autosaveLatestRef.current = { title, blocks, excerpt };
    if (!loaded) return;
    const snapshot = JSON.stringify({ title, blocks, excerpt });
    if (autosaveSnapshotRef.current === null) {
      autosaveSnapshotRef.current = snapshot;
      autosaveDirtyRef.current = false;
      return;
    }
    autosaveDirtyRef.current = snapshot !== autosaveSnapshotRef.current;
  }, [loaded, title, blocks, excerpt]);

  // Fixed 30s timer: typing does not reset it, and unchanged content is
  // not re-saved (so the notice area is left alone when idle).
  useEffect(() => {
    if (!contentId || !loaded) return;
    const handle = window.setInterval(() => {
      if (!autosaveDirtyRef.current) return;
      const latest = autosaveLatestRef.current;
      const snapshot = JSON.stringify(latest);
      api(`/content/${encodeURIComponent(contentId)}/autosave`, {
        method: 'PUT',
        body: JSON.stringify({ title: latest.title || 'Untitled', blocks: latest.blocks, excerpt: latest.excerpt }),
      })
        .then(() => {
          autosaveSnapshotRef.current = snapshot;
          autosaveDirtyRef.current = JSON.stringify(autosaveLatestRef.current) !== snapshot;
          setNotice(`Autosaved at ${new Date().toLocaleTimeString()}`);
        })
        .catch((err: unknown) => {
          // Keep the dirty flag so the next tick retries.
          console.error('Autosave failed', err);
          setError('Autosave failed. Your latest changes have not been autosaved.');
        });
    }, 30_000);
    return () => window.clearInterval(handle);
  }, [contentId, loaded]);

  function applyContent(content: Content) {
    // Restored content is already saved server-side; treat it as the
    // autosave baseline so it is not immediately re-autosaved.
    autosaveSnapshotRef.current = JSON.stringify({
      title: content.title,
      blocks: content.blocks ?? [],
      excerpt: autosaveLatestRef.current.excerpt,
    });
    autosaveDirtyRef.current = false;
    setExisting(content);
    setTitle(content.title);
    setSlug(content.slug);
    setBlocks(content.blocks ?? []);
    setEditorKey((key) => key + 1);
    setRevisionRefresh((key) => key + 1);
  }

  async function save(status?: string) {
    const scheduledIso = status === 'SCHEDULED' ? datetimeLocalToUtcIso(scheduledAt) : null;
    if (status === 'SCHEDULED' && !scheduledIso) {
      setError('Choose a valid schedule date and time.');
      return;
    }
    const autosaveSnapshotAtSave = JSON.stringify({ title, blocks, excerpt });
    setSaving(true);
    setError('');
    setNotice('');
    const payload = {
      title: title || 'Untitled',
      slug: slug || undefined,
      type,
      status: status ?? existing?.status ?? 'DRAFT',
      excerpt: excerpt || undefined,
      blocks,
      seo: {
        title: seoTitle || undefined,
        description: seoDescription || undefined,
        canonical: seoCanonical || undefined,
        robots: seoRobots || undefined,
        ogImage: seoImage || undefined,
      },
      locale,
      fields: fieldValues,
      postType,
      coverImage: coverImage || undefined,
      categoryIds,
      tagIds,
      visibility,
      sticky,
      commentStatus,
      ...(password ? { password } : {}),
      ...(scheduledIso ? { scheduledAt: scheduledIso } : {}),
    };
    try {
      if (contentId) {
        const updated = await api<Content>(`/content/${encodeURIComponent(contentId)}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
        setExisting(updated);
        autosaveSnapshotRef.current = autosaveSnapshotAtSave;
        autosaveDirtyRef.current = JSON.stringify(autosaveLatestRef.current) !== autosaveSnapshotAtSave;
        setSlug(updated.slug);
        setPassword('');
        setMeta(updated.meta ?? []);
        setRevisionRefresh((key) => key + 1);
        setNotice(status === 'PUBLISHED' ? 'Updated.' : 'Saved.');
      } else {
        const created = await api<Content>('/content', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        autosaveSnapshotRef.current = autosaveSnapshotAtSave;
        autosaveDirtyRef.current = JSON.stringify(autosaveLatestRef.current) !== autosaveSnapshotAtSave;
        router.replace(`${base}/${created.id}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  }

  if (!loaded && !error) {
    return <div className="text-zinc-400">Loading...</div>;
  }

  const noun = type === 'POST' ? 'Post' : 'Page';
  return (
    <EditorShell
      key={editorKey}
      initialBlocks={blocks}
      onChange={setBlocks}
      title={title}
      onTitleChange={setTitle}
      backHref={base}
      backLabel={noun === 'Post' ? 'Posts' : 'Pages'}
      statusLabel={`${existing?.status ?? 'DRAFT'}${visibility === 'PRIVATE' ? ' · Private' : ''}${visibility === 'PASSWORD' ? ' · Password' : ''}`}
      viewHref={existing?.status === 'PUBLISHED' ? `/${existing.slug}` : undefined}
      saving={saving}
      onSaveDraft={() => save('DRAFT')}
      onReview={() => save('PENDING')}
      onPublish={() => save('PUBLISHED')}
      publishLabel={existing?.status === 'PUBLISHED' ? 'Update' : 'Publish'}
      notices={
        <>
          {error ? <Notice kind="error">{error}</Notice> : null}
          {notice ? <Notice kind="success">{notice}</Notice> : null}
          {autosave ? (
            <Notice kind="success">
              An autosave from {new Date(autosave.updatedAt).toLocaleString()} is newer than the saved copy.{' '}
              <button
                type="button"
                onClick={() => {
                  setTitle(autosave.title);
                  setExcerpt(autosave.excerpt ?? '');
                  setBlocks(autosave.blocks ?? []);
                  setEditorKey((key) => key + 1);
                  setAutosave(null);
                }}
              >
                Restore autosave
              </button>
            </Notice>
          ) : null}
          {contentId ? <div id="op-revision-compare" /> : null}
        </>
      }
      documentPanel={
        <div className="space-y-3">
          <div className="op-postbox">
            <h2 className="px-3 py-2">Publish</h2>
            <div className="space-y-2 p-3 text-[13px]">
              <p>
                Status: <strong>{existing?.status ?? 'DRAFT'}</strong>
              </p>
              <Label htmlFor="op-visibility">Visibility</Label>
              <select
                id="op-visibility"
                className="w-full border border-[#8c8f94] px-2 py-1"
                value={visibility}
                onChange={(e) => setVisibility(e.target.value as typeof visibility)}
              >
                <option value="PUBLIC">Public</option>
                <option value="PRIVATE">Private</option>
                <option value="PASSWORD">Password protected</option>
              </select>
              {visibility === 'PASSWORD' ? (
                <Input
                  id="op-password"
                  aria-label="Post password"
                  type="password"
                  value={password}
                  placeholder={existing?.passwordProtected ? 'Password is set' : 'Password'}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="new-password"
                />
              ) : null}
              <Label htmlFor="op-scheduled-at">
                Schedule{localTimeZone ? ` (${localTimeZone})` : ''}
              </Label>
              <Input
                id="op-scheduled-at"
                type="datetime-local"
                value={scheduledAt}
                onChange={(e) => setScheduledAt(e.target.value)}
              />
              <p className="op-description">
                Schedule time is in your local timezone{localTimeZone ? ` (${localTimeZone})` : ''}.
              </p>
              {type === 'POST' ? (
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={sticky} onChange={(e) => setSticky(e.target.checked)} />
                  Stick to the top of the blog
                </label>
              ) : null}
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={commentStatus === 'open'}
                  onChange={(e) => setCommentStatus(e.target.checked ? 'open' : 'closed')}
                />
                Allow comments
              </label>
              <div className="flex flex-wrap gap-2 border-t border-[#dcdcde] pt-3">
                <Button variant="secondary" disabled={saving} onClick={() => save('DRAFT')}>
                  Save Draft
                </Button>
                <Button variant="secondary" disabled={saving} onClick={() => save('PENDING')}>
                  Pending review
                </Button>
                <Button disabled={saving} onClick={() => save('PUBLISHED')}>
                  {existing?.status === 'PUBLISHED' ? 'Update' : 'Publish'}
                </Button>
                <Button variant="secondary" disabled={saving || !scheduledAt} onClick={() => save('SCHEDULED')}>
                  Schedule
                </Button>
              </div>
            </div>
          </div>
          <div className="border border-[#c3c4c7] bg-white">
            <h2 className="border-b border-[#c3c4c7] bg-[#f6f7f7] px-3 py-2">Permalink</h2>
            <div className="space-y-3 p-3">
              <div>
                <Label htmlFor="op-slug">Slug</Label>
                <Input id="op-slug" value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="auto-generated" />
              </div>
              <div>
                <Label htmlFor="op-excerpt">Excerpt</Label>
                <Textarea id="op-excerpt" rows={3} value={excerpt} onChange={(e) => setExcerpt(e.target.value)} />
              </div>
              <div>
                <Label htmlFor="op-cover-image">Cover image URL</Label>
                <Input id="op-cover-image" value={coverImage} onChange={(e) => setCoverImage(e.target.value)} placeholder="/uploads/..." />
              </div>
            </div>
          </div>
          {contentId ? (
            <RevisionsPanel
              contentId={contentId}
              title={title}
              blocks={blocks}
              refreshKey={revisionRefresh}
              onRestored={(content) => {
                applyContent(content);
                setNotice('Revision restored. Excerpt, SEO, and taxonomy were left unchanged.');
              }}
            />
          ) : null}
          {type === 'POST' ? (
            <div className="border border-[#c3c4c7] bg-white">
              <h2 className="border-b border-[#c3c4c7] bg-[#f6f7f7] px-3 py-2">Categories and tags</h2>
              <div className="space-y-3 p-3">
                <div className="max-h-40 space-y-1 overflow-auto">
                  {categories.map((c) => (
                    <label key={c.id} className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={categoryIds.includes(c.id)}
                        onChange={(e) =>
                          setCategoryIds(
                            e.target.checked
                              ? [...categoryIds, c.id]
                              : categoryIds.filter((id) => id !== c.id),
                          )
                        }
                      />
                      {c.name}
                    </label>
                  ))}
                  {categories.length === 0 ? <p className="op-description">No categories yet.</p> : null}
                </div>
                <div className="max-h-40 space-y-1 overflow-auto">
                  {tags.map((t) => (
                    <label key={t.id} className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={tagIds.includes(t.id)}
                        onChange={(e) =>
                          setTagIds(
                            e.target.checked ? [...tagIds, t.id] : tagIds.filter((id) => id !== t.id),
                          )
                        }
                      />
                      {t.name}
                    </label>
                  ))}
                  {tags.length === 0 ? <p className="op-description">No tags yet.</p> : null}
                </div>
              </div>
            </div>
          ) : null}
          {metaBoxes
            .filter((box) => box.postTypes.includes(postType) || box.postTypes.includes(type === 'PAGE' ? 'page' : 'post'))
            .map((box) => (
              <div key={box.id} className="border border-[#c3c4c7] bg-white">
                <h2 className="border-b border-[#c3c4c7] bg-[#f6f7f7] px-3 py-2">{box.title}</h2>
                <div className="space-y-2 p-3">
                  {box.fields.map((field) => (
                    <label key={field.key} className="block text-[13px]">
                      {field.label}
                      <Input
                        className="mt-1"
                        value={fieldValues[field.key] ?? ''}
                        onChange={(event) => setFieldValues({ ...fieldValues, [field.key]: event.target.value })}
                      />
                    </label>
                  ))}
                </div>
              </div>
            ))}
          <div className="border border-[#c3c4c7] bg-white">
            <h2 className="border-b border-[#c3c4c7] bg-[#f6f7f7] px-3 py-2">Custom fields</h2>
            <div className="space-y-2 p-3 text-[13px]">
              {meta.map((field) => (
                <div key={field.key} className="flex items-start justify-between gap-2">
                  <div>
                    <strong>{field.key}</strong>
                    <p className="break-all text-[#646970]">{JSON.stringify(field.value)}</p>
                  </div>
                  {contentId ? (
                    <button
                      type="button"
                      className="text-[#b32d2e]"
                      aria-label={`Delete custom field ${field.key}`}
                      onClick={async () => {
                        if (!confirm(`Delete the custom field "${field.key}"?`)) return;
                        setError('');
                        try {
                          const next = await api<ContentMeta[]>(
                            `/content/${encodeURIComponent(contentId)}/meta/${encodeURIComponent(field.key)}`,
                            { method: 'DELETE' },
                          );
                          setMeta(next);
                        } catch (err) {
                          console.error('Failed to delete custom field', err);
                          setError(err instanceof Error ? err.message : 'Could not delete custom field');
                        }
                      }}
                    >
                      Delete
                    </button>
                  ) : null}
                </div>
              ))}
              {meta.length === 0 ? <p className="op-description">No custom fields yet.</p> : null}
              {contentId ? (
                <div className="space-y-2 border-t border-[#dcdcde] pt-2">
                  <Input
                    id="op-meta-key"
                    aria-label="Custom field key"
                    placeholder="Key"
                    value={metaKey}
                    onChange={(e) => setMetaKey(e.target.value)}
                  />
                  <Input
                    id="op-meta-value"
                    aria-label="Custom field value"
                    placeholder="Value"
                    value={metaValue}
                    onChange={(e) => setMetaValue(e.target.value)}
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={async () => {
                      if (!metaKey.trim()) return;
                      setError('');
                      try {
                        const next = await api<ContentMeta[]>(`/content/${encodeURIComponent(contentId)}/meta`, {
                          method: 'PUT',
                          body: JSON.stringify({ key: metaKey.trim(), value: metaValue }),
                        });
                        setMeta(next);
                        setMetaKey('');
                        setMetaValue('');
                      } catch (err) {
                        console.error('Failed to save custom field', err);
                        setError(err instanceof Error ? err.message : 'Could not save custom field');
                      }
                    }}
                  >
                    Add custom field
                  </Button>
                </div>
              ) : (
                <p className="op-description">Save the {noun.toLowerCase()} before adding custom fields.</p>
              )}
            </div>
          </div>
          <div className="border border-[#c3c4c7] bg-white">
            <h2 className="border-b border-[#c3c4c7] bg-[#f6f7f7] px-3 py-2">SEO</h2>
            <div className="space-y-3 p-3">
              <div>
                <Label htmlFor="op-seo-title">SEO title</Label>
                <Input id="op-seo-title" value={seoTitle} onChange={(e) => setSeoTitle(e.target.value)} />
              </div>
              <div>
                <Label htmlFor="op-seo-description">SEO description</Label>
                <Textarea id="op-seo-description" rows={3} value={seoDescription} onChange={(e) => setSeoDescription(e.target.value)} />
              </div>
              <div>
                <Label htmlFor="op-seo-canonical">Canonical URL</Label>
                <Input id="op-seo-canonical" value={seoCanonical} onChange={(e) => setSeoCanonical(e.target.value)} placeholder="Leave empty to use the permalink" />
              </div>
              <div>
                <Label htmlFor="op-seo-robots">Robots</Label>
                <select id="op-seo-robots" className="w-full border border-[#8c8f94] px-2 py-1" value={seoRobots} onChange={(e) => setSeoRobots(e.target.value)}>
                  <option value="index, follow">Index, follow</option>
                  <option value="noindex, follow">No index, follow</option>
                  <option value="index, nofollow">Index, no follow</option>
                  <option value="noindex, nofollow">No index, no follow</option>
                </select>
              </div>
              <div>
                <Label htmlFor="op-seo-image">Open Graph image URL</Label>
                <Input id="op-seo-image" value={seoImage} onChange={(e) => setSeoImage(e.target.value)} />
              </div>
              <div>
                <Label htmlFor="op-locale">Language</Label>
                <Input id="op-locale" value={locale} onChange={(e) => setLocale(e.target.value)} />
              </div>
            </div>
          </div>
          <FieldGroups
            postType={type === 'PAGE' ? 'page' : 'post'}
            values={fieldValues}
            onChange={(key, value) => setFieldValues((current) => ({ ...current, [key]: value }))}
          />
          <TranslationBox contentId={contentId} base={base} />
        </div>
      }
    />
  );
}
