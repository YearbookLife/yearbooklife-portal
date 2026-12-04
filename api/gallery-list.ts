import { VercelRequest, VercelResponse } from '@vercel/node';

// Builds the Exclusive Art Gallery's catalogue by walking the shared Google
// Drive folder, so adding artwork in Drive is all it takes for it to appear
// on the gallery page. Nobody has to touch this code to publish new art.
//
// The folder is shared "anyone with the link can view", so a plain Google API
// key is enough. There is no service account and no OAuth: the key can only
// read files that are already public, and nothing else in anyone's Drive.
//
// This endpoint is deliberately PUBLIC. The gallery page has to work for an
// outside designer who was sent the link and has no dashboard login, so there
// is nobody to authenticate. It returns artwork names and IDs only.
//
// HOW THE LIBRARY IS ORGANISED (set up by the design team, not by this code):
//   <root>/
//     Comic Book/                  <- a theme
//       kit_info.txt               <- "words: comic, heroes..." + "grades: Pre-K to 12"
//       Backgrounds/               <- a category
//         Comic Background 35 [general].jpg
//       Clip_Art/
//         Paint Splatter [art, clubs].png
//       Canva_Extras/
//         Templates/               <- grade-by-grade .pptx files
//         Previews/
//
// Two conventions are read out of the library rather than hard-coded, so the
// gallery keeps working if themes or categories are added or renamed:
//   - kit_info.txt gives each theme its search words and grade range.
//   - Anything in [square brackets] in a file name is that piece's tags,
//     e.g. "Bang [word, action].png" -> tags: word, action.

const ROOT_FOLDER_ID = '1CTeve2JnMvMmmQRRPiY-y81D2Di3381W';
const DRIVE = 'https://www.googleapis.com/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

// How long the built catalogue is served from Vercel's cache before Drive is
// asked again. Art is added in bulk a few times a year, so an hour is plenty
// and it keeps us far inside Google's free quota no matter how many designers
// have the link open.
const CACHE_SECONDS = 3600;

// Depth guard. The real library is 3 levels deep (theme > category >
// subfolder); this stops a stray shortcut or a loop from walking forever.
const MAX_DEPTH = 4;

interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  thumbnailLink?: string;
}

// The artwork is full print resolution: the median piece is over 600KB and the
// largest background is 18MB. Showing a wall of those as thumbnails would pull
// 609MB to open Comic Book > Backgrounds alone, which is hopeless on school
// wi-fi, and the biggest ones are too large to pass through a Vercel response
// at all. Drive will hand back a small resized copy of any picture, so that is
// what the tiles use; the full file is only ever fetched on a download.
const THUMB_SIZE = 800;

/** Re-sizes Drive's thumbnail link, which arrives asking for a tiny s220. */
function thumbUrlFor(file: DriveFile): string {
  const link = String(file.thumbnailLink || '');
  if (!link) return '';
  // Only ever Google's own thumbnail hosts; gallery-image checks this again.
  if (!/^https:\/\/[a-z0-9-]+\.(googleusercontent|google)\.com\//i.test(link)) return '';
  return link.replace(/=s\d+(-c)?$/, '=s' + THUMB_SIZE);
}

/** Lists everything directly inside one folder, following Drive's paging. */
async function listFolder(folderId: string, key: string): Promise<DriveFile[]> {
  const out: DriveFile[] = [];
  let pageToken = '';

  for (let page = 0; page < 20; page++) {
    const params = new URLSearchParams({
      q: `'${folderId}' in parents and trashed = false`,
      fields: 'nextPageToken, files(id, name, mimeType, size, modifiedTime, thumbnailLink)',
      pageSize: '1000',
      orderBy: 'name',
      key: key
    });
    if (pageToken) params.set('pageToken', pageToken);

    const resp = await fetch(`${DRIVE}/files?${params.toString()}`);
    if (!resp.ok) {
      throw new Error(`Drive list failed for ${folderId}: ${resp.status} ${await resp.text()}`);
    }
    const data = await resp.json();
    for (const f of (data.files || [])) out.push(f as DriveFile);

    pageToken = data.nextPageToken || '';
    if (!pageToken) break;
  }
  return out;
}

/** Reads a small text file (kit_info.txt) straight out of Drive. */
async function readTextFile(fileId: string, key: string): Promise<string> {
  try {
    const resp = await fetch(`${DRIVE}/files/${fileId}?alt=media&key=${encodeURIComponent(key)}`);
    if (!resp.ok) return '';
    return (await resp.text()).slice(0, 2000);
  } catch (e) {
    return '';
  }
}

/**
 * "Bang [word, action].png" -> { title: "Bang", tags: ["word", "action"] }
 * A file with no brackets simply has no tags; the extension is always dropped
 * so the gallery never shows ".png" to a customer.
 */
function parseName(raw: string): { title: string; tags: string[] } {
  const noExt = String(raw).replace(/\.[A-Za-z0-9]{1,5}$/, '');
  const match = noExt.match(/\[([^\]]*)\]/);
  const tags = match
    ? match[1].split(',').map(t => t.trim()).filter(Boolean)
    : [];
  const title = noExt.replace(/\[[^\]]*\]/g, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return { title: title || noExt, tags };
}

/** "words: comic, heroes" + "grades: Pre-K to 12" out of kit_info.txt. */
function parseKitInfo(text: string): { words: string[]; grades: string } {
  const words: string[] = [];
  let grades = '';
  for (const line of String(text).split(/\r?\n/)) {
    const [rawKey, ...rest] = line.split(':');
    if (!rest.length) continue;
    const key = rawKey.trim().toLowerCase();
    const value = rest.join(':').trim();
    if (key === 'words') {
      for (const w of value.split(',')) { const t = w.trim(); if (t) words.push(t); }
    } else if (key === 'grades') {
      grades = value;
    }
  }
  return { words, grades };
}

function isImage(mimeType: string): boolean {
  return String(mimeType).indexOf('image/') === 0;
}

/** A plain-English label for anything that is not an image. */
function kindOf(mimeType: string): string {
  const m = String(mimeType);
  if (isImage(m)) return 'image';
  if (m.indexOf('presentationml') !== -1 || m.indexOf('presentation') !== -1) return 'slides';
  if (m.indexOf('pdf') !== -1) return 'pdf';
  if (m.indexOf('text/') === 0) return 'text';
  return 'file';
}

interface Section { name: string; path: string; items: any[]; }

/**
 * Walks one theme and flattens its folders into a list of sections.
 * "Canva_Extras/Templates" comes back as a section in its own right, named
 * for its path, so nothing in the library is hidden from the gallery just
 * because it happens to sit one level deeper.
 */
async function walkTheme(folderId: string, key: string, trail: string[], depth: number): Promise<Section[]> {
  if (depth > MAX_DEPTH) return [];

  const entries = await listFolder(folderId, key);
  const folders = entries.filter(e => e.mimeType === FOLDER_MIME);
  const files = entries.filter(e => e.mimeType !== FOLDER_MIME && e.name !== 'kit_info.txt');

  const sections: Section[] = [];

  if (files.length) {
    sections.push({
      // Tidy the folder names the design team uses: Clip_Art -> Clip Art.
      name: (trail[trail.length - 1] || 'General').replace(/[_-]+/g, ' ').trim(),
      path: trail.join(' / '),
      items: files.map(f => {
        const parsed = parseName(f.name);
        return {
          id: f.id,
          title: parsed.title,
          tags: parsed.tags,
          kind: kindOf(f.mimeType),
          fileName: f.name,
          // Used by gallery-image to spot files too big to pass through
          // a Vercel response, which get sent to Drive directly instead.
          bytes: Number(f.size || 0),
          // Drive's own small copy, used for the tile. Empty if Drive did not
          // offer one, in which case gallery-image falls back to the file.
          thumbUrl: thumbUrlFor(f),
          // Only images can show a thumbnail; a .pptx template gets a card,
          // unless applyTemplatePreviews finds it a matching preview picture.
          thumb: isImage(f.mimeType),
          // Which file's picture to show for this one. Normally itself; for a
          // template it is the design team's exported preview of that layout.
          thumbId: f.id
        };
      })
    });
  }

  const nested = await Promise.all(
    folders.map(f => walkTheme(f.id, key, trail.concat([f.name]), depth + 1))
  );
  for (const group of nested) for (const s of group) sections.push(s);

  return sections;
}

/**
 * Is the gallery open to the public yet?
 *
 * Hiding the Quick Link on the dashboard stops customers FINDING the gallery,
 * but the page and these endpoints answer anyone who types the address. Until
 * launch that is not good enough, so the artwork itself is shut off here.
 *
 * GALLERY_ENABLED=true opens it to everyone. While it is unset or false, the
 * only way in is ?k=<GALLERY_PREVIEW_KEY>, so the gallery can still be built
 * and checked on the real site without a customer stumbling into it.
 */
function galleryOpen(req: VercelRequest): boolean {
  if (/^(1|true|yes|on)$/i.test(String(process.env.GALLERY_ENABLED || ''))) return true;

  const expected = String(process.env.GALLERY_PREVIEW_KEY || '');
  if (!expected) return false;

  const given = String((req.query && (req.query.k as string)) || '');
  if (given.length !== expected.length) return false;

  // Compared character by character over the whole string, so how much of the
  // key is right cannot be worked out from how fast the answer comes back.
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  }
  return diff === 0;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });

  if (!galleryOpen(req)) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(404).json({ error: 'gallery-closed' });
  }

  const key = process.env.GOOGLE_DRIVE_API_KEY;
  if (!key) {
    // Said plainly, because this is the first thing anyone will hit if the
    // Vercel variable was never added.
    return res.status(503).json({
      error: 'gallery-not-configured',
      message: 'The art gallery is not switched on yet. GOOGLE_DRIVE_API_KEY is missing in Vercel.'
    });
  }

  try {
    const top = await listFolder(ROOT_FOLDER_ID, key);
    const themeFolders = top.filter(e => e.mimeType === FOLDER_MIME);

    /**
     * A .pptx template cannot be previewed honestly. Google renders it without
     * the fonts the design team used, substitutes a wider one, and words break
     * in the middle: YEARBOOK comes out as "YEARBO OK". Nothing can be done
     * about that from here, because the fonts are not inside the file.
     *
     * What CAN be done: the design team exports a picture of each layout from
     * PowerPoint, where the fonts do exist, and those look right. Good Vibes
     * and Scrapbook already have them, numbered to match:
     *
     *     01_Good_Vibes.pptx   <->  01_Layout_Preview.jpg
     *
     * So any template whose name starts with a number is shown using the
     * preview picture with the same number, when the theme has one. A theme
     * without them keeps Google's render, which is wrong-looking but still
     * shows the layout, and the gallery explains why.
     *
     * To fix a theme, drop numbered preview pictures into its Previews folder.
     * No code change is needed.
     */
    function leadingNumber(name: string): string {
      const m = String(name).match(/^(\d{1,3})[_\-. ]/);
      return m ? String(Number(m[1])) : '';
    }

    /**
     * The other naming the design team uses: a combined file holding every
     * layout at once, previewed by a combined picture.
     *
     *     All_20_Editable_Layouts.pptx  <->  All_20_Templates.jpg
     *
     * Keyed on the first two words, so All_20 pairs with All_20 and nothing
     * else. All_25_Backgrounds and All_51_Clip_Art sit in the same folder and
     * must not be picked up by mistake.
     */
    function comboKey(name: string): string {
      const m = String(name).replace(/\.[A-Za-z0-9]{1,5}$/, '').match(/^(all[_\-. ]\d{1,3})/i);
      return m ? m[1].toLowerCase().replace(/[_\-. ]/g, '_') : '';
    }

    function applyTemplatePreviews(sections: Section[]): void {
      const byNumber = new Map<string, string>();
      const byCombo = new Map<string, string>();
      for (const s of sections) {
        if (!/preview/i.test(s.name)) continue;
        for (const item of s.items) {
          if (!item.thumb) continue;            // pictures only
          const n = leadingNumber(item.fileName);
          if (n && !byNumber.has(n)) byNumber.set(n, item.id);
          const c = comboKey(item.fileName);
          if (c && !byCombo.has(c)) byCombo.set(c, item.id);
        }
      }
      if (!byNumber.size && !byCombo.size) return;

      for (const s of sections) {
        if (/preview/i.test(s.name)) continue;  // leave the previews themselves alone
        for (const item of s.items) {
          if (item.thumb) continue;             // already a picture of itself
          const n = leadingNumber(item.fileName);
          const c = comboKey(item.fileName);
          const match = (n && byNumber.get(n)) || (c && byCombo.get(c)) || undefined;
          if (match) {
            item.thumbId = match;
            item.thumb = true;
          }
        }
      }
    }

    const themes = await Promise.all(themeFolders.map(async (folder) => {
      const entries = await listFolder(folder.id, key);
      const kitFile = entries.find(e => e.name === 'kit_info.txt');
      const kit = kitFile ? parseKitInfo(await readTextFile(kitFile.id, key)) : { words: [], grades: '' };
      const sections = await walkTheme(folder.id, key, [folder.name], 1);
      applyTemplatePreviews(sections);
      return {
        id: folder.id,
        name: folder.name,
        words: kit.words,
        grades: kit.grades,
        count: sections.reduce((n, s) => n + s.items.length, 0),
        sections: sections
      };
    }));

    const inOrder = themes
      .filter(t => t.count > 0)
      .sort((a, b) => a.name.localeCompare(b.name));

    // Served from Vercel's cache for an hour, then refreshed in the
    // background so nobody ever waits for the Drive walk.
    res.setHeader('Cache-Control',
      `public, s-maxage=${CACHE_SECONDS}, stale-while-revalidate=86400`);

    return res.status(200).json({
      ok: true,
      builtAt: new Date().toISOString(),
      themeCount: inOrder.length,
      itemCount: inOrder.reduce((n, t) => n + t.count, 0),
      themes: inOrder
    });

  } catch (e) {
    const msg = e instanceof Error ? e.message : 'error';
    console.error('gallery-list failed:', msg);
    // Never cache a failure, or one bad minute would be served for an hour.
    res.setHeader('Cache-Control', 'no-store');
    return res.status(502).json({ error: 'drive-unavailable', message: msg });
  }
}
