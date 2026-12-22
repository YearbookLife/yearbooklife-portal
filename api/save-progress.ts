import { VercelRequest, VercelResponse } from '@vercel/node';
import {
  dealAccessBlocked,
  DEAL_ACCESS_PROPERTIES,
  DEAL_ACCESS_DENIED_MESSAGE
} from '../lib/deal-access';

// Saves the customer's self-reported book progress to their HubSpot deal.
// Called instantly when they click a progress pill on the dashboard.
//
// Only a signed-in adviser may write, and only to their OWN deal. Both are
// checked here on the server: the dashboard's own check runs in the browser
// and cannot protect anything, because this address can be called directly.

const HS = 'https://api.hubapi.com';

const ALLOWED = [
  'Not started / Need help',
  'Just started',
  'About halfway',
  'Nearly done',
  'Ready to submit'
];

async function hs(path: string, token: string, options: any = {}) {
  return fetch(HS + path, {
    ...options,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
}

/** Pulls the caller's Supabase access token out of the Authorization header. */
function bearerToken(req: VercelRequest): string {
  const h = String(req.headers.authorization || '');
  return h.toLowerCase().indexOf('bearer ') === 0 ? h.slice(7).trim() : '';
}

/** Confirms the caller is signed in. Returns their verified email, or null. */
async function callerEmail(req: VercelRequest): Promise<string | null> {
  try {
    const url = process.env.SUPABASE_URL;
    const anon = process.env.SUPABASE_ANON_KEY;
    const accessToken = bearerToken(req);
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
function isAdmin(yearbookTitle: any): boolean {
  const tags = String(yearbookTitle || '').split(/[,;]/).map(t => t.trim().toLowerCase());
  return tags.indexOf('p-yb') !== -1;
}

/** Is this email the Admin contact on this deal? */
async function ownsDeal(email: string, dealId: string, token: string): Promise<boolean> {
  try {
    const assocResp = await hs(`/crm/v3/objects/deals/${dealId}/associations/contacts`, token);
    if (!assocResp.ok) return false;
    const refs = (await assocResp.json()).results || [];

    for (const ref of refs) {
      const contactId = ref.toObjectId || ref.id;
      if (!contactId) continue;

      const cResp = await hs(`/crm/v3/objects/contacts/${contactId}?properties=email,yearbook_title`, token);
      if (!cResp.ok) continue;

      const props = (await cResp.json()).properties || {};
      if (String(props.email || '').trim().toLowerCase() !== email) continue;
      if (isAdmin(props.yearbook_title)) return true;
    }
    return false;
  } catch (e) {
    return false;
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // Same-origin only; no Access-Control-Allow-Origin header is sent.
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const token = process.env.HUBSPOT_ACCESS_TOKEN;
  if (!token) return res.status(500).json({ error: 'Server not configured' });

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const dealId = String(body.dealId || '').trim();
    const progress = String(body.progress || '').trim();
    // completed:true means they acted on the suggestion (booked a webinar,
    // opened the proofing guide). That is the second half of the check-in; the
    // dashboard stops asking once it is stamped. See initProgressCheckin.
    const completed = body.completed === true || String(body.completed) === 'true';

    if (!dealId) return res.status(400).json({ error: 'dealId required' });
    if (!completed && ALLOWED.indexOf(progress) === -1) {
      return res.status(400).json({ error: 'invalid progress value' });
    }

    // ---- who is calling, and is this deal theirs? ----------------------
    const email = await callerEmail(req);
    if (!email) {
      return res.status(401).json({ error: 'Please log in to your dashboard.' });
    }

    const allowed = await ownsDeal(email, dealId, token);
    if (!allowed) {
      return res.status(403).json({ error: 'This dashboard is not associated with your account.' });
    }

    // ---- is this school still a customer? ------------------------------
    // Owning the deal is not enough. Without this, a school that had gone Lost
    // could still write progress back onto its deal from a bookmarked tab,
    // which would also put it back on the reports Support works from.
    const accessResp = await hs(`/crm/v3/objects/deals/${dealId}?properties=${DEAL_ACCESS_PROPERTIES}`, token);
    if (!accessResp.ok) {
      return res.status(502).json({ error: 'Could not check this dashboard right now. Please try again.' });
    }
    const blockedReason = dealAccessBlocked((await accessResp.json()).properties);
    if (blockedReason) {
      console.log(`save-progress: refused deal ${dealId} for ${email} — ${blockedReason}`);
      return res.status(403).json({ error: DEAL_ACCESS_DENIED_MESSAGE });
    }

    // ---- safe to write -------------------------------------------------
    const properties: Record<string, any> = {};
    if (completed) {
      // HubSpot date properties want UTC midnight in milliseconds.
      const now = new Date();
      properties.book_progress_completed =
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    } else {
      properties.book_progress = progress;
      // A fresh answer starts a fresh round, so clear any previous completion.
      // Without this, someone who finished a round in January and updated their
      // answer in February would never see the new suggestion.
      properties.book_progress_completed = '';
    }

    let resp = await hs(`/crm/v3/objects/deals/${dealId}`, token, {
      method: 'PATCH',
      body: JSON.stringify({ properties })
    });

    let detail = resp.ok ? '' : await resp.text();

    // If the Book Progress Completed property has not been created in HubSpot
    // yet, HubSpot rejects the whole write and the customer's answer is lost
    // along with it. Rather than break the check-in for everyone until someone
    // adds the field, drop it and save what we can.
    if (!resp.ok && detail.indexOf('book_progress_completed') !== -1) {
      console.error('save-progress: the Book Progress Completed property does not exist in ' +
                    'HubSpot yet, so the follow-up cannot be recorded. Create it as a Date ' +
                    'picker on deals with internal name book_progress_completed.');
      delete properties.book_progress_completed;
      if (Object.keys(properties).length === 0) {
        return res.status(200).json({ ok: true, dealId, progress, completed, degraded: true });
      }
      resp = await hs(`/crm/v3/objects/deals/${dealId}`, token, {
        method: 'PATCH',
        body: JSON.stringify({ properties })
      });
      detail = resp.ok ? '' : await resp.text();
      if (resp.ok) {
        return res.status(200).json({ ok: true, dealId, progress, completed, degraded: true });
      }
    }

    if (!resp.ok) {
      return res.status(resp.status).json({ error: 'HubSpot update failed', detail });
    }

    return res.status(200).json({ ok: true, dealId, progress, completed });

  } catch (e) {
    const msg = e instanceof Error ? e.message : 'error';
    return res.status(500).json({ error: msg });
  }
}
