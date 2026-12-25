export type RoleName = 'ADMIN' | 'EDITOR' | 'AUTHOR' | 'CONTRIBUTOR' | 'SUBSCRIBER';

/**
 * Capability catalog (~60, WordPress-granularity mapped to OpenPress):
 * - posts/pages: edit/publish/delete split by own, others', published
 *   and private, plus read_private_* (WP post-type capability sets).
 * - comments: moderate_comments (approve/spam) split from
 *   edit_comments / delete_comments (WP edit_comment meta cap).
 * - terms: manage_categories (legacy category manager) plus the WP
 *   taxonomy set manage_terms / edit_terms / delete_terms / assign_terms.
 * - media/content: upload_files, unfiltered_upload (non-image uploads),
 *   unfiltered_html (raw HTML in content/widgets).
 * - appearance: edit_theme_options + customize (customizer/changesets),
 *   edit_css (additional CSS), switch/edit/install/update/delete_themes.
 * - plugins/core: activate/install/update/delete/edit_plugins,
 *   update_core, edit_files (theme/plugin file editor), edit_dashboard,
 *   import (tools import), view_site_health_checks,
 *   install/update_languages, delete_site.
 * - users: list/create/edit/delete plus promote_users (role changes)
 *   and remove_users (remove from site without deleting the account).
 *
 * No-lockout contract: ADMIN always resolves to the full catalog in
 * code (protectedCapabilities), migration 025 only UNIONs new caps into
 * builtin role rows, and custom roles are never rewritten. Call sites
 * that adopt a new cap must accept the legacy cap as an alternative
 * (allowsAny) so a pre-existing custom role keeps working.
 */
export const ALL_CAPABILITIES = [
  'read',
  'edit_posts',
  'edit_others_posts',
  'edit_published_posts',
  'edit_private_posts',
  'publish_posts',
  'read_private_posts',
  'delete_posts',
  'delete_others_posts',
  'delete_published_posts',
  'delete_private_posts',
  'edit_pages',
  'edit_others_pages',
  'edit_published_pages',
  'edit_private_pages',
  'publish_pages',
  'read_private_pages',
  'delete_pages',
  'delete_others_pages',
  'delete_published_pages',
  'delete_private_pages',
  'moderate_comments',
  'edit_comments',
  'delete_comments',
  'manage_categories',
  'manage_terms',
  'edit_terms',
  'delete_terms',
  'assign_terms',
  'upload_files',
  'unfiltered_upload',
  'unfiltered_html',
  'edit_theme_options',
  'customize',
  'edit_css',
  'switch_themes',
  'edit_themes',
  'install_themes',
  'update_themes',
  'delete_themes',
  'activate_plugins',
  'install_plugins',
  'update_plugins',
  'delete_plugins',
  'edit_plugins',
  'update_core',
  'edit_files',
  'edit_dashboard',
  'import',
  'view_site_health_checks',
  'install_languages',
  'update_languages',
  'delete_site',
  'manage_options',
  'list_users',
  'create_users',
  'edit_users',
  'delete_users',
  'promote_users',
  'remove_users',
] as const;

export type Capability = (typeof ALL_CAPABILITIES)[number];

const ALL: Capability[] = [...ALL_CAPABILITIES];

/**
 * WordPress-like defaults. Admin is the only role with the full set.
 * Existing grants are never removed; new caps follow WP role shapes
 * (editor: full content/comments/terms + customize + unfiltered_html;
 * author: own published posts + assign_terms).
 */
export const ROLE_CAPABILITIES: Record<RoleName, Capability[]> = {
  ADMIN: ALL,
  EDITOR: [
    'read',
    'edit_posts',
    'edit_others_posts',
    'publish_posts',
    'delete_posts',
    'delete_others_posts',
    'edit_pages',
    'publish_pages',
    'delete_pages',
    'moderate_comments',
    'upload_files',
    'manage_categories',
    'edit_theme_options',
    'edit_published_posts',
    'edit_private_posts',
    'read_private_posts',
    'delete_published_posts',
    'delete_private_posts',
    'edit_others_pages',
    'edit_published_pages',
    'edit_private_pages',
    'read_private_pages',
    'delete_others_pages',
    'delete_published_pages',
    'delete_private_pages',
    'edit_comments',
    'delete_comments',
    'manage_terms',
    'edit_terms',
    'delete_terms',
    'assign_terms',
    'customize',
    'unfiltered_html',
  ],
  AUTHOR: [
    'read',
    'edit_posts',
    'publish_posts',
    'delete_posts',
    'upload_files',
    'manage_categories',
    'edit_published_posts',
    'delete_published_posts',
    'assign_terms',
  ],
  CONTRIBUTOR: ['read', 'edit_posts', 'delete_posts'],
  SUBSCRIBER: ['read'],
};

export function capabilitiesFor(role: string): Capability[] {
  return ROLE_CAPABILITIES[role as RoleName] ?? [];
}

export function can(role: string, capability: Capability): boolean {
  return capabilitiesFor(role).includes(capability);
}

export function publishCapability(type: string): Capability {
  return type === 'PAGE' ? 'publish_pages' : 'publish_posts';
}
