// Smoke test for the mock ctx. Run after building:
//   pnpm --filter @openpress/plugin-sdk build
//   node --test packages/plugin-sdk/test/testing.spec.mjs
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createMockContext } from '../dist/testing.js';

describe('createMockContext', () => {
  it('runs activate, hooks, shortcodes, rest, cron and records calls', async () => {
    const mock = createMockContext({ settings: { greeting: 'Hi' } });
    const { ctx } = mock;
    ctx.shortcodes.add('hello', async (attrs, content) => {
      const settings = await ctx.settings.get();
      return `${settings.greeting} ${attrs.name ?? 'there'}:${content ?? ''}`;
    });
    ctx.hooks.addFilter('the_title', (title) => `${title}!`);
    ctx.hooks.addAction('test-plugin.ping', async () => {
      await ctx.email.send({ to: 'a@example.com', subject: 'Ping', text: 'hi' });
    });
    ctx.rest.route('GET', '/ping', () => ({ pong: true }));
    await ctx.cron.schedule({ hook: 'ping', intervalSeconds: 60 });
    await ctx.data.insert('notes', { title: 'one' });
    await ctx.transients.set('k', 'v', 60);

    assert.equal(await mock.renderShortcode('hello', { name: 'Ada' }, 'body'), 'Hi Ada:body');
    assert.equal(await ctx.hooks.applyFilters('the_title', 'Title'), 'Title!');
    assert.deepEqual(await mock.callRest('GET', '/ping'), { pong: true });
    await mock.fireCron('ping');
    assert.equal(mock.emails.length, 1);
    assert.equal((await ctx.data.find('notes')).length, 1);
    assert.equal(await ctx.transients.get('k'), 'v');
    assert.ok(mock.callsTo('email.send').length === 1);
    assert.ok(mock.cronJobs.has('test-plugin.ping'));
  });
});
