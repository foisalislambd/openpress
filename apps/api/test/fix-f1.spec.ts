import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cssUrl } from '../src/blocks/render-media';
import { mapWxrStatus } from '../src/feeds/wxr';
import { webhookRetryDelayMs, webhookRetryable } from '../src/jobs/webhooks.service';
import { unlockCookieName } from '../src/auth/session-cookie';
import { signUnlock, verifyUnlock } from '../src/content/visibility';
import { codeThemesEnabled } from '../src/extensions/themes.service';

describe('F1 css url sanitizer', () => {
  it('neutralizes breakout characters and keeps legitimate URLs', () => {
    const css = cssUrl('https://e/a.png);position:fixed;inset:0');
    assert.doesNotMatch(css, /\);/);
    assert.doesNotMatch(css, /position:fixed;/);
    assert.match(css, /^url\(&quot;https:\/\/e\/a\.png%29%3Bposition:fixed%3Binset:0&quot;\)$/);
    assert.equal(
      cssUrl('https://cdn.example.com/img/a-b_c.png?v=2&w=800'),
      'url(&quot;https://cdn.example.com/img/a-b_c.png?v=2&w=800&quot;)',
    );
    assert.doesNotMatch(cssUrl('/a b"c\'d\\e{f}<g>'), /[\s"'\\{}<>]/);
    assert.doesNotMatch(cssUrl('/a\u0000\u001fb'), /[\u0000-\u001f]/);
  });
});

describe('F1 wxr status mapping', () => {
  it('never publishes trashed/pending/private password posts', () => {
    assert.deepEqual(mapWxrStatus('trash', 'secret'), { status: 'TRASHED', visibility: 'PUBLIC' });
    assert.deepEqual(mapWxrStatus('pending', 'secret'), { status: 'PENDING', visibility: 'PASSWORD' });
    assert.deepEqual(mapWxrStatus('private', 'secret'), { status: 'PUBLISHED', visibility: 'PRIVATE' });
    assert.deepEqual(mapWxrStatus('publish', 'secret'), { status: 'PUBLISHED', visibility: 'PASSWORD' });
    assert.deepEqual(mapWxrStatus('draft'), { status: 'DRAFT', visibility: 'PUBLIC' });
  });
});

describe('F1 webhook durable retry policy', () => {
  it('backoff is bounded and exponential', () => {
    assert.equal(webhookRetryDelayMs(1), 30_000);
    assert.equal(webhookRetryDelayMs(2), 60_000);
    assert.equal(webhookRetryDelayMs(3), 120_000);
    assert.equal(webhookRetryDelayMs(99), 30 * 60_000);
  });

  it('only retryable failures retry', () => {
    assert.equal(webhookRetryable(200), false);
    assert.equal(webhookRetryable(404), false);
    assert.equal(webhookRetryable(408), true);
    assert.equal(webhookRetryable(429), true);
    assert.equal(webhookRetryable(500), true);
    assert.equal(webhookRetryable(null), true);
  });
});

describe('F1 unlock cookie', () => {
  it('cookie name matches the web encoding', () => {
    assert.equal(unlockCookieName('hello-world'), 'op_unlock_hello-world');
    assert.equal(unlockCookieName('a_b c'), 'op_unlock_a__b_20c');
  });

  it('verifyUnlock accepts any of header/cookie tokens for the slug', () => {
    const token = signUnlock('secret', 'my-post');
    assert.equal(verifyUnlock('secret', ['', token], 'my-post'), true);
    assert.equal(verifyUnlock('secret', [token], 'other-post'), false);
    assert.equal(verifyUnlock('secret', [], 'my-post'), false);
  });
});

describe('F1 code themes opt-in', () => {
  it('off in every environment until OPENPRESS_CODE_THEMES=1', () => {
    assert.equal(codeThemesEnabled({ NODE_ENV: 'development' }), false);
    assert.equal(codeThemesEnabled({ NODE_ENV: 'production' }), false);
    assert.equal(codeThemesEnabled({}), false);
    assert.equal(codeThemesEnabled({ OPENPRESS_CODE_THEMES: '1' }), true);
    assert.equal(codeThemesEnabled({ OPENPRESS_CODE_THEMES: 'true' }), true);
    assert.equal(codeThemesEnabled({ OPENPRESS_CODE_THEMES: '0' }), false);
  });
});
