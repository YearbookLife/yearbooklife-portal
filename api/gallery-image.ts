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
// That check walks DOWN from the gallery folder, listing it the same way
// gallery-list does, and keeps the result for an hour.
//
// Two earlier attempts are worth recording so nobody tries them again:
//
//  1. Fetching our own /api/gallery-list over HTTP and looking the id up in
//     it. That broke the moment the deployment sat behind Vercel's access
//     protection, because the server's call to itself got the login wall
//     instead of the catalogue, and every picture failed with a 502.
//
//  2. Walking UP from the file with files.get?fields=parents. Drive does not
//     give an anonymous API key the parent of a link-shared file, so the walk
//     found nothing and every picture 404'd. files.list with "'<id>' in
//     parents" DOES work anonymously, which is what this uses.

const DRIVE = 'https://www.googleapis.com/drive/v3';
const ROOT_FOLDER_ID = '1CTeve2JnMvMmmQRRPiY-y81D2Di3381W';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

// Vercel refuses to send a response body larger than about 4.5 MB. Tiles use
// Drive's small copy so they never come close; this only matters when a
// download has to pass through, and anything bigger goes to Drive directly.
const MAX_PROXY_BYTES = 4 * 1024 * 1024;

/**
 * Where to send someone for a file too big to pass through us.
 *
 * NOT drive.google.com/uc?export=download. For anything over a few megabytes
 * that address answers with Google's "can't scan this file for viruses"
 * warning page instead of the file. The gallery starts downloads in a hidden
 * frame, so that page rendered invisibly and the download simply never
 * happened: clicking the button appeared to do nothing at all. Every one of
 * the 78 pieces over 4MB was affected, including all the templates.
 *
 * drive.usercontent.google.com with confirm=t answers with the file itself.
 */
function bigFileUrl(id: string): string {
  return `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`;
}

// The library is four levels deep (root > theme > category > subfolder).
// The cap is what stops a stray shortcut or a loop walking forever.
const MAX_DEPTH = 5;

// How long a built index is kept on a warm instance. Art is added in bulk a
// few times a year, so an hour is generous.
const INDEX_TTL_MS = 60 * 60 * 1000;

interface FileInfo { name: string; size: number; thumbUrl: string; }
let index: Map<string, FileInfo> | null = null;
let indexAt = 0;
let building: Promise<Map<string, FileInfo>> | null = null;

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

/** Everything directly inside one folder, following Drive's paging. */
async function listFolder(folderId: string, key: string): Promise<any[]> {
  const out: any[] = [];
  let pageToken = '';
  for (let page = 0; page < 20; page++) {
    const params = new URLSearchParams({
      q: `'${folderId}' in parents and trashed = false`,
      fields: 'nextPageToken, files(id, name, mimeType, size, thumbnailLink)',
      pageSize: '1000',
      key: key
    });
    if (pageToken) params.set('pageToken', pageToken);
    const resp = await fetch(`${DRIVE}/files?${params.toString()}`);
    if (!resp.ok) throw new Error(`Drive list failed for ${folderId}: ${resp.status}`);
    const data = await resp.json();
    for (const f of (data.files || [])) out.push(f);
    pageToken = data.nextPageToken || '';
    if (!pageToken) break;
  }
  return out;
}

/** Adds every file under one folder to the index, depth first. */
async function collect(folderId: string, key: string, into: Map<string, FileInfo>, depth: number) {
  if (depth > MAX_DEPTH) return;
  const entries = await listFolder(folderId, key);
  const folders: any[] = [];
  for (const e of entries) {
    if (e.mimeType === FOLDER_MIME) { folders.push(e); continue; }
    into.set(String(e.id), {
      name: String(e.name || 'artwork'),
      size: Number(e.size || 0),
      thumbUrl: isGoogleThumb(e.thumbnailLink || '')
        ? String(e.thumbnailLink).replace(/=s\d+(-c)?$/, '=s800')
        : ''
    });
  }
  await Promise.all(folders.map(f => collect(f.id, key, into, depth + 1)));
}

/**
 * The set of files that genuinely live in the gallery folder, with what each
 * one is. Built once per instance per hour; concurrent callers share the one
 * build rather than each starting their own.
 */
async function galleryIndex(key: string): Promise<Map<string, FileInfo>> {
  if (index && (Date.now() - indexAt) < INDEX_TTL_MS) return index;
  if (building) return building;

  building = (async () => {
    const built = new Map<string, FileInfo>();
    await collect(ROOT_FOLDER_ID, key, built, 0);
    index = built;
    indexAt = Date.now();
    return built;
  })();

  try {
    return await building;
  } finally {
    building = null;
  }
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
    const info = (await galleryIndex(key)).get(id);
    if (!info) {
      // Either someone guessed an id, or it is a file outside the gallery.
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
        return res.redirect(302, bigFileUrl(id));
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
      return res.redirect(302, bigFileUrl(id));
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
