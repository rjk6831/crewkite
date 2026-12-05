import assert from 'node:assert/strict';
import test from 'node:test';
import { previewRequestAllowed, previewResponse } from './design-capture-policy.ts';

test('a preview loads its declared view and only reads resources from the same HTTP origin', () => {
  const origin = 'http://127.0.0.1:5173';
  const view = `${origin}/cart`;
  const allowed = [
    { url: view, method: 'GET', resourceType: 'mainFrame' },
    { url: `${view}#totals`, method: 'GET', resourceType: 'mainFrame' },
    { url: `${origin}/styles.css`, method: 'GET', resourceType: 'stylesheet' },
    { url: `${origin}/products`, method: 'HEAD', resourceType: 'xhr' },
  ] as const;
  const denied = [
    { url: `${origin}/checkout`, method: 'GET', resourceType: 'mainFrame' },
    { url: `${origin}/other`, method: 'GET', resourceType: 'subFrame' },
    { url: `${origin}/checkout`, method: 'POST', resourceType: 'xhr' },
    { url: 'ws://127.0.0.1:5173/live', method: 'GET', resourceType: 'webSocket' },
    { url: 'http://localhost:5173/styles.css', method: 'GET', resourceType: 'stylesheet' },
    { url: 'http://127.0.0.1:5174/banner.png', method: 'GET', resourceType: 'image' },
    { url: 'https://example.invalid/banner.png', method: 'GET', resourceType: 'image' },
    { url: 'file:///tmp/fixture.png', method: 'GET', resourceType: 'image' },
  ] as const;
  for (const request of allowed) assert.equal(previewRequestAllowed(request, origin, view), true);
  for (const request of denied) assert.equal(previewRequestAllowed(request, origin, view), false);
});

test('a preview response keeps the page policy and blocks redirects, downloads and credentials', () => {
  const page = previewResponse({
    resourceType: 'mainFrame',
    statusCode: 200,
    responseHeaders: {
      'Set-Cookie': ['preview=1'],
      'Content-Security-Policy': ["script-src 'self'"],
      'Connection-Allowlist': ['(); webrtc=allow'],
      Link: ['<http://localhost>; rel=preconnect'],
    },
  });
  const headers = page.responseHeaders;
  assert.equal(headers?.['set-cookie'], undefined);
  assert.equal(headers?.link, undefined);
  assert.deepEqual(headers?.['connection-allowlist'], ['(response-origin)']);
  assert.equal(headers?.['content-security-policy']?.[0], "script-src 'self'");
  assert.match(headers?.['content-security-policy']?.[1] ?? '', /frame-src 'none'/);

  for (const [statusCode, responseHeaders] of [
    [302, { location: ['/cart'] }],
    [200, { 'content-disposition': ['attachment'] }],
    [200, { 'content-length': ['8388609'] }],
  ] as const)
    assert.equal(
      previewResponse({
        resourceType: 'mainFrame',
        statusCode,
        responseHeaders: Object.fromEntries(
          Object.entries(responseHeaders).map(([key, value]) => [key, [...value]]),
        ),
      }).cancel,
      true,
    );
});
