// Images in chat answers. Bots embed public image URLs (product photos, maps, charts) as Markdown images; the UI loads
// them through this proxy so the page never contacts third-party hosts directly (no cookies, no referrer, no tracking
// beyond the fetch itself) and only real raster images are rendered.
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { FeatureError, type FeatureContext, type FeatureService } from './feature-context.js';

const MAX_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
/** Raster types only: SVG can carry script and external references. */
const IMAGE_TYPES: Record<string, true> = { 'image/png': true, 'image/jpeg': true, 'image/gif': true, 'image/webp': true, 'image/avif': true };
export const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36';

const blocked = new net.BlockList();
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) blocked.addSubnet(address, prefix, 'ipv6');

/** True for globally routable addresses; loopback, private, link-local, CGNAT and multicast are refused. */
export function isPublicAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped) return isPublicAddress(mapped);
  const family = net.isIP(address);
  return family !== 0 && !blocked.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

/**
 * DNS lookup that refuses answers failing `allowed` (default: non-public); used at connect time, so a rebinding answer
 * cannot slip through. `allowed` is a test seam only.
 */
export function guardedLookup(allowed: (address: string) => boolean = isPublicAddress): net.LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
      if (error) return callback(error, '', 0);
      if (!addresses.length || addresses.some(item => !allowed(item.address))) return callback(Object.assign(new Error('Host resolves to a non-public address.'), { code: 'EBLOCKED' }), '', 0);
      if (options.all) (callback as unknown as (error: null, addresses: LookupAddress[]) => void)(null, addresses);
      else callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}
const publicLookup = guardedLookup();

export interface FetchedImage { type: string; body: Buffer }

export async function fetchPublicImage(raw: string, redirects = MAX_REDIRECTS): Promise<FetchedImage> {
  let url: URL;
  try { url = new URL(raw); } catch { throw new FeatureError(400, 'Invalid image URL.'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new FeatureError(400, 'Only http(s) images are shown.');
  if (url.username || url.password) throw new FeatureError(400, 'Image URLs with credentials are not shown.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && !isPublicAddress(host)) throw new FeatureError(403, 'Image host is not public.');
  const client = url.protocol === 'https:' ? https : http;
  const { promise, resolve, reject } = Promise.withResolvers<FetchedImage>();
  const request = client.get(url, { lookup: publicLookup, headers: { 'User-Agent': USER_AGENT, Accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9,*/*;q=0.1' }, timeout: TIMEOUT_MS }, response => {
    const status = response.statusCode ?? 0;
    if (status >= 300 && status < 400 && response.headers.location) {
      response.resume();
      if (redirects <= 0) return reject(new FeatureError(502, 'Too many image redirects.'));
      return void fetchPublicImage(new URL(response.headers.location, url).href, redirects - 1).then(resolve, reject);
    }
    const type = String(response.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (status !== 200 || !Object.hasOwn(IMAGE_TYPES, type)) { response.resume(); return reject(new FeatureError(502, 'The address did not return a supported image.')); }
    if (Number(response.headers['content-length'] ?? 0) > MAX_BYTES) { response.destroy(); return reject(new FeatureError(413, 'Image is too large.')); }
    const chunks: Buffer[] = []; let size = 0;
    response.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BYTES) { response.destroy(); reject(new FeatureError(413, 'Image is too large.')); return; }
      chunks.push(chunk);
    });
    response.on('end', () => resolve({ type, body: Buffer.concat(chunks) }));
    response.on('error', reject);
  });
  request.on('timeout', () => request.destroy(new FeatureError(504, 'Image request timed out.')));
  request.on('error', error => reject(error instanceof FeatureError ? error : new FeatureError((error as NodeJS.ErrnoException).code === 'EBLOCKED' ? 403 : 502, 'Could not load the image.')));
  return promise;
}

export function installChatImages(context: FeatureContext): FeatureService {
  context.app.get('/api/image-proxy', async (req, res) => {
    try {
      const image = await fetchPublicImage(String(req.query.url ?? ''));
      res.setHeader('Content-Type', image.type);
      res.setHeader('Content-Security-Policy', "default-src 'none'");
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=86400');
      res.end(image.body);
    } catch (error) {
      res.status(error instanceof FeatureError ? error.status : 502).json({ error: error instanceof Error ? error.message : 'Could not load the image.' });
    }
  });
  return { close() {} };
}
