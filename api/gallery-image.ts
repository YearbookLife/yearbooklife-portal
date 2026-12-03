import { VercelRequest, VercelResponse } from '@vercel/node';

// Serves Exclusive Art Gallery artwork through our own domain.
//
// WHY THIS EXISTS: pointing an <img> tag straight at drive.google.com does not
// reliably work from another website. Google decides whether to serve the
// picture based on the visitor's own Google cookies, so the art loads for
// whoever is signed in to the Drive and shows nothing for everyone else.
// Fetching it here, server-side, removes the visitor from that decision
// entirely: Drive always sees the same anonymous request from us.
//
// SAFETY: the file ID is checked against the gallery catalogue before anything
// is fetched. Without that check this endpoint would happily proxy ANY file on
// Google Drive that happens to be publicly shared, using our API key and our
// bandwidth. Only artwork that is genuinely inside the gallery folder is served.

const DRIVE = 'https://www.googleapis.com/drive/v3';

// Vercel refuses to send a response body larger than about 4.5 MB, so anything
// bigger is handed to Drive directly instead of passing through us. Large
// files are only ever downloads, never thumbnails, so nothing on screen breaks.
const MAX_PROXY_BYTES = 4 * 1024 * 1024;

// The catalogue changes a few times a year. Re-reading it every ten minutes on
// a warm instance is far more often than it needs.
const ALLOWLIST_TTL_MS = 10 * 60 * 1000;

interface Entry { name: string; size: number; thumbUrl: string; }
interface Allowed { ids: Map<string, Entry>; builtAt: number; }
let allowCache: Allowed | null = null;

/** Drive's thumbnail hosts, and nothing else. */
function isGoogleThumb(url: string): boolean {
  return /^https:\/\/[a-z0-9-]+\.(googleusercontent|google)\.com\//i.test(String(url));
}

/**
 * Loads the gallery catalogue and remembers which file IDs it contains.
 * Reads through our own gallery-list endpoint, which Vercel already caches,
 * so this is nearly free even on a cold start.
 */
async function loadAllowlist(req: VercelRequest): Promise<Allowed> {
  if (allowCache && (Date.now() - allowCache.builtAt) < ALLOWLIST_TTL_MS) {
    return allowCache;
  }

  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '');
  const proto = String(req.headers['x-forwarded-proto'] || 'https');
  if (!host) throw new Error('cannot work out our own address');

  const resp = await fetch(`${proto}://${host}/api/gallery-list`);
  if (!resp.ok) throw new Error(`catalogue unavailable: ${resp.status}`);

  const data = await resp.json();
  const ids = new Map<string, Entry>();
  for (const theme of (data.themes || [])) {
    for (const section of (theme.sections || [])) {
      for (const item of (section.items || [])) {
        if (item && item.id) {
          ids.set(String(item.id), {
            name: String(item.fileName || item.title || 'artwork'),
            size: Number(item.bytes || 0),
            thumbUrl: String(item.thumbUrl || '')
          });
        }
      }
    }
  }

  allowCache = { ids: ids, builtAt: Date.now() };
  return allowCache;
}

/** Strips anything that would let a file name break the download header. */
function safeFileName(name: string): string {
  return String(name).replace(/[^A-Za-z0-9 ._()\[\]-]/g, '').slice(0, 120) || 'artwork';
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });

  const id = String((req.query.id as string) || '').trim();
  const wantsDownload = String(req.query.download || '') === '1';

  // Drive IDs are a fixed alphabet. Anything else is rejected before it can
  // reach a URL we build.
  if (!id || !/^[A-Za-z0-9_-]{10,100}$/.test(id)) {
    return res.status(400).json({ error: 'bad-id' });
  }

  const key = process.env.GOOGLE_DRIVE_API_KEY;
  if (!key) return res.status(503).json({ error: 'gallery-not-configured' });

  try {
    const allow = await loadAllowlist(req);
    const entry = allow.ids.get(id);
    if (!entry) {
      // Either someone guessed an ID, or the catalogue is older than the
      // artwork. Both should look the same from outside.
      return res.status(404).json({ error: 'not-in-gallery' });
    }

    // A TILE: serve Drive's small copy, not the print-resolution original.
    // The median piece is over 600KB and the largest is 18MB, so a wall of
    // originals would be hundreds of megabytes to open one category, and the
    // biggest are too large to pass through a Vercel response at all.
    let upstream: Response | null = null;
    if (!wantsDownload && entry.thumbUrl && isGoogleThumb(entry.thumbUrl)) {
      try {
        const t = await fetch(entry.thumbUrl);
        if (t.ok) upstream = t;
      } catch (e) {
        // Thumbnail links go stale. Fall through to the original below.
      }
    }

    if (!upstream) {
      // No small copy to be had. The original is the only option, and if it is
      // too big to pass through us, Drive serves it directly.
      if (entry.size && entry.size > MAX_PROXY_BYTES) {
        res.setHeader('Cache-Control', 'public, s-maxage=3600');
        return res.redirect(302, `https://drive.google.com/uc?export=download&id=${id}`);
      }
      upstream = await fetch(`${DRIVE}/files/${id}?alt=media&key=${encodeURIComponent(key)}`);
    }

    if (!upstream.ok) {
      return res.status(502).json({ error: 'drive-fetch-failed', status: upstream.status });
    }

    const buffer = Buffer.from(await upstream.arrayBuffer());

    // A file that grew since the catalogue was built can still overshoot.
    if (buffer.length > MAX_PROXY_BYTES) {
      res.setHeader('Cache-Control', 'public, s-maxage=3600');
      return res.redirect(302, `https://drive.google.com/uc?export=download&id=${id}`);
    }

    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
    res.setHeader('Content-Length', String(buffer.length));
    // Drive IDs never point at different content, so this can be cached hard.
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=31536000, immutable');
    res.setHeader('Content-Disposition',
      (wantsDownload ? 'attachment' : 'inline') + `; filename="${safeFileName(entry.name)}"`);
    // Stops the browser from second-guessing the type Drive gave us.
    res.setHeader('X-Content-Type-Options', 'nosniff');

    return res.status(200).send(buffer);

  } catch (e) {
    const msg = e instanceof Error ? e.message : 'error';
    console.error('gallery-image failed for', id, msg);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(502).json({ error: 'unavailable' });
  }
}
