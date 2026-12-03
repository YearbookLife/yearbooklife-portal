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
// SAFETY: every file is checked to be genuinely inside the gallery folder
// before anything is fetched. Without that check this endpoint would happily
// proxy ANY file on Google Drive that happens to be publicly shared, using our
// API key and our bandwidth.
//
// That check walks UP from the file through its parent folders, asking Drive
// directly. An earlier version instead fetched our own /api/gallery-list over
// HTTP and looked the id up in it, which broke the moment the deployment sat
// behind Vercel's access protection: the server's call to itself got the login
// wall instead of the catalogue, and every picture failed. Asking Drive needs
// no assumption about our own address being reachable.

const DRIVE = 'https://www.googleapis.com/drive/v3';
const ROOT_FOLDER_ID = '1CTeve2JnMvMmmQRRPiY-y81D2Di3381W';

// Vercel refuses to send a response body larger than about 4.5 MB. Tiles use
// Drive's small copy so they never come close; this only matters when a
// download has to pass through, and anything bigger goes to Drive directly.
const MAX_PROXY_BYTES = 4 * 1024 * 1024;

// The library is four levels deep (root > theme > category > subfolder), so a
// file is at most five hops from the root. The extra hop is slack; the cap is
// what stops a shortcut loop walking forever.
const MAX_WALK = 6;

// Remembering what we have already checked, per warm instance. The answer for
// a given file does not change, so this is only re-asked after an hour.
const LOOKUP_TTL_MS = 60 * 60 * 1000;
const LOOKUP_MAX = 3000;

interface FileInfo { ok: boolean; name: string; size: number; thumbUrl: string; at: number; }
const lookups = new Map<string, FileInfo>();

/** See api/gallery-list.ts for why this is duplicated rather than imported. */
function galleryOpen(req: VercelRequest): boolean {
  if (/^(1|true|yes|on)$/i.test(String(process.env.GALLERY_ENABLED || ''))) return true;

  const expected = String(process.env.GALLERY_PREVIEW_KEY || '');
  if (!expected) return false;

  const given = String((req.query && (req.query.k as string)) || '');
  if (given.length !== expected.length) return false;

  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  }
  return diff === 0;
}

/** Drive's thumbnail hosts, and nothing else. */
function isGoogleThumb(url: string): boolean {
  return /^https:\/\/[a-z0-9-]+\.(googleusercontent|google)\.com\//i.test(String(url));
}

async function driveGet(id: string, fields: string, key: string): Promise<any | null> {
  const resp = await fetch(
    `${DRIVE}/files/${id}?fields=${encodeURIComponent(fields)}&key=${encodeURIComponent(key)}`
  );
  if (!resp.ok) return null;
  return resp.json();
}

/**
 * Is this file inside the gallery folder, and what is it?
 * Walks up the parent chain until it reaches the gallery root or runs out.
 */
async function describeIfInGallery(id: string, key: string): Promise<FileInfo> {
  const cached = lookups.get(id);
  if (cached && (Date.now() - cached.at) < LOOKUP_TTL_MS) return cached;

  const miss: FileInfo = { ok: false, name: '', size: 0, thumbUrl: '', at: Date.now() };

  const file = await driveGet(id, 'name,size,thumbnailLink,parents,mimeType', key);
  if (!file) return miss;

  // Walk up. A file can technically sit in more than one folder, so follow the
  // first parent at each step; the library does not use multiple parents.
  let parents: string[] = file.parents || [];
  let inGallery = false;
  for (let hop = 0; hop < MAX_WALK && parents.length; hop++) {
    const parentId = String(parents[0]);
    if (parentId === ROOT_FOLDER_ID) { inGallery = true; break; }
    const parent = await driveGet(parentId, 'parents', key);
    if (!parent) break;
    parents = parent.parents || [];
  }

  const info: FileInfo = {
    ok: inGallery,
    name: String(file.name || 'artwork'),
    size: Number(file.size || 0),
    thumbUrl: isGoogleThumb(file.thumbnailLink || '')
      ? String(file.thumbnailLink).replace(/=s\d+(-c)?$/, '=s800')
      : '',
    at: Date.now()
  };

  // Keep the cache from growing without bound on a long-lived instance.
  if (lookups.size > LOOKUP_MAX) lookups.clear();
  lookups.set(id, info);
  return info;
}

/** Strips anything that would let a file name break the download header. */
function safeFileName(name: string): string {
  return String(name).replace(/[^A-Za-z0-9 ._()\[\]-]/g, '').slice(0, 120) || 'artwork';
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });

  // Shut until launch. Duplicated from gallery-list rather than shared: this
  // vercel.json builds every api/*.ts into its own function, so a shared
  // helper file would become a function of its own. See the note there for
  // what GALLERY_ENABLED and GALLERY_PREVIEW_KEY do.
  if (!galleryOpen(req)) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(404).json({ error: 'gallery-closed' });
  }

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
    const info = await describeIfInGallery(id, key);
    if (!info.ok) {
      // Either someone guessed an id, or Drive could not be reached. Both
      // should look the same from outside.
      return res.status(404).json({ error: 'not-in-gallery' });
    }

    // A TILE: serve Drive's small copy, not the print-resolution original.
    // The median piece is over 600KB and the largest is 18MB, so a wall of
    // originals would be hundreds of megabytes to open one category, and the
    // biggest are too large to pass through a Vercel response at all.
    let upstream: Response | null = null;
    if (!wantsDownload && info.thumbUrl) {
      try {
        const t = await fetch(info.thumbUrl);
        if (t.ok) upstream = t;
      } catch (e) {
        // Thumbnail links go stale. Fall through to the original below.
      }
    }

    if (!upstream) {
      // No small copy to be had. The original is the only option, and if it is
      // too big to pass through us, Drive serves it directly.
      if (info.size && info.size > MAX_PROXY_BYTES) {
        res.setHeader('Cache-Control', 'public, s-maxage=3600');
        return res.redirect(302, `https://drive.google.com/uc?export=download&id=${id}`);
      }
      upstream = await fetch(`${DRIVE}/files/${id}?alt=media&key=${encodeURIComponent(key)}`);
    }

    if (!upstream.ok) {
      return res.status(502).json({ error: 'drive-fetch-failed', status: upstream.status });
    }

    const buffer = Buffer.from(await upstream.arrayBuffer());

    // A file that grew since it was last looked at can still overshoot.
    if (buffer.length > MAX_PROXY_BYTES) {
      res.setHeader('Cache-Control', 'public, s-maxage=3600');
      return res.redirect(302, `https://drive.google.com/uc?export=download&id=${id}`);
    }

    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
    res.setHeader('Content-Length', String(buffer.length));
    // Drive ids never point at different content, so this can be cached hard.
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=31536000, immutable');
    res.setHeader('Content-Disposition',
      (wantsDownload ? 'attachment' : 'inline') + `; filename="${safeFileName(info.name)}"`);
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
