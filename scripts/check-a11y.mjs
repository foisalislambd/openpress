#!/usr/bin/env node
/**
 * Static accessibility checks for the admin + public web UI.
 * No dependencies: plain Node, regex-level JSX/CSS inspection.
 *
 * Run:  node scripts/check-a11y.mjs [--json] [paths...]
 * Exit: 0 = clean, 1 = findings (errors), warnings never fail alone
 *       unless --strict is passed.
 *
 * Checks:
 *  1. img-alt        every <img> carries an alt attribute
 *  2. label-assoc    form controls (input/select/textarea, incl. the
 *                    Input/Select/Textarea components) have an accessible
 *                    name: aria-label, aria-labelledby, an id referenced
 *                    by a <Label htmlFor>/<label htmlFor> in the same
 *                    file, or wrapping in a <label> element
 *  3. aria-sort      sortable table headers expose aria-sort (the
 *                    SortableHeader component must keep it, and raw
 *                    <th> sort buttons are flagged)
 *  4. focus-style    global CSS defines a visible :focus-visible style
 *                    and never removes outlines without a replacement
 *  5. button-name    <button> with no text content needs aria-label
 *  6. iframe-title   every <iframe> has a title
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const args = process.argv.slice(2);
const json = args.includes('--json');
const strict = args.includes('--strict');
const roots = args.filter((arg) => !arg.startsWith('--'));
const SCAN_ROOTS = roots.length ? roots : ['apps/web/src'];
const SKIP_DIRS = new Set(['node_modules', '.next', 'dist']);

function collect(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) collect(path, out);
    else if (/\.(tsx|jsx|css)$/.test(entry.name)) out.push(path);
  }
  return out;
}

const findings = [];
function report(file, line, rule, severity, message) {
  findings.push({ file, line, rule, severity, message });
}

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length;
}

/** JSX opening tags with balanced braces/quotes, roughly. */
function* tags(source, names) {
  const pattern = new RegExp(`<(${names.join('|')})\\b`, 'g');
  let match;
  while ((match = pattern.exec(source)) !== null) {
    let i = match.index + match[0].length;
    let depth = 0;
    let quote = null;
    while (i < source.length) {
      const char = source[i];
      if (quote) {
        if (char === quote && source[i - 1] !== '\\') quote = null;
      } else if (char === '"' || char === "'" || char === '`') {
        quote = char;
      } else if (char === '{') depth += 1;
      else if (char === '}') depth -= 1;
      else if (char === '>' && depth === 0) break;
      i += 1;
    }
    yield { name: match[1], attrs: source.slice(match.index, i + 1), index: match.index, end: i + 1 };
  }
}

function hasAttr(attrs, name) {
  return new RegExp(`\\b${name}(\\s|=|>|/)`).test(attrs);
}

function attrValue(attrs, name) {
  const match = attrs.match(new RegExp(`\\b${name}="([^"]*)"`));
  return match ? match[1] : null;
}

const CONTROL_NAMES = ['input', 'select', 'textarea', 'Input', 'Select', 'Textarea'];
const NON_TEXT_INPUT_TYPES = new Set(['hidden', 'submit', 'button', 'reset', 'image']);

function checkTsx(file, source) {
  // ids referenced by <label htmlFor="..."> / <Label htmlFor="...">
  const labelledIds = new Set();
  for (const match of source.matchAll(/htmlFor="([^"]+)"/g)) labelledIds.add(match[1]);
  for (const match of source.matchAll(/htmlFor=\{`([^`$]+)`\}/g)) labelledIds.add(match[1]);

  for (const tag of tags(source, ['img'])) {
    if (!hasAttr(tag.attrs, 'alt')) {
      report(file, lineOf(source, tag.index), 'img-alt', 'error', '<img> without alt attribute');
    }
  }

  for (const tag of tags(source, ['iframe'])) {
    if (!hasAttr(tag.attrs, 'title')) {
      report(file, lineOf(source, tag.index), 'iframe-title', 'error', '<iframe> without title');
    }
  }

  for (const tag of tags(source, CONTROL_NAMES)) {
    const type = attrValue(tag.attrs, 'type');
    if (type && NON_TEXT_INPUT_TYPES.has(type)) continue;
    if (hasAttr(tag.attrs, 'aria-label') || hasAttr(tag.attrs, 'aria-labelledby')) continue;
    // Primitive components forwarding {...props}: the accessible name is
    // supplied (and checked) at the call site as Input/Select/Textarea.
    if (/\{\.\.\./.test(tag.attrs)) continue;
    const id = attrValue(tag.attrs, 'id');
    if (id && labelledIds.has(id)) continue;
    // Wrapped in a <label> ... </label> (nearest label opens before the
    // control and closes after it, with no other control in between is
    // approximated by a short window).
    const before = source.slice(Math.max(0, tag.index - 3000), tag.index);
    const lastOpen = Math.max(before.lastIndexOf('<label'), before.lastIndexOf('<Label'));
    const lastClose = Math.max(before.lastIndexOf('</label>'), before.lastIndexOf('</Label>'));
    if (lastOpen > lastClose) continue;
    report(
      file,
      lineOf(source, tag.index),
      'label-assoc',
      'error',
      `<${tag.name}> without aria-label or associated <label>`,
    );
  }

  for (const tag of tags(source, ['button'])) {
    if (hasAttr(tag.attrs, 'aria-label') || hasAttr(tag.attrs, 'aria-labelledby')) continue;
    const close = source.indexOf('</button>', tag.end);
    if (close === -1) continue;
    const rawInner = source.slice(tag.end, close);
    const inner = rawInner.replace(/<[^>]+>/g, ' ').trim();
    // {expression} children (labels, ternaries) count as a name; only
    // icon-only buttons (tags / aria-hidden spans, no expression) flag.
    const hasExpressionText = /\{[^}]*[A-Za-z'"]/.test(rawInner);
    if (!inner.replace(/\{[\s\S]*\}/g, ' ').trim() && !hasExpressionText) {
      report(
        file,
        lineOf(source, tag.index),
        'button-name',
        'warning',
        '<button> with no text content and no aria-label',
      );
    }
  }

  // Sortable headers: a <th> containing a sort button must carry
  // aria-sort itself (SortableHeader does; hand-rolled ones must too).
  for (const match of source.matchAll(/<th\b[^>]*>([\s\S]{0,400}?)<\/th>/g)) {
    const [whole, inner] = match;
    if (/aria-sort/.test(whole)) continue;
    if (/sort/i.test(inner) && /<button/.test(inner)) {
      report(
        file,
        lineOf(source, match.index),
        'aria-sort',
        'error',
        'sortable <th> without aria-sort',
      );
    }
  }
}

function checkCss(file, source) {
  const focusVisible = source.match(/:focus-visible[^{]*\{([^}]*)\}/g) ?? [];
  const hasVisibleFocus = focusVisible.some((rule) =>
    /outline\s*:\s*(?!none|0\b)|box-shadow\s*:\s*(?!none)/.test(rule),
  );
  if (/globals\.css$/.test(file) && !hasVisibleFocus) {
    report(file, 1, 'focus-style', 'error', 'no visible :focus-visible outline/box-shadow style');
  }
  if (/globals\.css$/.test(file) && !/(^|\n)\s*:focus-visible\s*\{/.test(source)) {
    report(
      file,
      1,
      'focus-style',
      'error',
      'no unscoped :focus-visible style for the public site (admin-only rule is not enough)',
    );
  }
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*outline\s*:\s*(?:none|0)\b[^{}]*)\}/g)) {
    const [, selector, body] = match;
    if (!/box-shadow|border/.test(body)) {
      report(
        file,
        lineOf(source, match.index),
        'focus-style',
        'warning',
        `outline removed without replacement in "${selector.trim().slice(0, 60)}"`,
      );
    }
  }
}

const files = SCAN_ROOTS.flatMap((root) =>
  statSync(root, { throwIfNoEntry: false })?.isDirectory() ? collect(root) : [root],
);
for (const file of files) {
  const source = readFileSync(file, 'utf8');
  const display = relative(process.cwd(), file) || file;
  if (file.endsWith('.css')) checkCss(display, source);
  else checkTsx(display, source);
}

const errors = findings.filter((finding) => finding.severity === 'error');
const warnings = findings.filter((finding) => finding.severity === 'warning');

if (json) {
  console.log(JSON.stringify({ files: files.length, errors, warnings }, null, 2));
} else {
  for (const finding of findings) {
    console.log(
      `${finding.file}:${finding.line} [${finding.rule}] ${finding.severity}: ${finding.message}`,
    );
  }
  console.log(
    `check-a11y: ${files.length} files, ${errors.length} errors, ${warnings.length} warnings`,
  );
}

process.exit(errors.length || (strict && warnings.length) ? 1 : 0);
