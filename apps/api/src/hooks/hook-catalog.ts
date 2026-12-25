/** Core actions and filters listed in docs/hooks.md. */

export interface HookCatalogEntry {
  name: string;
  kind: 'action' | 'filter';
  summary: string;
}

export const CORE_HOOKS: HookCatalogEntry[] = [
  { name: 'plugins_loaded', kind: 'action', summary: 'Enabled plugins have finished activate()' },
  { name: 'init', kind: 'action', summary: 'After plugins_loaded on startup' },
  { name: 'plugin.activated', kind: 'action', summary: 'One plugin finished activate, install, and migrations' },
  { name: 'plugin.deactivated', kind: 'action', summary: 'An administrator disabled the plugin' },
  { name: 'plugin.uninstalled', kind: 'action', summary: 'The plugin folder is being deleted' },
  { name: 'content.created', kind: 'action', summary: 'A post or page was created' },
  { name: 'content.updated', kind: 'action', summary: 'A post or page was updated' },
  { name: 'content.published', kind: 'action', summary: 'Status became PUBLISHED' },
  { name: 'content.deleted', kind: 'action', summary: 'A post or page was deleted' },
  { name: 'save_post', kind: 'action', summary: 'After create or update' },
  { name: 'delete_post', kind: 'action', summary: 'After delete' },
  { name: 'comment.created', kind: 'action', summary: 'A comment was stored' },
  { name: 'comment.status_changed', kind: 'action', summary: 'A plugin or moderator changed comment status' },
  { name: 'settings.updated', kind: 'action', summary: 'Site settings were saved' },
  { name: 'user_register', kind: 'action', summary: 'A new account was created' },
  { name: 'wp_login', kind: 'action', summary: 'Password (and MFA, when required) succeeded' },
  { name: 'wp_login_failed', kind: 'action', summary: 'The password was wrong, or authenticate refused the attempt' },
  { name: 'wp_logout', kind: 'action', summary: 'A session was revoked' },
  { name: 'template_redirect', kind: 'action', summary: 'A public post or page is about to be rendered' },
  { name: 'content.blocks', kind: 'filter', summary: 'Block array before a post or page is saved' },
  { name: 'content.query', kind: 'filter', summary: 'Query object before core builds a content list' },
  { name: 'content.public', kind: 'filter', summary: 'Public content before a public response' },
  { name: 'the_title', kind: 'filter', summary: 'Title string after content.public' },
  { name: 'the_excerpt', kind: 'filter', summary: 'Excerpt string after content.public' },
  { name: 'the_content', kind: 'filter', summary: 'Block array after shortcodes' },
  { name: 'pre_get_posts', kind: 'filter', summary: 'Public list query' },
  { name: 'document_title', kind: 'filter', summary: 'Document title after the SEO title is built' },
  { name: 'template_include', kind: 'filter', summary: 'Template name array for public content' },
  { name: 'wp_head', kind: 'filter', summary: 'Array of meta and link tags for public chrome' },
  { name: 'wp_footer', kind: 'filter', summary: 'Array of plain-text lines for public chrome' },
  { name: 'authenticate', kind: 'filter', summary: 'Login attempt before the password check' },
  { name: 'user_has_cap', kind: 'filter', summary: 'Capability check. A filter can deny and cannot grant' },
  { name: 'wp_mail', kind: 'filter', summary: 'Mail payload before it is queued or sent' },
  { name: 'comment_text', kind: 'filter', summary: 'Comment body before a comment is stored' },
  { name: 'rest_post_dispatch', kind: 'filter', summary: 'WordPress-compatible post list' },
  { name: 'graphql_response', kind: 'filter', summary: 'GraphQL result after POST /api/graphql' },
  { name: 'assistant.complete', kind: 'filter', summary: 'Assistant input before the assistant returns' },
];

export const CORE_HOOK_NAMES = new Set(CORE_HOOKS.map((hook) => hook.name));

/**
 * Hooks a plugin may never listen to, whatever it declares: they can deny
 * every login or every capability check (admin lockout).
 */
export const EXCLUDED_PLUGIN_HOOKS = new Set(['authenticate', 'user_has_cap']);

/**
 * Sensitive hooks and the manifest permission a plugin must declare to
 * listen to them. Listening covers both actions (payload disclosure, e.g.
 * wp_login carries email+role) and filters (payload rewriting).
 */
export const SENSITIVE_HOOK_PERMISSIONS: Record<string, string> = {
  wp_mail: 'hooks:mail',
  'assistant.complete': 'hooks:assistant',
  graphql_response: 'graphql',
  'content.public': 'content:write',
  the_content: 'content:write',
  rest_post_dispatch: 'content:write',
  comment_text: 'comments',
  wp_head: 'assets',
  wp_footer: 'assets',
  'content.blocks': 'content:write',
  'content.query': 'content:write',
  pre_get_posts: 'content:write',
  'comment.created': 'comments',
  'comment.status_changed': 'comments',
  wp_login: 'users:read',
  wp_login_failed: 'users:read',
  wp_logout: 'users:read',
  user_register: 'users:read',
  'settings.updated': 'settings',
  'content.created': 'content:read',
  'content.updated': 'content:read',
  'content.published': 'content:read',
  'content.deleted': 'content:read',
  save_post: 'content:read',
  delete_post: 'content:read',
};

const CORE_HOOK_PREFIXES = [
  'content.',
  'comment.',
  'plugin.',
  'openpress.',
  'wp_',
  'settings.',
  'user_',
  'cron.',
];

/** True for core-owned hook names a plugin must not fire or spoof. */
export function isCoreHookName(name: string) {
  if (CORE_HOOK_NAMES.has(name)) return true;
  return CORE_HOOK_PREFIXES.some((prefix) => name.startsWith(prefix));
}
