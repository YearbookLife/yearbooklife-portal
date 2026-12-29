import { VercelRequest, VercelResponse } from '@vercel/node';
import crypto from 'crypto';
import {
  emailFromAccessToken,
  dealRole,
  dealAccessBlocked,
  DEAL_ACCESS_PROPERTIES,
  DEAL_ACCESS_DENIED_MESSAGE
} from '../lib/deal-access';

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

    const email = await emailFromAccessToken(accessToken);
    if (!email) {
      return res.status(401).json({ ok: false, error: 'Please log in to your dashboard first.' });
    }

    // The school this was opened from. This used to be optional and used only
    // for reporting — any signed-in person got a pass whether or not they had a
    // live deal, which meant a cancelled school kept PortraitPop after its
    // dashboard had closed. The tool now belongs to a school, not to a login.
    const token = process.env.HUBSPOT_ACCESS_TOKEN;
    const claimed = String(body.dealId || '').trim();

    if (!token || !/^\d+$/.test(claimed)) {
      return res.status(400).json({ ok: false, error: 'Please open PortraitPop from your dashboard.' });
    }

    const dealResp = await fetch(
      `https://api.hubapi.com/crm/v3/objects/deals/${claimed}?properties=${DEAL_ACCESS_PROPERTIES}`,
      { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
    );
    if (!dealResp.ok) {
      return res.status(502).json({ ok: false, error: 'Could not open the tool. Please try again.' });
    }

    const blocked = dealAccessBlocked((await dealResp.json()).properties);
    if (blocked) {
      console.log(`portraitpop-pass: refused deal ${claimed} for ${email} — ${blocked}`);
      return res.status(403).json({ ok: false, error: DEAL_ACCESS_DENIED_MESSAGE });
    }

    // Admin or invited contributor; anyone else is not working on this book.
    if (await dealRole(email, claimed, token) === null) {
      return res.status(403).json({ ok: false, error: 'This dashboard is not associated with your account.' });
    }

    const pass = signPass({ typ: 'open', email: email, exp: Date.now() + OPEN_PASS_MS, deal: claimed }, secret);
    return res.status(200).json({ ok: true, pass: pass });

  } catch (error) {
    console.error('portraitpop-pass error:', error);
    return res.status(500).json({ ok: false, error: 'Could not open the tool. Please try again.' });
  }
}
