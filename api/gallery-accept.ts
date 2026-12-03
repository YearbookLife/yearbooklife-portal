import { VercelRequest, VercelResponse } from '@vercel/node';

// Records that somebody accepted the proprietary-use agreement before being
// let into the Exclusive Art Gallery.
//
// Deliberately NOT in HubSpot. These are often outside designers an adviser
// passed the link to, not customers, and putting them in the CRM would create
// contact records for people YearbookLife has no relationship with. They go to
// a Supabase table that only this server can read or write, and staff read
// them in the Supabase table editor.
//
// The table has row level security switched on with no policies, which means
// the public anon key cannot see a single row. Only the service role key used
// here can write. Do not switch that off.
//
// Writing a record must never be what stops someone getting to the artwork:
// if Supabase is down, the acceptance is logged for us to find and the visitor
// is let through. The agreement is shown and agreed to either way, which is
// the part that actually matters.

const TABLE = 'gallery_agreements';

/** Trims and caps a free-text field so nothing unbounded reaches the database. */
function clean(value: any, max: number): string {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/**
 * Looks the school up from the deal, rather than believing the name on the
 * link. The gallery address is meant to be passed around, so anyone could
 * edit the school in it before forwarding it on; the deal id is what the
 * dashboard put there, and HubSpot is the only thing that says what it means.
 * Falls back to the name on the link only when there is no deal id at all.
 */
async function schoolFromDeal(dealId: string): Promise<string> {
  try {
    const token = process.env.HUBSPOT_ACCESS_TOKEN;
    if (!token || !/^\d+$/.test(dealId)) return '';
    const resp = await fetch(
      `https://api.hubapi.com/crm/v3/objects/deals/${dealId}?properties=dealname,school_name`,
      { headers: { 'Authorization': `Bearer ${token}` } }
    );
    if (!resp.ok) return '';
    const props = (await resp.json()).properties || {};
    return String(props.school_name || props.dealname || '').trim();
  } catch (e) {
    return '';
  }
}

/** The visitor's address, as far forward as Vercel reports it. */
function callerIp(req: VercelRequest): string {
  const fwd = String(req.headers['x-forwarded-for'] || '');
  const first = fwd.split(',')[0].trim();
  return first || String(req.socket && (req.socket as any).remoteAddress || '');
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  // Shut until launch, so nobody can push junk into the agreement records
  // before the gallery is even open. Duplicated per file because this
  // vercel.json builds every api/*.ts into its own function; see gallery-list.
  const enabled = /^(1|true|yes|on)$/i.test(String(process.env.GALLERY_ENABLED || ''));
  if (!enabled) {
    const expected = String(process.env.GALLERY_PREVIEW_KEY || '');
    const given = String((req.query && (req.query.k as string)) || '');
    let okKey = expected.length > 0 && given.length === expected.length;
    if (okKey) {
      let diff = 0;
      for (let i = 0; i < expected.length; i++) {
        diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
      }
      okKey = diff === 0;
    }
    if (!okKey) return res.status(404).json({ error: 'gallery-closed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});

    const firstName = clean(body.firstName, 80);
    const lastName  = clean(body.lastName, 80);
    const school    = clean(body.school, 200);
    const dealId    = clean(body.dealId, 40);

    if (!firstName || !lastName) {
      return res.status(400).json({ error: 'name-required' });
    }

    const url = process.env.SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    const verifiedSchool = await schoolFromDeal(dealId);

    const record = {
      first_name: firstName,
      last_name: lastName,
      school_name: verifiedSchool || school || null,
      deal_id: /^\d+$/.test(dealId) ? dealId : null,
      user_agent: clean(req.headers['user-agent'], 300) || null,
      ip_address: callerIp(req) || null
    };

    if (!url || !serviceKey) {
      // Not configured yet. Log it so the acceptance is not simply lost,
      // and let them through: the agreement was still shown and accepted.
      console.error('gallery-accept: Supabase is not configured; acceptance not stored:',
                    JSON.stringify(record));
      return res.status(200).json({ ok: true, stored: false });
    }

    const resp = await fetch(`${url}/rest/v1/${TABLE}`, {
      method: 'POST',
      headers: {
        'apikey': serviceKey,
        'Authorization': `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=minimal'
      },
      body: JSON.stringify(record)
    });

    if (!resp.ok) {
      const detail = (await resp.text()).substring(0, 300);
      console.error('gallery-accept: could not store acceptance:', resp.status, detail,
                    JSON.stringify(record));
      // Still let them in. See the note at the top of this file.
      return res.status(200).json({ ok: true, stored: false });
    }

    return res.status(200).json({ ok: true, stored: true });

  } catch (e) {
    const msg = e instanceof Error ? e.message : 'error';
    console.error('gallery-accept failed:', msg);
    return res.status(200).json({ ok: true, stored: false });
  }
}
