import { VercelRequest, VercelResponse } from '@vercel/node';
import crypto from 'crypto';
import nodemailer from 'nodemailer';

const HS = 'https://api.hubapi.com';

// The Won-type stage IDs that should trigger a dashboard invite.
const WON_STAGE_IDS = [
  '995123631',   // Traditional PL Pipeline -> Won (Restored)
  '997997495',   // Print Order (Renewal) -> WON
  '995003294',   // Band Book Lead -> Won
  '999965603',   // Military Book Lead -> WON
  '1000097294',  // Media Guide Lead -> WON
  '1000857003',  // Dance/Cheer Lead -> WON
  '1000822951',  // Church Directory Lead -> WON
  '999098015',   // Doggy Day Care Lead -> WON
  '43137964',    // Print Order (Renewal) -> Multi-Year
  '1398312509',  // Primary Lead Pipeline (Instaquote) -> Closed WON
  '115016114',   // Traditional PL Pipeline -> Supplement Won (Restored)
  '115012142',   // Print Order (Renewal) -> Supplement Won
  '1410223525'   // Primary Lead Pipeline (Instaquote) -> Supplement WON
];

const DELAY_HOURS = 4; // Deals close by 5PM; sweep is 11PM (6h later), so same-day deals still go out that night. Small buffer for late edge cases.

// ============ SAFETY: TEST MODE ============
// While TEST_MODE is true, the function ONLY processes deals whose ID is in
// TEST_DEAL_IDS. Every other deal is ignored, so real customers are never touched.
// When you're ready to go live for everyone, set TEST_MODE = false.
const TEST_MODE = false;
const TEST_DEAL_IDS = ['62706477603']; // add more test deal IDs here as needed
// ===========================================

// Cap so we drip-feed the backlog at go-live.
// NOTE: this must stay at or below the Supabase email rate limit
// (Supabase dashboard -> Authentication -> Rate Limits -> "Rate limit for sending emails").
// Anything above that limit fails with a 429 and simply retries the next night.
const MAX_INVITES_PER_RUN = 75;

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

function isAdmin(yearbookTitle: any): boolean {
  const tags = String(yearbookTitle || '').split(/[,;]/).map(t => t.trim().toLowerCase());
  return tags.indexOf('p-yb') !== -1;
}
function isActivatedPortal(raw: any): boolean {
  const v = String(raw || '').trim().toLowerCase();
  return v === 'true' || v === 'yes';
}

// Delete-at-renewal: before sending a fresh invite, remove any EXISTING Supabase
// login for this email so the customer gets a clean new setup. This is safe for
// everyone: first-time customers have no existing login (nothing happens); returning
// customers get their old login cleared so the new invite creates a fresh one.
/**
 * Find a Supabase login by email address.
 *
 * Supabase's admin users endpoint has NO "find by email" filter. Passing
 * ?email=... is silently ignored and you get back the FIRST PAGE of every user
 * in the project. The previous version of this code searched only that page, so
 * once the portal had more logins than fit on one page it reported "no such
 * user" for almost everybody. The delete was then skipped and the invite that
 * followed was rejected as already registered - which is why returning admins
 * stopped receiving their links.
 *
 * Returns the user id, null when the address genuinely has no login, and throws
 * when the lookup itself failed, so callers can tell "not there" apart from
 * "could not tell".
 */
async function findUserByEmail(supabaseUrl: string, serviceKey: string, email: string): Promise<string | null> {
  const PER_PAGE = 1000;   // Supabase's maximum
  const MAX_PAGES = 25;    // 25,000 logins; far beyond anything expected here
  const target = String(email || '').trim().toLowerCase();
  if (!target) return null;

  for (let page = 1; page <= MAX_PAGES; page++) {
    const resp = await fetch(
      supabaseUrl + '/auth/v1/admin/users?per_page=' + PER_PAGE + '&page=' + page,
      { headers: { 'apikey': serviceKey, 'Authorization': 'Bearer ' + serviceKey } }
    );
    if (!resp.ok) {
      throw new Error('Supabase user lookup returned status ' + resp.status);
    }

    const data = await resp.json();
    const users = (data && data.users) ? data.users : (Array.isArray(data) ? data : []);

    const match = users.find(function (u: any) {
      return String(u.email || '').trim().toLowerCase() === target;
    });
    if (match && match.id) return String(match.id);

    // A short page means that was the last one.
    if (users.length < PER_PAGE) return null;
  }

  throw new Error('Supabase user lookup gave up after ' + MAX_PAGES + ' pages');
}

/**
 * Clear any existing Supabase login so a fresh invite creates a clean one.
 *
 * Return values are unchanged from before, so every caller keeps working:
 *   'deleted-existing' | 'no-existing-user' | 'lookup-failed' |
 *   'delete-failed'    | 'delete-error'
 *
 * The important distinction is 'no-existing-user' (we looked properly and there
 * is none) versus 'lookup-failed' (we could not find out). Callers must not
 * treat the second as the first.
 */
async function deleteExistingUser(supabaseUrl: string, serviceKey: string, email: string): Promise<string> {
  let userId: string | null;
  try {
    userId = await findUserByEmail(supabaseUrl, serviceKey, email);
  } catch (e) {
    console.error('deleteExistingUser: lookup failed for', email, e instanceof Error ? e.message : e);
    return 'lookup-failed';
  }

  if (!userId) return 'no-existing-user';

  try {
    const delResp = await fetch(
      supabaseUrl + '/auth/v1/admin/users/' + userId,
      { method: 'DELETE', headers: { 'apikey': serviceKey, 'Authorization': 'Bearer ' + serviceKey } }
    );
    return delResp.ok ? 'deleted-existing' : 'delete-failed';
  } catch (e) {
    return 'delete-error';
  }
}

// Send a short nightly summary of the cron run to the team.
// This is best-effort: if it fails, the cron still succeeds (invites already sent).
const REPORT_TO = 'heather@yearbooklife.com, production@yearbooklife.com';

async function sendRunReport(results: any, testMode: boolean): Promise<void> {
  try {
    const user = process.env.GMAIL_USER;       // Dashboard@yearbooklife.com
    const pass = process.env.GMAIL_APP_PASSWORD; // the 16-char app password
    if (!user || !pass) return; // no creds configured -> skip silently

    const invited = (results.invited || []).length;
    const errors = (results.errors || []).length;
    const skipped = (results.skipped || []).length;
    const checked = results.checked || 0;

    const invitedLines = (results.invited || [])
      .map(function (i: any) { return '  \u2022 ' + i.adminEmail + ' (deal ' + i.dealId + ')'; })
      .join('\n') || '  (none)';
        const errorLines = (results.errors || [])
      .map(function (e: any) { return '  \u2022 deal ' + e.dealId + ': ' + (e.detail || e.status || 'error'); })
      .join('\n') || '  (none)';

        // Group the skipped deals by reason. Reasons that need someone to DO something get
    // the deals listed underneath. The routine ones (per-run cap, delay window) are just
    // counted, since they resolve themselves on the next run.
    const ROUTINE_SKIPS = ['per-run cap reached', 'still within delay window'];
    const skipGroups: any = {};
    (results.skipped || []).forEach(function (s: any) {
      const r = s.reason || 'unknown';
      if (!skipGroups[r]) skipGroups[r] = [];
      skipGroups[r].push(s);
    });
    const skippedLines = Object.keys(skipGroups)
      .map(function (r) {
        const items = skipGroups[r];
        let line = '  \u2022 ' + items.length + ' \u2014 ' + r;
        if (ROUTINE_SKIPS.indexOf(r) === -1) {
          line += '\n' + items.map(function (s: any) {
            return '      - deal ' + s.dealId + (s.dealname ? ': ' + s.dealname : '');
          }).join('\n');
        }
        return line;
      })
      .join('\n') || '  (none)';
    const subject = 'Dashboard Invites \u2014 ' + invited + ' sent, ' + errors + ' errors'
      + (testMode ? ' [TEST MODE]' : '');

    const body =
      'Nightly dashboard invite run summary\n' +
      '=====================================\n\n' +
      (testMode ? '*** TEST MODE IS ON \u2014 only test deals processed ***\n\n' : '') +
      'Deals checked: ' + checked + '\n' +
      'Invites sent:  ' + invited + '\n' +
      'Skipped:       ' + skipped + '\n' +
      'Errors:        ' + errors + '\n\n' +
            'Skipped (by reason):\n' + skippedLines + '\n\n' +
      'Invited:\n' + invitedLines + '\n\n' +
      'Errors:\n' + errorLines + '\n\n' +
      'Time: ' + new Date().toISOString() + '\n';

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
    // Never let a report failure break the cron
    console.warn('run report email failed (ignored):', e);
  }
}


// ---------------------------------------------------------------------------
// STAFF / AUTOMATION GUARD
//
// This route is not for customers. It is triggered by Vercel's scheduler or by
// a member of staff, so it is protected by a shared secret rather than a login.
//
// The secret is accepted two ways:
//   - "Authorization: Bearer <secret>"  (how Vercel's scheduler sends it)
//   - "?secret=<secret>"                (so it can still be run by hand)
//
// This FAILS CLOSED. If CRON_SECRET is not set in the environment the route
// refuses every request and logs an error. It used to allow them through, as
// a deliberate safety valve while the secret was being rolled out; that is no
// longer needed now the scheduler is confirmed to authenticate.
//
// The consequence worth knowing: deleting CRON_SECRET no longer reverts these
// routes to running openly, it stops them entirely. If the nightly invite run
// ever needs to be restored in a hurry, fix or re-add the variable rather than
// removing it.
// ---------------------------------------------------------------------------
function sameSecret(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  } catch (e) {
    return false;
  }
}

function staffAuthorised(req: VercelRequest): boolean {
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

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!staffAuthorised(req)) {
    return res.status(401).json({ error: 'Not authorised' });
  }

  const hubspotToken = process.env.HUBSPOT_ACCESS_TOKEN;
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!hubspotToken || !supabaseUrl || !serviceKey) {
    return res.status(500).json({ error: 'Server not fully configured' });
  }

  const results: any = { testMode: TEST_MODE, checked: 0, invited: [], skipped: [], errors: [] };

  try {
    const cutoff = Date.now() - DELAY_HOURS * 60 * 60 * 1000; // closedate must be before this

    // 1) Find deals to consider.
    // TEST MODE: look up ONLY the specific test deals.
    // LIVE MODE: scan the Won stages for deals not yet invited.
    let searchBody: any;
    if (TEST_MODE) {
      searchBody = {
        filterGroups: [{
          filters: [
            { propertyName: 'hs_object_id', operator: 'IN', values: TEST_DEAL_IDS }
          ]
        }],
        properties: ['dealname', 'dealstage', 'portal_activated', 'closedate', 'dashboard_invite_sent', 'dashboard_activation_date'],
        limit: 100
      };
    } else {
            searchBody = {
        filterGroups: [{
          filters: [
            { propertyName: 'dealstage', operator: 'IN', values: WON_STAGE_IDS },
            { propertyName: 'dashboard_invite_sent', operator: 'NOT_HAS_PROPERTY' },
            // Without this, the search returns every Won deal back to 2017. Those old
            // deals have no portal_activated flag, so they get skipped every night and
            // permanently occupy all 100 slots — the queue never drains.
            { propertyName: 'portal_activated', operator: 'EQ', value: 'true' }
          ]
        }],
        // Newest deals first. The "Dashboard Reminders" workflow clears
        // Dashboard Invite Sent in batches every four weeks, which can put a few
        // hundred older deals into this queue at once. Oldest-first meant a school
        // that signed up today would sit behind that whole backlog, waiting days
        // for the login they just paid for. Newest-first keeps new customers at the
        // front; the re-invite backlog drains behind them over the following nights.
        sorts: [{ propertyName: 'createdate', direction: 'DESCENDING' }],
        properties: ['dealname', 'dealstage', 'portal_activated', 'closedate', 'dashboard_invite_sent', 'dashboard_activation_date'],
        limit: 100
      };
    }

    const searchResp = await hs('/crm/v3/objects/deals/search', hubspotToken, {
      method: 'POST',
      body: JSON.stringify(searchBody)
    });

    if (!searchResp.ok) {
      const detail = await searchResp.text();
      return res.status(searchResp.status).json({ error: 'Deal search failed', detail });
    }

    const deals = (await searchResp.json()).results || [];
    results.checked = deals.length;

        let invitesThisRun = 0;

    // Tracks which admin emails have already been sent an invite during THIS run.
    // One admin can be the contact on several deals. Sending them a second invite
    // deletes the login the first invite just created, which kills the link they
    // were sent. Their single login already reaches every school they manage.
    const invitedEmails = new Set<string>();

    for (const deal of deals) {
      const dealId = deal.id;
      const props = deal.properties || {};

      // SAFETY: in test mode, only process explicitly-allowed test deals
      if (TEST_MODE && TEST_DEAL_IDS.indexOf(String(dealId)) === -1) {
        results.skipped.push({ dealId, reason: 'test mode - not an allowed test deal' });
        continue;
      }

      // Verify the deal is actually in one of the qualifying Won/Multi-Year stages.
      // (In live mode the search already filters by stage; in test mode it does not,
      //  so this makes the test meaningful — the stage ID must genuinely match.)
      if (WON_STAGE_IDS.indexOf(String(props.dealstage)) === -1) {
        results.skipped.push({ dealId, reason: 'stage not in the qualifying list', dealstage: props.dealstage });
        continue;
      }

      // NEVER re-invite someone who is already using their dashboard.
      //
      // Sending an invite deletes the customer's existing Supabase login and
      // creates a fresh one, which wipes the password they set. That is harmless
      // for someone who never activated, and destructive for someone who did.
      //
      // The only way an activated deal reaches this loop is if its Dashboard
      // Invite Sent stamp was cleared - which the "Dashboard Reminders" workflow
      // does deliberately, to trigger a fresh login alongside each reminder email.
      // That workflow is supposed to enrol only deals with no activation date, and
      // it is rebuilt by hand every July 1, so a dropped filter is a real
      // possibility. This check means a mistake there cannot reach a customer.
      //
      // Deliberately placed above the per-run cap so it is always reported on the
      // night it happens, rather than hiding behind "cap reached" for days. It is
      // also not stamped back - leaving it unstamped means it reappears in
      // tomorrow's report, and keeps nagging until the workflow is fixed.
      if (props.dashboard_activation_date) {
        results.skipped.push({
          dealId,
          dealname: props.dealname,
          reason: 'already activated; invite stamp was cleared in error'
        });
        continue;
      }

      // Respect the per-run cap (drip-feeds the backlog at go-live)
      if (invitesThisRun >= MAX_INVITES_PER_RUN) {
        results.skipped.push({ dealId, reason: 'per-run cap reached' });
        continue;
      }

      // Guard against re-sending: if already stamped, skip. (Belt-and-suspenders;
      // live search already excludes these, but test mode search does not.)
      if (props.dashboard_invite_sent) {
        results.skipped.push({ dealId, reason: 'invite already sent' });
        continue;
      }

      // Must be portal-activated
      if (!isActivatedPortal(props.portal_activated)) {
        results.skipped.push({ dealId, reason: 'portal not activated' });
        continue;
      }

      // Must be at least DELAY_HOURS past the close date
      const closeStr = props.closedate;
      const closeMs = closeStr ? new Date(closeStr).getTime() : 0;
      if (!closeMs) {
        results.skipped.push({ dealId, reason: 'no close date' });
        continue;
      }
      if (closeMs > cutoff) {
        results.skipped.push({ dealId, reason: 'still within delay window', closedate: closeStr });
        continue;
      }

      // Find the Admin contact's email
      const assocResp = await hs(`/crm/v3/objects/deals/${dealId}/associations/contacts`, hubspotToken);
      if (!assocResp.ok) { results.skipped.push({ dealId, reason: 'assoc read failed' }); continue; }
      const contactRefs = (await assocResp.json()).results || [];

      let adminEmail = '';
      for (const ref of contactRefs) {
        const contactId = ref.toObjectId || ref.id;
        if (!contactId) continue;
        const cResp = await hs(`/crm/v3/objects/contacts/${contactId}?properties=email,yearbook_title`, hubspotToken);
        if (!cResp.ok) continue;
        const cProps = (await cResp.json()).properties || {};
        if (isAdmin(cProps.yearbook_title) && cProps.email) {
          adminEmail = String(cProps.email).trim().toLowerCase();
          break;
        }
      }

                  if (!adminEmail) {
        results.skipped.push({ dealId, reason: 'no admin email', dealname: props.dealname || '' });
        continue;
      }
      // DUPLICATE GUARD: this admin was already emailed earlier in this run, so stamp
      // the deal but do NOT send a second invite. A second invite would delete the
      // login the first one created and break the link they already have. One login
      // covers all of their schools via the multi-school picker.
      if (invitedEmails.has(adminEmail)) {
        const dupNow = new Date();
        const dupMidnight = Date.UTC(dupNow.getUTCFullYear(), dupNow.getUTCMonth(), dupNow.getUTCDate());
        await hs(`/crm/v3/objects/deals/${dealId}`, hubspotToken, {
          method: 'PATCH',
          body: JSON.stringify({ properties: { dashboard_invite_sent: dupMidnight } })
        });
        results.invited.push({
          dealId,
          adminEmail,
          note: 'same admin already invited in this run - stamped, no second email sent',
          deleteStep: 'skipped'
        });
        continue;
      }

      // Delete-at-renewal: clear any existing login for this email first, so a
      // returning admin gets a clean fresh setup. Harmless for first-time customers.
      const delResult = await deleteExistingUser(supabaseUrl, serviceKey, adminEmail);

      // Send the Supabase invite
      const inviteResp = await fetch(`${supabaseUrl}/auth/v1/invite`, {
        method: 'POST',
        headers: {
          'apikey': serviceKey,
          'Authorization': `Bearer ${serviceKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ email: adminEmail })
      });

      const inviteOk = inviteResp.ok;
      const inviteText = await inviteResp.text();
      const alreadyExists = inviteText.toLowerCase().includes('already') || inviteText.toLowerCase().includes('registered');

      // If we could not clear the old login, "already registered" does NOT mean the
      // customer was emailed — it means the stale login blocked the invite. Treat that
      // as an error so it retries tomorrow instead of being stamped as sent.
      const deleteFailed = (delResult === 'delete-failed' || delResult === 'lookup-failed' || delResult === 'delete-error');

      // Supabase saying "already registered" when we believed there was NO login
      // is a contradiction: it means the lookup missed an existing user, so the
      // delete was skipped and no email was sent. Stamping here would mark the
      // customer as invited and they would never be retried - the silent failure
      // that stopped returning admins getting their links.
      const staleLoginBlocked = (alreadyExists && delResult === 'no-existing-user');

      if (inviteOk || (alreadyExists && !deleteFailed && !staleLoginBlocked)) {
        const now = new Date();
        const utcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
        await hs(`/crm/v3/objects/deals/${dealId}`, hubspotToken, {
          method: 'PATCH',
          body: JSON.stringify({ properties: { dashboard_invite_sent: utcMidnight } })
        });
                invitesThisRun++;
        invitedEmails.add(adminEmail);
        results.invited.push({ dealId, adminEmail, note: inviteOk ? 'invited' : 'already existed (stamped anyway)', deleteStep: delResult });
      } else {
        results.errors.push({ dealId, adminEmail, status: inviteResp.status, detail: (deleteFailed ? 'login delete failed (' + delResult + ') \u2014 ' : '') + inviteText.substring(0, 200) });
      }
    }

    // Best-effort nightly summary email (won't block or fail the cron)
    await sendRunReport(results, TEST_MODE);

    return res.status(200).json({ ok: true, ...results });

  } catch (error) {
    console.error('cron-send-invites error:', error);
    const msg = error instanceof Error ? error.message : 'Unknown error';
    return res.status(500).json({ error: 'cron failed', detail: msg, results });
  }
}
