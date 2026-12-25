/**
 * Who may read a content row in the admin library. WordPress-shaped:
 * contributors/authors see their own work plus published public posts;
 * editors (edit_others_posts / edit_pages) see everything in their area.
 * Private, draft, scheduled, trashed and password bodies of other people
 * are never readable by a plain contributor/author.
 */

export interface ContentViewer {
  userId: string;
  editOthers: boolean;
  editPages: boolean;
}

export interface ReadableRow {
  type: string;
  status: string;
  visibility: string;
  authorId: string;
}

/** Full body access (revisions, meta, autosave, edit screen). */
export function canReadFull(viewer: ContentViewer, row: ReadableRow): boolean {
  if (row.authorId === viewer.userId) return true;
  if (row.type === 'PAGE') return viewer.editPages;
  return viewer.editOthers;
}

/** Library read: full access, or a published public post, or a published password post (body redacted). */
export function canReadInLibrary(viewer: ContentViewer, row: ReadableRow): boolean {
  if (canReadFull(viewer, row)) return true;
  return row.status === 'PUBLISHED' && row.visibility !== 'PRIVATE';
}

export function needsBodyRedaction(viewer: ContentViewer, row: ReadableRow): boolean {
  return row.visibility === 'PASSWORD' && !canReadFull(viewer, row);
}

/**
 * SQL predicate (against alias `c`) restricting a library list to rows the
 * viewer may read. `push` registers a parameter and returns its placeholder.
 */
export function libraryScopeSql(viewer: ContentViewer, push: (value: unknown) => string): string {
  if (viewer.editOthers && viewer.editPages) return 'TRUE';
  const parts: string[] = [`c."authorId" = ${push(viewer.userId)}`];
  if (viewer.editOthers) parts.push(`c.type <> 'PAGE'`);
  if (viewer.editPages) parts.push(`c.type = 'PAGE'`);
  parts.push(`(c.status = 'PUBLISHED' AND c.visibility <> 'PRIVATE')`);
  return `(${parts.join(' OR ')})`;
}
