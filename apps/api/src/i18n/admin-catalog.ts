/**
 * Admin UI string catalog (WP-parity P10).
 * Keep in sync with packages/shared/src/i18n-catalog.ts (identical data;
 * the API does not depend on @openpress/shared).
 *
 * Coverage is honest and partial by design: the admin shell/navigation,
 * dashboard, settings labels and the P10 screens (setup, privacy, email,
 * recovery) are catalogued in en/bn/es. Deeper screens still render their
 * English source strings until their keys are added here or supplied via
 * the DB catalog / plugin-theme `languages/*.json` files, which the API
 * merges over this builtin catalog. Keys are stable ids, never English
 * sentences, so renaming copy does not orphan translations.
 */

export type AdminLocale = 'en' | 'bn' | 'es' | (string & {});

export const ADMIN_LOCALES = [
  { code: 'en', label: 'English', rtl: false },
  { code: 'bn', label: 'বাংলা', rtl: false },
  { code: 'es', label: 'Español', rtl: false },
  { code: 'ar', label: 'العربية', rtl: true },
  { code: 'he', label: 'עברית', rtl: true },
  { code: 'fa', label: 'فارسی', rtl: true },
  { code: 'ur', label: 'اردو', rtl: true },
] as const;

const en: Record<string, string> = {
  'nav.dashboard': 'Dashboard', 'nav.home': 'Home', 'nav.updates': 'Updates',
  'nav.posts': 'Posts', 'nav.allPosts': 'All Posts', 'nav.addPost': 'Add Post',
  'nav.categories': 'Categories', 'nav.tags': 'Tags', 'nav.postTypes': 'Post Types',
  'nav.taxonomies': 'Taxonomies', 'nav.fieldGroups': 'Field Groups', 'nav.patterns': 'Patterns',
  'nav.media': 'Media', 'nav.library': 'Library', 'nav.addMedia': 'Add Media File',
  'nav.pages': 'Pages', 'nav.allPages': 'All Pages', 'nav.addPage': 'Add Page',
  'nav.comments': 'Comments', 'nav.allComments': 'All Comments',
  'nav.appearance': 'Appearance', 'nav.themes': 'Themes', 'nav.customize': 'Customize',
  'nav.siteEditor': 'Site editor', 'nav.globalStyles': 'Global styles', 'nav.widgets': 'Widgets',
  'nav.menus': 'Menus', 'nav.plugins': 'Plugins', 'nav.users': 'Users', 'nav.profile': 'Profile',
  'nav.tools': 'Tools', 'nav.settings': 'Settings', 'nav.general': 'General', 'nav.writing': 'Writing',
  'nav.reading': 'Reading', 'nav.discussion': 'Discussion', 'nav.permalinks': 'Permalinks',
  'nav.privacy': 'Privacy', 'nav.email': 'Email', 'nav.recovery': 'Recovery',
  'nav.siteHealth': 'Site Health', 'nav.backup': 'Backup', 'nav.import': 'Import', 'nav.export': 'Export',
  'nav.logOut': 'Log Out', 'nav.viewSite': 'View site', 'nav.search': 'Search',
  'dashboard.title': 'Dashboard', 'dashboard.atAGlance': 'At a Glance', 'dashboard.activity': 'Activity',
  'dashboard.quickDraft': 'Quick Draft', 'dashboard.siteHealth': 'Site Health Status',
  'settings.title': 'Settings', 'settings.siteTitle': 'Site Title', 'settings.tagline': 'Tagline',
  'settings.language': 'Site Language', 'settings.timezone': 'Timezone', 'settings.save': 'Save Changes',
  'settings.saved': 'Settings saved.',
  'common.save': 'Save', 'common.cancel': 'Cancel', 'common.delete': 'Delete', 'common.edit': 'Edit',
  'common.add': 'Add', 'common.loading': 'Loading…', 'common.language': 'Language',
  'setup.title': 'Install OpenPress', 'setup.requirements': 'Requirements', 'setup.siteTitle': 'Site title',
  'setup.adminEmail': 'Admin email', 'setup.adminPassword': 'Admin password', 'setup.install': 'Install',
  'privacy.title': 'Privacy', 'privacy.requests': 'Personal data requests',
  'privacy.cookieConsent': 'Cookie consent banner', 'privacy.retention': 'Data retention',
  'email.title': 'Email settings', 'email.fromName': 'From name', 'email.fromAddress': 'From address',
  'email.testSend': 'Send test email', 'email.log': 'Mail log',
  'recovery.title': 'Recovery mode', 'recovery.paused': 'Paused plugins', 'recovery.resume': 'Resume',
  'recovery.safeMode': 'Safe mode (plugins not loaded)',
};

const bn: Record<string, string> = {
  'nav.dashboard': 'ড্যাশবোর্ড', 'nav.home': 'হোম', 'nav.updates': 'আপডেট',
  'nav.posts': 'পোস্ট', 'nav.allPosts': 'সব পোস্ট', 'nav.addPost': 'পোস্ট যোগ করুন',
  'nav.categories': 'বিভাগ', 'nav.tags': 'ট্যাগ', 'nav.postTypes': 'পোস্টের ধরন',
  'nav.taxonomies': 'ট্যাক্সোনমি', 'nav.fieldGroups': 'ফিল্ড গ্রুপ', 'nav.patterns': 'প্যাটার্ন',
  'nav.media': 'মিডিয়া', 'nav.library': 'লাইব্রেরি', 'nav.addMedia': 'মিডিয়া ফাইল যোগ করুন',
  'nav.pages': 'পেজ', 'nav.allPages': 'সব পেজ', 'nav.addPage': 'পেজ যোগ করুন',
  'nav.comments': 'মন্তব্য', 'nav.allComments': 'সব মন্তব্য',
  'nav.appearance': 'চেহারা', 'nav.themes': 'থিম', 'nav.customize': 'কাস্টমাইজ',
  'nav.siteEditor': 'সাইট এডিটর', 'nav.globalStyles': 'গ্লোবাল স্টাইল', 'nav.widgets': 'উইজেট',
  'nav.menus': 'মেনু', 'nav.plugins': 'প্লাগইন', 'nav.users': 'ব্যবহারকারী', 'nav.profile': 'প্রোফাইল',
  'nav.tools': 'টুলস', 'nav.settings': 'সেটিংস', 'nav.general': 'সাধারণ', 'nav.writing': 'লেখা',
  'nav.reading': 'পড়া', 'nav.discussion': 'আলোচনা', 'nav.permalinks': 'পার্মালিঙ্ক',
  'nav.privacy': 'গোপনীয়তা', 'nav.email': 'ইমেইল', 'nav.recovery': 'রিকভারি',
  'nav.siteHealth': 'সাইটের স্বাস্থ্য', 'nav.backup': 'ব্যাকআপ', 'nav.import': 'ইমপোর্ট', 'nav.export': 'এক্সপোর্ট',
  'nav.logOut': 'লগ আউট', 'nav.viewSite': 'সাইট দেখুন', 'nav.search': 'খুঁজুন',
  'dashboard.title': 'ড্যাশবোর্ড', 'dashboard.atAGlance': 'এক নজরে', 'dashboard.activity': 'কার্যকলাপ',
  'dashboard.quickDraft': 'দ্রুত খসড়া', 'dashboard.siteHealth': 'সাইটের স্বাস্থ্যের অবস্থা',
  'settings.title': 'সেটিংস', 'settings.siteTitle': 'সাইটের শিরোনাম', 'settings.tagline': 'ট্যাগলাইন',
  'settings.language': 'সাইটের ভাষা', 'settings.timezone': 'সময় অঞ্চল', 'settings.save': 'পরিবর্তন সংরক্ষণ করুন',
  'settings.saved': 'সেটিংস সংরক্ষিত হয়েছে।',
  'common.save': 'সংরক্ষণ', 'common.cancel': 'বাতিল', 'common.delete': 'মুছুন', 'common.edit': 'সম্পাদনা',
  'common.add': 'যোগ করুন', 'common.loading': 'লোড হচ্ছে…', 'common.language': 'ভাষা',
  'setup.title': 'OpenPress ইনস্টল করুন', 'setup.requirements': 'প্রয়োজনীয়তা', 'setup.siteTitle': 'সাইটের শিরোনাম',
  'setup.adminEmail': 'অ্যাডমিন ইমেইল', 'setup.adminPassword': 'অ্যাডমিন পাসওয়ার্ড', 'setup.install': 'ইনস্টল করুন',
  'privacy.title': 'গোপনীয়তা', 'privacy.requests': 'ব্যক্তিগত তথ্যের অনুরোধ',
  'privacy.cookieConsent': 'কুকি সম্মতির ব্যানার', 'privacy.retention': 'তথ্য সংরক্ষণের মেয়াদ',
  'email.title': 'ইমেইল সেটিংস', 'email.fromName': 'প্রেরকের নাম', 'email.fromAddress': 'প্রেরকের ঠিকানা',
  'email.testSend': 'পরীক্ষামূলক ইমেইল পাঠান', 'email.log': 'মেইল লগ',
  'recovery.title': 'রিকভারি মোড', 'recovery.paused': 'বিরত প্লাগইন', 'recovery.resume': 'চালু করুন',
  'recovery.safeMode': 'সেফ মোড (প্লাগইন লোড হবে না)',
};

const es: Record<string, string> = {
  'nav.dashboard': 'Escritorio', 'nav.home': 'Inicio', 'nav.updates': 'Actualizaciones',
  'nav.posts': 'Entradas', 'nav.allPosts': 'Todas las entradas', 'nav.addPost': 'Añadir entrada',
  'nav.categories': 'Categorías', 'nav.tags': 'Etiquetas', 'nav.postTypes': 'Tipos de contenido',
  'nav.taxonomies': 'Taxonomías', 'nav.fieldGroups': 'Grupos de campos', 'nav.patterns': 'Patrones',
  'nav.media': 'Medios', 'nav.library': 'Biblioteca', 'nav.addMedia': 'Añadir archivo multimedia',
  'nav.pages': 'Páginas', 'nav.allPages': 'Todas las páginas', 'nav.addPage': 'Añadir página',
  'nav.comments': 'Comentarios', 'nav.allComments': 'Todos los comentarios',
  'nav.appearance': 'Apariencia', 'nav.themes': 'Temas', 'nav.customize': 'Personalizar',
  'nav.siteEditor': 'Editor del sitio', 'nav.globalStyles': 'Estilos globales', 'nav.widgets': 'Widgets',
  'nav.menus': 'Menús', 'nav.plugins': 'Plugins', 'nav.users': 'Usuarios', 'nav.profile': 'Perfil',
  'nav.tools': 'Herramientas', 'nav.settings': 'Ajustes', 'nav.general': 'Generales', 'nav.writing': 'Escritura',
  'nav.reading': 'Lectura', 'nav.discussion': 'Comentarios', 'nav.permalinks': 'Enlaces permanentes',
  'nav.privacy': 'Privacidad', 'nav.email': 'Correo', 'nav.recovery': 'Recuperación',
  'nav.siteHealth': 'Salud del sitio', 'nav.backup': 'Copia de seguridad', 'nav.import': 'Importar', 'nav.export': 'Exportar',
  'nav.logOut': 'Cerrar sesión', 'nav.viewSite': 'Ver sitio', 'nav.search': 'Buscar',
  'dashboard.title': 'Escritorio', 'dashboard.atAGlance': 'De un vistazo', 'dashboard.activity': 'Actividad',
  'dashboard.quickDraft': 'Borrador rápido', 'dashboard.siteHealth': 'Estado de salud del sitio',
  'settings.title': 'Ajustes', 'settings.siteTitle': 'Título del sitio', 'settings.tagline': 'Descripción corta',
  'settings.language': 'Idioma del sitio', 'settings.timezone': 'Zona horaria', 'settings.save': 'Guardar cambios',
  'settings.saved': 'Ajustes guardados.',
  'common.save': 'Guardar', 'common.cancel': 'Cancelar', 'common.delete': 'Eliminar', 'common.edit': 'Editar',
  'common.add': 'Añadir', 'common.loading': 'Cargando…', 'common.language': 'Idioma',
  'setup.title': 'Instalar OpenPress', 'setup.requirements': 'Requisitos', 'setup.siteTitle': 'Título del sitio',
  'setup.adminEmail': 'Correo del administrador', 'setup.adminPassword': 'Contraseña del administrador', 'setup.install': 'Instalar',
  'privacy.title': 'Privacidad', 'privacy.requests': 'Solicitudes de datos personales',
  'privacy.cookieConsent': 'Aviso de cookies', 'privacy.retention': 'Retención de datos',
  'email.title': 'Ajustes de correo', 'email.fromName': 'Nombre del remitente', 'email.fromAddress': 'Dirección del remitente',
  'email.testSend': 'Enviar correo de prueba', 'email.log': 'Registro de correo',
  'recovery.title': 'Modo de recuperación', 'recovery.paused': 'Plugins en pausa', 'recovery.resume': 'Reanudar',
  'recovery.safeMode': 'Modo seguro (sin cargar plugins)',
};

export const ADMIN_CATALOGS: Record<string, Record<string, string>> = { en, bn, es };

/** Normalize `bn-BD` / `es_ES` to the catalog code we ship, else the base. */
export function normalizeLocale(locale: unknown): string {
  const raw = String(locale ?? 'en').trim().toLowerCase().replace('_', '-');
  if (!/^[a-z]{2}(-[a-z0-9]{2,8})?$/.test(raw)) return 'en';
  return ADMIN_CATALOGS[raw] ? raw : raw.split('-')[0];
}

export function isRtlLocale(locale: unknown): boolean {
  return ['ar', 'he', 'fa', 'ur'].includes(normalizeLocale(locale));
}

/**
 * Translate an admin key. Fallback chain: extra (DB/package) catalog ->
 * builtin locale -> builtin en -> the key itself (visible, never blank).
 */
export function translateAdmin(
  locale: unknown,
  key: string,
  extra?: Record<string, string> | null,
  vars?: Record<string, string | number>,
): string {
  const code = normalizeLocale(locale);
  let text = extra?.[key] ?? ADMIN_CATALOGS[code]?.[key] ?? en[key] ?? key;
  if (vars) {
    for (const [name, value] of Object.entries(vars)) {
      text = text.split(`{${name}}`).join(String(value));
    }
  }
  return text;
}

/** Builtin catalog for a locale merged under `extra` (extra wins). */
export function adminCatalog(
  locale: unknown,
  extra?: Record<string, string> | null,
): Record<string, string> {
  const code = normalizeLocale(locale);
  return { ...en, ...(ADMIN_CATALOGS[code] ?? {}), ...(extra ?? {}) };
}
