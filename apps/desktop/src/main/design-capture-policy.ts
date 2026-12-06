import type { HeadersReceivedResponse, OnHeadersReceivedListenerDetails } from 'electron';

type Request = Pick<Electron.OnBeforeRequestListenerDetails, 'url' | 'method' | 'resourceType'>;

export function previewRequestAllowed(
  { url, method, resourceType }: Request,
  origin: string,
  view: string,
) {
  const request = URL.parse(url);
  return (
    request !== null &&
    request.protocol === 'http:' &&
    request.origin === origin &&
    !request.username &&
    !request.password &&
    (method === 'GET' || method === 'HEAD') &&
    resourceType !== 'webSocket' &&
    resourceType !== 'subFrame' &&
    (resourceType !== 'mainFrame' || request.href.split('#')[0] === view)
  );
}

const PAGE_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "object-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

type Response = Pick<
  OnHeadersReceivedListenerDetails,
  'resourceType' | 'statusCode' | 'responseHeaders'
>;
const MAX_RESOURCE_BYTES = 8 * 1024 * 1024;

export function previewResponse(response: Response): HeadersReceivedResponse {
  const headers = Object.fromEntries(
    Object.entries(response.responseHeaders ?? {}).map(([key, value]) => [
      key.toLowerCase(),
      value,
    ]),
  );
  // This browser reads an already running preview through an anonymous, read-only session.
  if (
    response.statusCode >= 300 ||
    Number(headers['content-length']?.[0]) > MAX_RESOURCE_BYTES ||
    headers['content-disposition']?.length
  )
    return { cancel: true };
  delete headers['set-cookie'];
  delete headers.link;
  if (response.resourceType === 'mainFrame') {
    headers['content-security-policy'] = [
      ...(headers['content-security-policy'] ?? []),
      PAGE_POLICY,
    ];
    headers['connection-allowlist'] = ['(response-origin)'];
    headers['x-dns-prefetch-control'] = ['off'];
  }
  return { responseHeaders: headers };
}
