import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, checkAll } from '../host/deadlinks.mjs';

const dns = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });

test('classify: dead = gone for sure; review = needs a login; keep = anything else', () => {
  const url = 'https://site.example.com/page';
  assert.equal(classify({ url, status: 404 }), 'dead');
  assert.equal(classify({ url, status: 410 }), 'dead');
  assert.equal(classify({ url, error: dns() }), 'dead');                 // domain or subdomain gone
  for (const status of [200, 204, 301, 401, 403, 429, 500, 502]) assert.equal(classify({ url, status }), 'keep', String(status));
  assert.equal(classify({ url, error: Object.assign(new Error('t'), { name: 'TimeoutError' }) }), 'keep');
  assert.equal(classify({ url, error: new TypeError('fetch failed') }), 'keep'); // TLS, reset…
  // Login-only sites answer 404 to strangers: the owner checks them.
  assert.equal(classify({ url: 'https://github.com/me/private', status: 404 }), 'review');
  assert.equal(classify({ url: 'https://acme.atlassian.net/wiki/x', status: 403 }), 'review');
  assert.equal(classify({ url: 'https://contoso.sharepoint.com/sites/a', status: 401 }), 'review');
  assert.equal(classify({ url: 'https://docs.google.com/document/d/x', status: 410 }), 'dead'); // Google: deleted
  assert.equal(classify({ url: 'https://github.com/me/public', status: 200 }), 'keep');
  // Sent to a sign-in page: needs a login.
  assert.equal(classify({ url, status: 200, finalUrl: 'https://login.example.com/?next=/page' }), 'review');
});

test('checkAll: concurrency cap, timeout → unsure, every url answered', async () => {
  let active = 0, peak = 0;
  const fetch = async (url, { signal }) => {
    active++; peak = Math.max(peak, active);
    try {
      if (url.includes('slow')) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
      if (url.includes('gone')) return { status: 404, body: null };
      if (url.includes('nodns')) throw dns();
      await new Promise(r => setTimeout(r, 5));
      return { status: 200, body: { cancel: async () => {} } };
    } finally { active--; }
  };
  const urls = ['https://a/1', 'https://gone/2', 'https://nodns/3', 'https://slow/4', ...Array.from({ length: 20 }, (_, i) => `https://b/${i}`)];
  const seen = [];
  const got = await checkAll(urls, { concurrency: 3, timeoutMs: 50, fetch, onResult: u => seen.push(u) });
  assert.ok(peak <= 3, `peak ${peak}`);
  assert.equal(got.size, urls.length);
  assert.equal(seen.length, urls.length);
  assert.equal(got.get('https://gone/2'), 'dead');
  assert.equal(got.get('https://nodns/3'), 'dead');
  assert.equal(got.get('https://slow/4'), 'keep');
  assert.equal(got.get('https://a/1'), 'keep');
});

test('checkAll: an aborted signal stops the run', async () => {
  const ac = new AbortController(); ac.abort();
  await assert.rejects(checkAll(['https://a/'], { fetch: async () => ({ status: 200 }), signal: ac.signal }));
});
