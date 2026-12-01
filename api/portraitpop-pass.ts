import { VercelRequest, VercelResponse } from '@vercel/node';
import crypto from 'crypto';

/**
 * MINT A PORTRAITPOP OPEN PASS
 *
 * The dashboard calls this when an adviser clicks the PortraitPop card. It asks
 * Supabase to confirm the caller really is signed in, then returns a pass good for
 * about two minutes. The dashboard immediately opens /api/portraitpop with it.
 *
 * The short life is the point: a copied address stops working almost at once.
 */

// ---------------------------------------------------------------------------
// Pass signing. Duplicated in each PortraitPop route on purpose, so these
// functions carry no dependency on any other file in the repo.
// ---------------------------------------------------------------------------

const OPEN_PASS_MS = 2 * 60 * 1000;
const SESSION_PASS_MS = 8 * 60 * 60 * 1000;

interface PassPayload { typ: 'open' | 'session'; email: string; exp: number; deal?: string; }

function getSecret(): string | null {
  const s = process.env.PORTRAITPOP_SECRET;
  return (s && s.length >= 16) ? s : null;
}

function signPass(payload: PassPayload, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return body + '.' + sig;
}

function verifyPass(pass: any, secret: string, expectedType: 'open' | 'session'): PassPayload | null {
  try {
    const raw = String(pass || '');
    const dot = raw.indexOf('.');
    if (dot < 1) return null;
    const body = raw.slice(0, dot);
    const sig = raw.slice(dot + 1);
    if (!body || !sig) return null;
    const expect = crypto.createHmac('sha256', secret).update(body).digest('base64url');
    if (sig.length !== expect.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
    const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!data || data.typ !== expectedType) return null;
    if (typeof data.exp !== 'number' || Date.now() > data.exp) return null;
    if (!data.email) return null;
    return data as PassPayload;
  } catch (e) {
    return null;
  }
}

/** Confirms the caller is signed into the portal. Returns their email, or null. */
async function emailFromSupabaseToken(accessToken: string): Promise<string | null> {
  try {
    const url = process.env.SUPABASE_URL;
    const anon = process.env.SUPABASE_ANON_KEY;
    if (!url || !anon || !accessToken) return null;
    const resp = await fetch(url + '/auth/v1/user', {
      headers: { 'apikey': anon, 'Authorization': 'Bearer ' + accessToken }
    });
    if (!resp.ok) return null;
    const user = await resp.json();
    const email = user && user.email ? String(user.email).trim().toLowerCase() : '';
    return email || null;
  } catch (e) {
    return null;
  }
}

/** "P-yb" is the internal HubSpot value for the "Admin" label. */
function isAdminTag(yearbookTitle: any): boolean {
  const tags = String(yearbookTitle || '').split(/[,;]/).map(t => t.trim().toLowerCase());
  return tags.indexOf('p-yb') !== -1;
}

/**
 * Is this email the Admin contact on this deal?
 *
 * The deal id comes from the dashboard, so it is checked rather than trusted:
 * without this someone could record their PortraitPop use against another
 * school. Failing this check only drops the usage record - it never stops the
 * tool opening, which is why the result is optional rather than an error.
 */
async function ownsDeal(email: string, dealId: string): Promise<boolean> {
  try {
    const token = process.env.HUBSPOT_ACCESS_TOKEN;
    if (!token || !/^\d+$/.test(dealId)) return false;
    const hs = (path: string) => fetch('https://api.hubapi.com' + path, {
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' }
    });

    const assoc = await hs(`/crm/v3/objects/deals/${dealId}/associations/contacts`);
    if (!assoc.ok) return false;
    const refs = (await assoc.json()).results || [];

    for (const ref of refs) {
      const contactId = ref.toObjectId || ref.id;
      if (!contactId) continue;
      const c = await hs(`/crm/v3/objects/contacts/${contactId}?properties=email,yearbook_title`);
      if (!c.ok) continue;
      const props = (await c.json()).properties || {};
      if (String(props.email || '').trim().toLowerCase() !== email) continue;
      if (isAdminTag(props.yearbook_title)) return true;
    }
    return false;
  } catch (e) {
    return false;
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') { res.status(200).end(); return; }

  const secret = getSecret();
  if (!secret) {
    console.error('PORTRAITPOP_SECRET is missing or shorter than 16 characters');
    return res.status(500).json({ ok: false, error: 'Tool not configured' });
  }

  try {
    const body: any = req.body || {};
    const accessToken = String(body.accessToken || '');

    const email = await emailFromSupabaseToken(accessToken);
    if (!email) {
      return res.status(401).json({ ok: false, error: 'Please log in to your dashboard first.' });
    }

    // Which school's dashboard they opened it from, so use can be reported per
    // school. Verified against their own account; dropped quietly if it does not
    // check out, because reporting is never a reason to refuse the tool.
    const claimed = String(body.dealId || '').trim();
    const deal = (claimed && await ownsDeal(email, claimed)) ? claimed : undefined;

    const pass = signPass({ typ: 'open', email: email, exp: Date.now() + OPEN_PASS_MS, deal: deal }, secret);
    return res.status(200).json({ ok: true, pass: pass });

  } catch (error) {
    console.error('portraitpop-pass error:', error);
    return res.status(500).json({ ok: false, error: 'Could not open the tool. Please try again.' });
  }
}
