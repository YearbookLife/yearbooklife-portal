import { VercelRequest, VercelResponse } from '@vercel/node';
import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { LOST_STAGE_IDS } from '../lib/deal-access';

// ============================================================================
// SWITCH OFF PORTAL ACTIVATED FOR CANCELLED CUSTOMERS
//
// Each night, finds deals sitting in a cancelled-customer stage that still
// have Portal Activated set to Yes, and sets it to No.
//
// WHAT THIS IS AND IS NOT FOR
//
// This does NOT close the dashboard. `lib/deal-access.ts` already refuses a
// deal in one of these stages the moment the stage changes, on every dashboard
// route. This job exists so HubSpot AGREES with that: Support can look at a
// record and see the portal is off, rather than seeing Yes on a school whose
// dashboard stopped working hours earlier.
//
// The portal cannot react to a stage change directly — it only runs when a
// customer loads a page or when a cron fires — so this is the closest thing to
// "when the stage changes, switch the flag". A school cancelled at 9am still
// reads Yes in HubSpot until this runs. Their dashboard is already closed in
// the meantime.
//
// IT KEEPS ENFORCING
//
// While a deal sits in a cancelled stage, every run sets the flag back to No.
// Ticking it to Yes to let a school back in will be undone that night. To
// genuinely reinstate a school, move the deal out of the cancelled stage
// FIRST, then set the flag.
//
// IT IS ONE-WAY
//
// Nothing here ever sets the flag back to Yes, and the invite cron requires
// Yes, so a school switched off this way receives no further activation
// emails. That is deliberate — cancelled means no more invites. Bringing a
// school back is a manual step in HubSpot: move the stage, then tick the flag.
// ============================================================================

const HS = 'https://api.hubapi.com';
const REPORT_TO = 'heather@yearbooklife.com';

// Safety cap. Only a handful of deals should ever qualify in one night (three
// did when this was written). A run that wants to change more than this has
// almost certainly had a stage added to LOST_STAGE_IDS that should not be
// there, so it stops and reports instead of rewriting the CRM.
const MAX_PER_RUN = 50;

// Set to true to see what a run WOULD change without writing anything. The
// report email says which mode it ran in either way.
const DRY_RUN = false;

async function hs(path: string, token: string, options: any = {}) {
  return fetch(HS + path, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
}

function sameSecret(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  } catch (e) {
    return false;
  }
}

// Fails closed, like the other crons: with no CRON_SECRET set, this route
// refuses every request rather than running openly.
function authorised(req: VercelRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error('CRON_SECRET is not set in Vercel, so this route cannot run');
    return false;
  }
  const h = String(req.headers.authorization || '');
  const fromHeader = h.toLowerCase().indexOf('bearer ') === 0 ? h.slice(7).trim() : '';
  const fromQuery = String(req.query.secret || '').trim();
  return sameSecret(fromHeader, secret) || sameSecret(fromQuery, secret);
}

async function sendReport(subject: string, body: string) {
  try {
    const user = process.env.GMAIL_USER;
    const pass = process.env.GMAIL_APP_PASSWORD;
    if (!user || !pass) return;

    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user: user, pass: pass }
    });

    await transporter.sendMail({
      from: 'YearbookLife Dashboard <' + user + '>',
      to: REPORT_TO,
      subject: subject,
      text: body
    });
  } catch (e) {
    // Never let a report failure break the run; the work is already done.
    console.error('cron-lost-deactivate: report email failed', e);
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method === 'OPTIONS') return res.status(200).end();

  if (!authorised(req)) {
    return res.status(401).json({ error: 'Not authorised' });
  }

  const token = process.env.HUBSPOT_ACCESS_TOKEN;
  if (!token) {
    return res.status(500).json({ error: 'Server not configured' });
  }

  // A guard against this job being pointed at everything by mistake. If the
  // stage list is ever emptied, do nothing rather than match every deal.
  if (LOST_STAGE_IDS.length === 0) {
    return res.status(200).json({ ok: true, message: 'No cancelled stages configured; nothing to do.' });
  }

  const switchedOff: string[] = [];
  const failed: string[] = [];

  try {
    const searchResp = await hs('/crm/v3/objects/deals/search', token, {
      method: 'POST',
      body: JSON.stringify({
        filterGroups: [{
          filters: [
            { propertyName: 'dealstage', operator: 'IN', values: LOST_STAGE_IDS },
            { propertyName: 'portal_activated', operator: 'EQ', value: 'true' }
          ]
        }],
        properties: ['dealname', 'dealstage', 'portal_activated'],
        limit: 100
      })
    });

    if (!searchResp.ok) {
      const detail = await searchResp.text();
      console.error('cron-lost-deactivate: deal search failed', searchResp.status, detail);
      return res.status(502).json({ error: 'HubSpot search failed', status: searchResp.status });
    }

    const found = (await searchResp.json()).results || [];

    // Too many to be the normal picture — stop and raise it rather than write.
    if (found.length > MAX_PER_RUN) {
      const msg =
        'Stopped without changing anything.\n\n' +
        found.length + ' deals matched, which is above the ' + MAX_PER_RUN + ' cap.\n\n' +
        'That usually means a stage was added to LOST_STAGE_IDS in lib/deal-access.ts\n' +
        'that should not be there. Check what is sitting in each stage before\n' +
        'raising the cap: a stage with "Lost" in its name does not always mean\n' +
        'the school has stopped making a book.\n\n' +
        'Time: ' + new Date().toISOString() + '\n';
      await sendReport('Dashboard cancel run STOPPED — ' + found.length + ' deals matched', msg);
      return res.status(200).json({ ok: false, stopped: true, matched: found.length });
    }

    for (const deal of found) {
      const dealId = String(deal.id);
      const name = (deal.properties && deal.properties.dealname) || '(no name)';

      if (DRY_RUN) {
        switchedOff.push(dealId + '  ' + name + '  (dry run, not written)');
        continue;
      }

      const patchResp = await hs(`/crm/v3/objects/deals/${dealId}`, token, {
        method: 'PATCH',
        body: JSON.stringify({ properties: { portal_activated: 'false' } })
      });

      if (patchResp.ok) {
        switchedOff.push(dealId + '  ' + name);
      } else {
        failed.push(dealId + '  ' + name + '  (HTTP ' + patchResp.status + ')');
      }
    }

    // Only write a report when there was something to say, so this does not
    // add a nightly empty email to the two that already arrive.
    if (switchedOff.length || failed.length) {
      const body =
        'Schools in a cancelled stage that still had Portal Activated set to Yes.\n' +
        'Their dashboards were already closed; this switches the HubSpot flag to\n' +
        'match, and stops any further activation emails.\n\n' +
        'Mode:          ' + (DRY_RUN ? 'DRY RUN - nothing was written' : 'live') + '\n' +
        'Switched off:  ' + switchedOff.length + '\n' +
        'Failed:        ' + failed.length + '\n\n' +
        'Switched off:\n' + (switchedOff.join('\n') || '  (none)') + '\n\n' +
        'Failed:\n' + (failed.join('\n') || '  (none)') + '\n\n' +
        'To bring a school back: move the deal out of the cancelled stage FIRST,\n' +
        'then set Portal Activated to Yes. Setting the flag while the deal is\n' +
        'still in a cancelled stage will be undone by the next run.\n\n' +
        'Time: ' + new Date().toISOString() + '\n';

      await sendReport(
        'Dashboard cancel run — ' + switchedOff.length + ' switched off, ' + failed.length + ' errors',
        body
      );
    }

    return res.status(200).json({
      ok: true,
      dryRun: DRY_RUN,
      switchedOff: switchedOff.length,
      failed: failed.length
    });

  } catch (error) {
    console.error('cron-lost-deactivate error:', error);
    const msg = error instanceof Error ? error.message : 'Unknown error';
    return res.status(500).json({ error: 'Run failed', detail: msg });
  }
}
