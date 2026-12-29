import { VercelRequest, VercelResponse } from '@vercel/node';
import {
  callerEmail,
  dealAccessBlocked,
  dealRole,
  DEAL_ACCESS_PROPERTIES
} from '../lib/deal-access';

const HS = 'https://api.hubapi.com';

async function hs(path: string, token: string, options: any = {}) {
  const resp = await fetch(HS + path, {
    ...options,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  return resp;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // Same-origin only; no Access-Control-Allow-Origin header is sent.
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  const debug: any = { steps: [] };

  try {
    const token = process.env.HUBSPOT_ACCESS_TOKEN;
    const wantDebug = req.query.debug === '1';

    // The email is taken from the VERIFIED session, never from the query
    // string. Previously any email could be passed in, which turned this
    // route into a way to look up other people's deals.
    const email = await callerEmail(req);
    if (!email) {
      return res.status(401).json({ error: 'Please log in to your dashboard.' });
    }

    if (!token) return res.status(500).json({ error: 'Server not configured' });

    // 1) Find contact(s) by email
    const searchResp = await hs('/crm/v3/objects/contacts/search', token, {
      method: 'POST',
      body: JSON.stringify({
        filterGroups: [{
          filters: [{ propertyName: 'email', operator: 'EQ', value: email }]
        }],
        properties: ['email', 'yearbook_title', 'firstname', 'lastname'],
        limit: 10
      })
    });

    if (!searchResp.ok) {
      const detail = await searchResp.text();
      return res.status(searchResp.status).json({ error: 'Contact lookup failed', status: searchResp.status, detail });
    }

    const searchData = await searchResp.json();
    const contacts = searchData.results || [];
    debug.steps.push({ step: 'contact_search', found: contacts.length });

    if (contacts.length === 0) {
      return res.status(200).json(wantDebug ? { deals: [], debug } : { deals: [] });
    }

    const activeDeals: any[] = [];
    const seenDealIds = new Set<string>();

    for (const contact of contacts) {
      const contactId = contact.id;

      // Every contact on this address is followed up, not just Admin-tagged
      // ones. A Co-Admin or Principal who has been invited as a contributor
      // reaches their dashboard through the same picker, and dealRole below is
      // what decides — skipping non-Admins here would hide those schools while
      // the direct link still opened them.
      const assocResp = await hs(`/crm/v3/objects/contacts/${contactId}/associations/deals`, token);
      if (!assocResp.ok) {
        debug.steps.push({ step: 'assoc_fail', contactId, status: assocResp.status });
        continue;
      }

      const assocData = await assocResp.json();
      const dealRefs = assocData.results || [];

      for (const ref of dealRefs) {
        const dealId = ref.toObjectId || ref.id;
        if (!dealId || seenDealIds.has(String(dealId))) continue;
        seenDealIds.add(String(dealId));

        const dealResp = await hs(`/crm/v3/objects/deals/${dealId}?properties=${DEAL_ACCESS_PROPERTIES},dealname`, token);
        if (!dealResp.ok) continue;

        const deal = await dealResp.json();
        const props = deal.properties || {};

        // Same test the dashboard itself applies, so a school cannot be missing
        // from this list but still reachable by its direct link, or the reverse.
        // This used to look only at Portal Activated, which left a school that
        // had gone Lost sitting in the picker until someone unticked the flag.
        const blockedReason = dealAccessBlocked(props);

        // Admin, invited contributor, or neither. Same answer the dashboard
        // itself uses, so the picker and a bookmarked link cannot disagree.
        const role = blockedReason ? null : await dealRole(email, String(dealId), token);

        debug.steps.push({ step: 'deal_check', dealId, dealName: props.dealname, dealstage_raw: props.dealstage, portal_activated_raw: props.portal_activated, blockedReason: blockedReason, role: role });

        if (!blockedReason && role) {
          activeDeals.push({
            dealId: String(dealId),
            dealName: props.dealname || 'Your Yearbook',
            role: role
          });
        }
      }
    }

    return res.status(200).json(wantDebug ? { deals: activeDeals, debug } : { deals: activeDeals });

  } catch (error) {
    console.error('find-my-deals error:', error);
    const msg = error instanceof Error ? error.message : 'Unknown error';
    return res.status(500).json({ error: 'Lookup failed', detail: msg, debug });
  }
}
