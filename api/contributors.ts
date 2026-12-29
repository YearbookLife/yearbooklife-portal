import { VercelRequest, VercelResponse } from '@vercel/node';
import nodemailer from 'nodemailer';
import {
  callerEmail,
  dealContacts,
  dealRole,
  dealAccessBlocked,
  isContributorEligible,
  listContributorRows,
  addContributorRow,
  revokeContributorRow,
  DEAL_ACCESS_PROPERTIES,
  DEAL_ACCESS_DENIED_MESSAGE
} from '../lib/deal-access';
import { findUserByEmail, sendSupabaseInvite } from '../lib/supabase-users';

/**
 * CONTRIBUTORS — an Admin sharing their dashboard with a Co-Admin or Principal.
 *
 * Three actions, all POST, all restricted to the Admin on that deal. A
 * contributor can use the dashboard but cannot invite or remove anybody; only
 * the contracted Admin manages the list.
 *
 *   list    — who can be invited, and who currently has access
 *   invite  — give access to one of the eligible people
 *   remove  — take it away again
 *
 * The invite list is built from HubSpot contacts already attached to the deal.
 * The Admin picks from it; they never type an address. That is the whole reason
 * this is safe to put in customers' hands — there is no way to aim an invite at
 * somebody who is not already on the account.
 */

const HS = 'https://api.hubapi.com';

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

function displayName(first: string, last: string, email: string): string {
  const n = [first, last].filter(Boolean).join(' ').trim();
  return n || email;
}

/**
 * Tell somebody they have been given access.
 *
 * Used only when they ALREADY have a login. We must not send them a Supabase
 * invite in that case: an invite deletes the existing login first, which would
 * wipe their password and break their access to any other school they help
 * with. So they get a plain note instead, pointing at the login they have.
 */
async function emailExistingUser(
  to: string, schoolName: string, invitedBy: string
): Promise<void> {
  try {
    const user = process.env.GMAIL_USER;
    const pass = process.env.GMAIL_APP_PASSWORD;
    if (!user || !pass) return;

    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com', port: 465, secure: true,
      auth: { user, pass }
    });

    await transporter.sendMail({
      from: 'YearbookLife Dashboard <' + user + '>',
      to,
      subject: 'You have been given access to the ' + schoolName + ' yearbook dashboard',
      text:
        invitedBy + ' has given you access to the yearbook dashboard for ' +
        schoolName + '.\n\n' +
        'You already have a YearbookLife dashboard login, so there is nothing to set up. ' +
        'Sign in as usual and ' + schoolName + ' will be there waiting for you.\n\n' +
        'https://yearbooklife-portal.vercel.app/login\n\n' +
        'If you were not expecting this, call us at 888-680-0143.\n'
    });
  } catch (e) {
    // Never fail the request over the notification; access is already granted.
    console.error('contributors: notice email failed for', to, e);
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  try {
    const token = process.env.HUBSPOT_ACCESS_TOKEN;
    if (!token) return res.status(500).json({ error: 'Server not configured' });

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const action = String(body.action || '').trim().toLowerCase();
    const dealId = String(body.dealId || '').trim();

    if (!/^\d+$/.test(dealId)) return res.status(400).json({ error: 'dealId required' });

    // ---- 1. Who is calling? -------------------------------------------
    const me = await callerEmail(req);
    if (!me) return res.status(401).json({ error: 'Please log in to your dashboard.' });

    // ---- 2. Is the school still a customer? ---------------------------
    const dealResp = await hs(
      `/crm/v3/objects/deals/${dealId}?properties=${DEAL_ACCESS_PROPERTIES},dealname`,
      token
    );
    if (!dealResp.ok) return res.status(502).json({ error: 'Could not reach HubSpot' });
    const dealProps = (await dealResp.json()).properties || {};

    const blocked = dealAccessBlocked(dealProps);
    if (blocked) {
      console.log(`contributors: refused deal ${dealId} for ${me} — ${blocked}`);
      return res.status(403).json({ error: DEAL_ACCESS_DENIED_MESSAGE });
    }

    // ---- 3. Only the Admin manages the list ---------------------------
    const contacts = await dealContacts(dealId, token);
    const role = await dealRole(me, dealId, token, contacts);

    if (role !== 'admin') {
      // A contributor gets the same answer as a stranger, so the response
      // cannot be used to probe who is on an account.
      return res.status(403).json({ error: 'Only the yearbook administrator can manage access.' });
    }

    const schoolName = String(dealProps.dealname || 'your school');
    const rows = await listContributorRows(dealId);
    const activeEmails = new Set(
      rows.filter(r => !r.revoked_at).map(r => String(r.contributor_email).toLowerCase())
    );

    // -------------------------------------------------------------- list
    if (action === 'list') {
      const eligible = contacts
        .filter(c => isContributorEligible(c.yearbookTitle))
        .filter(c => !activeEmails.has(c.email))
        .map(c => ({
          email: c.email,
          name: displayName(c.firstName, c.lastName, c.email)
        }));

      const active = rows
        .filter(r => !r.revoked_at)
        .map(r => {
          const c = contacts.find(x => x.email === String(r.contributor_email).toLowerCase());
          return {
            email: r.contributor_email,
            name: r.contributor_name ||
                  (c ? displayName(c.firstName, c.lastName, c.email) : r.contributor_email),
            invitedBy: r.invited_by_email,
            invitedAt: r.invited_at || null
          };
        });

      return res.status(200).json({ ok: true, eligible, active });
    }

    // ------------------------------------------------------------ invite
    if (action === 'invite') {
      const target = String(body.email || '').trim().toLowerCase();

      // The authorization tick is not decoration: it is the Admin taking
      // responsibility for what this person will be able to see and change.
      if (body.authorized !== true) {
        return res.status(400).json({ error: 'Please tick the box to confirm you authorize this person.' });
      }

      const contact = contacts.find(c => c.email === target);
      if (!contact || !isContributorEligible(contact.yearbookTitle)) {
        return res.status(400).json({
          error: 'That person is not listed on this account. If you need them added, ' +
                 'please call us at 888-680-0143.'
        });
      }

      if (activeEmails.has(target)) {
        return res.status(200).json({ ok: true, alreadyHadAccess: true });
      }

      const name = displayName(contact.firstName, contact.lastName, contact.email);

      // Does this person already have a login, perhaps for another school?
      let existingUser: string | null = null;
      let lookupFailed = false;
      try {
        existingUser = await findUserByEmail(target);
      } catch (e) {
        lookupFailed = true;
        console.error('contributors: Supabase lookup failed for', target, e);
      }

      // If we could not tell, do NOT send an invite. Inviting someone who
      // already has a login deletes it, and guessing wrong here would lock
      // them out of another school's dashboard.
      if (lookupFailed) {
        return res.status(502).json({
          error: 'Could not set that up just now. Please try again in a minute.'
        });
      }

      const recorded = await addContributorRow({
        deal_id: dealId,
        contributor_email: target,
        contributor_name: name,
        invited_by_email: me
      });

      // Already there — two clicks, or two admins at once. Not an error: the
      // person has the access the admin was asking for.
      if (!recorded.ok && recorded.code === 'duplicate') {
        return res.status(200).json({ ok: true, name, alreadyHadAccess: true });
      }

      if (!recorded.ok) {
        // Runtime logs do not come back for this project, so the reason has to
        // travel in the response or it is lost. Short code only, no internals.
        console.error(`contributors: could not record ${target} on ${dealId} — ${recorded.code}`);
        return res.status(502).json({
          error: 'Could not save that just now. Please try again in a minute.',
          code: recorded.code
        });
      }

      if (existingUser) {
        await emailExistingUser(target, schoolName, me);
      } else {
        const sent = await sendSupabaseInvite(target);
        if (!sent) {
          console.error('contributors: invite email failed for', target, 'on deal', dealId);
          // Access is recorded either way; they just have no login yet.
          return res.status(200).json({
            ok: true,
            name,
            warning: 'Access was granted, but the email did not go out. Please call us at 888-680-0143.'
          });
        }
      }

      console.log(`contributors: ${me} invited ${target} to deal ${dealId}`);
      return res.status(200).json({ ok: true, name, hadLoginAlready: !!existingUser });
    }

    // ------------------------------------------------------------ remove
    if (action === 'remove') {
      const target = String(body.email || '').trim().toLowerCase();
      if (!activeEmails.has(target)) {
        return res.status(400).json({ error: 'That person does not currently have access.' });
      }

      const ok = await revokeContributorRow(dealId, target, me);
      if (!ok) {
        return res.status(502).json({
          error: 'Could not remove that just now. Please try again in a minute.'
        });
      }

      // The login itself is left alone on purpose. They may well be helping
      // another school, and deleting it would lock them out of that too.
      console.log(`contributors: ${me} removed ${target} from deal ${dealId}`);
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: 'Unknown action' });

  } catch (error) {
    console.error('contributors error:', error);
    return res.status(500).json({ error: 'Something went wrong' });
  }
}
