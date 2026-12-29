import { VercelRequest, VercelResponse } from '@vercel/node';
import {
  callerEmail,
  dealRole,
  dealAccessBlocked,
  DEAL_ACCESS_PROPERTIES,
  DEAL_ACCESS_DENIED_MESSAGE
} from '../lib/deal-access';

/**
 * DEAL DATA FOR THE DASHBOARD
 *
 * Returns the contract details the dashboard displays.
 *
 * This route is only for a signed-in adviser asking for THEIR OWN deal. Two
 * things are checked on the server before any data is returned:
 *
 *   1. The caller holds a valid Supabase session (proves who they are).
 *   2. That person is the Admin contact on the deal they asked for
 *      (proves they are allowed to see it).
 *
 * The dashboard also checks this in the browser, but a browser check only
 * tidies up what a user sees. It cannot protect anything, because anyone can
 * call this address directly and never load the dashboard page at all. The
 * check below is the one that actually matters.
 */

const HS = 'https://api.hubapi.com';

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

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // Same-origin only. No Access-Control-Allow-Origin header is sent, so another
  // website cannot read the response from a visitor's browser. Note this stops
  // browsers, not command-line tools - the auth check below is the real guard.
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  try {
    const dealId = String(req.query.dealId || '').trim();

    if (!dealId) {
      return res.status(400).json({ error: 'dealId parameter required' });
    }

    const accessToken = process.env.HUBSPOT_ACCESS_TOKEN;
    if (!accessToken) {
      return res.status(500).json({ error: 'Server not configured' });
    }

    // ---- 1. Who is calling? -------------------------------------------
    const email = await callerEmail(req);
    if (!email) {
      return res.status(401).json({ error: 'Please log in to your dashboard.' });
    }

    // ---- 2. Is this deal theirs? --------------------------------------
    // The Admin on the deal, or a contributor they invited. Same test the deal
    // picker uses, so a bookmarked link cannot disagree with what is listed.
    const role = await dealRole(email, dealId, accessToken);
    const allowed = role !== null;
    if (!allowed) {
      // Same message either way, so this cannot be used to discover which
      // deal IDs exist.
      return res.status(403).json({ error: 'This dashboard is not associated with your account.' });
    }

    // ---- 3. Safe to return the data -----------------------------------
    const dealResponse = await hs(
      `/crm/v3/objects/deals/${dealId}?properties=${DEAL_ACCESS_PROPERTIES},dealname,plan_choice,submit_date,cover_due_date,final___of_books,final___of_pages,final_binding_type,book_size,paper_weight,delivery_est_,final_base_price_per_book,multi_year_term,contract_shipping,books_shipping_address,books_shipping_address_2,books_shipping_city,books_shipping_state,books_shipping_zip,optional_item_1,optional_item_1_price,optional_item_2,optional_item_2_price,optional_item_3,optional_item_3_price,invoiceurl,canva_google_drive,canva_submission_form_link,canvacoverdimensions,cover_width,cover_height,cover_gap,urgent_portal_message,portal_message_title,portal_message_type,final_review_completed,book_progress,book_progress_completed`,
      accessToken
    );

    if (!dealResponse.ok) {
      return res.status(dealResponse.status).json({
        error: `HubSpot API error: ${dealResponse.statusText}`
      });
    }

    const dealData = await dealResponse.json();
    const properties = dealData.properties || {};

    // ---- 2b. Is this school still a customer? -------------------------
    // Checked here rather than in ownsDeal so it costs no extra request: the
    // stage and the activation flag came back with the data above. A school
    // that has gone Lost, or whose Portal Activated has been switched off,
    // is refused even when the caller is a genuine Admin on the deal.
    const blockedReason = dealAccessBlocked(properties);
    if (blockedReason) {
      console.log(`hubspot-deal: refused deal ${dealId} for ${email} — ${blockedReason}`);
      return res.status(403).json({ error: DEAL_ACCESS_DENIED_MESSAGE });
    }

    const customerData = {
      dealId: dealId,
      // 'admin' or 'contributor'. The dashboard shows the Dashboard Access
      // block only to an admin; contributors use the dashboard but do not
      // manage who else can reach it.
      role: role,
      dealName: properties.dealname || '',
      schoolName: properties.dealname || 'School Name',
      planChoice: normalizePlanChoice(properties.plan_choice),
      numBooks: parseInt(properties.final___of_books || '0'),
      numPages: parseInt(properties.final___of_pages || '0'),
      bindingType: properties.final_binding_type || 'N/A',
      bookSize: properties.book_size || 'N/A',
      paperWeight: properties.paper_weight || 'N/A',
      submitDate: properties.submit_date || 'TBD',
      coverDueDate: properties.cover_due_date || '',
      finalReviewCompleted: properties.final_review_completed || '',
      bookProgress: properties.book_progress || '',
      bookProgressCompleted: properties.book_progress_completed || '',
      deliveryDate: properties.delivery_est_ || 'TBD',
      basePricePerBook: parseFloat(properties.final_base_price_per_book || '0'),
      multiYearTerm: properties.multi_year_term || 'N/A',
      shipping: properties.contract_shipping || 'N/A',
      shipAddress: properties.books_shipping_address || '',
      shipAddress2: properties.books_shipping_address_2 || '',
      shipCity: properties.books_shipping_city || '',
      shipState: properties.books_shipping_state || '',
      shipZip: properties.books_shipping_zip || '',
      optionalItem1: properties.optional_item_1 || '',
      optionalItem1Price: parseFloat(properties.optional_item_1_price || '0'),
      optionalItem2: properties.optional_item_2 || '',
      optionalItem2Price: parseFloat(properties.optional_item_2_price || '0'),
      optionalItem3: properties.optional_item_3 || '',
      optionalItem3Price: parseFloat(properties.optional_item_3_price || '0'),
      invoiceUrl: properties.invoiceurl || '',
      canvaGoogleDrive: properties.canva_google_drive || '',
      canvaSubmissionForm: properties.canva_submission_form_link || '',
      canvaCoverDimensions: properties.canvacoverdimensions || '',
      coverWidth: properties.cover_width || '',
      coverHeight: properties.cover_height || '',
      coverGap: properties.cover_gap || '',
      urgentMessage: properties.urgent_portal_message || '',
      messageTitle: properties.portal_message_title || '',
      messageType: properties.portal_message_type || 'info'
    };

    return res.status(200).json({ success: true, data: customerData });

  } catch (error) {
    console.error('Error fetching HubSpot deal:', error);
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    return res.status(500).json({
      error: 'Failed to fetch deal data',
      details: errorMessage
    });
  }
}

function normalizePlanChoice(choice: string | undefined): string {
  if (!choice) return 'Pictavo';

  const trimmed = choice.trim();
  const normalized = trimmed.toUpperCase();

  // Total Digital variants: pass the EXACT value through so the dashboard can
  // tell the three variants apart (Total Digital / DP, Total Digital - Print It, Total Digital / W).
  if (normalized.includes('TOTAL DIGITAL')) {
    return trimmed;
  }

  // Match on keywords so any variation routes correctly:
  // e.g. "Canva (DP)", "Canva (PI)", "Canva-Print (DP)", "Canva-Print (PI)" all -> Canva
  if (normalized.includes('CANVA')) {
    return 'Canva';
  }

  if (normalized.includes('YBLIVE') || normalized.includes('YB LIVE')) {
    return 'YBLive';
  }

  if (normalized.includes('PICTAVO')) {
    return 'Pictavo';
  }

  return 'Pictavo';
}
