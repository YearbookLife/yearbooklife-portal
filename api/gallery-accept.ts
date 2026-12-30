import { VercelRequest, VercelResponse } from '@vercel/node';
import nodemailer from 'nodemailer';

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

const ALERT_TO = 'heather@yearbooklife.com, production@yearbooklife.com';

/**
 * Tell staff about an acceptance that could not be saved.
 *
 * This endpoint lets the designer through whatever happens — being shut out of
 * the artwork because a database is having a bad day helps nobody. The cost of
 * that is a lost record, and before this existed the loss was silent: the
 * gallery_agreements table sat empty for weeks in Dec 2026 because the service
 * role had never been granted access, and nothing said so. Vercel returns no
 * runtime logs for this project, so console.error goes nowhere.
 *
 * The email carries the acceptance itself, so the record can be written down by
 * hand and nothing is actually lost.
 *
 * One email per failure, deliberately. If the database is down and twenty
 * designers accept, that is twenty emails — but each one carries a record that
 * would otherwise be gone, so batching them would defeat the point.
 */
async function alertLostAcceptance(record: any, reason: string): Promise<void> {
  try {
    const user = process.env.GMAIL_USER;
    const pass = process.env.GMAIL_APP_PASSWORD;
    if (!user || !pass) return;

    const r = record || {};
    const who = [r.first_name, r.last_name].filter(Boolean).join(' ') || '(no name captured)';
    const school = r.school_name || '(school not identified)';

    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user: user, pass: pass }
    });

    await transporter.sendMail({
      from: 'YearbookLife Dashboard <' + user + '>',
      to: ALERT_TO,
      subject: 'Art gallery acceptance NOT saved — ' + school,
      text:
        'Somebody accepted the art gallery agreement and it could NOT be saved.\n' +
        'They were let into the artwork anyway, which is intended, so nothing is\n' +
        'broken for them. But the record is only in this email.\n\n' +
        'Write it into gallery_agreements by hand if you want to keep it:\n\n' +
        '  Name:    ' + who + '\n' +
        '  School:  ' + school + '\n' +
        '  Deal ID: ' + (r.deal_id || '(none on the link)') + '\n' +
        '  Time:    ' + new Date().toISOString() + '\n\n' +
        'Why it failed:\n  ' + reason + '\n\n' +
        'If this says permission denied, the service role has lost access to the\n' +
        'table. In the Supabase SQL editor:\n\n' +
        '  grant all on table gallery_agreements to service_role;\n\n' +
        'A table the API can reach shows a small globe next to its name in the\n' +
        'Supabase table editor. No globe means no access.\n'
    });
  } catch (e) {
    // An alert that fails must never take the gallery down with it.
    console.error('gallery-accept: could not send the lost-acceptance alert', e);
  }
}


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

  // Declared out here so a failure in the catch can still report who it was.
  let record: any = null;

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

    record = {
      first_name: firstName,
      last_name: lastName,
      school_name: verifiedSchool || school || null,
      deal_id: /^\d+$/.test(dealId) ? dealId : null,
      user_agent: clean(req.headers['user-agent'], 300) || null,
      ip_address: callerIp(req) || null
    };

    if (!url || !serviceKey) {
      console.error('gallery-accept: Supabase is not configured; acceptance not stored:',
                    JSON.stringify(record));
      await alertLostAcceptance(record, 'Supabase is not configured for this deployment');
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
      await alertLostAcceptance(record, `Supabase refused the write (HTTP ${resp.status}): ${detail}`);
      return res.status(200).json({ ok: true, stored: false });
    }

    return res.status(200).json({ ok: true, stored: true });

  } catch (e) {
    const msg = e instanceof Error ? e.message : 'error';
    console.error('gallery-accept failed:', msg);
    await alertLostAcceptance(record, 'The request threw before the acceptance could be stored: ' + msg);
    return res.status(200).json({ ok: true, stored: false });
  }
}
