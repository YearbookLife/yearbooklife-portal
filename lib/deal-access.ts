/**
 * WHO MAY OPEN A DASHBOARD — the single source of truth.
 *
 * This logic used to be copy-pasted into every route that needed it: isAdmin
 * lived in eight files, callerEmail in four, ownsDeal in three. They all agreed
 * with each other, but only by luck — and the one time two checks drifted
 * apart, a school that had gone Lost disappeared from the deal picker while its
 * bookmarked dashboard link kept working. Anything about who may see what now
 * belongs in this file and nowhere else.
 *
 * There are two ways to reach a dashboard:
 *
 *   ADMIN       — the contact is tagged "Admin" (internal value P-yb) on that
 *                 deal in HubSpot. This is the contracted adviser.
 *
 *   CONTRIBUTOR — a Co-Admin or Principal on the same deal whom an Admin has
 *                 invited from inside the dashboard. They see and do everything
 *                 the Admin can. Nobody becomes a contributor automatically:
 *                 carrying the tag is not enough, an Admin has to invite them.
 *
 * A contributor's access hangs off the Admin who invited them. When that Admin
 * loses their Admin tag on the deal — they left the school, or the tag moved to
 * somebody else — every contributor they invited loses access too, even if
 * another Admin remains. That is deliberate. Principals often do not hear that
 * their yearbook adviser has gone, and being locked out is how they find out;
 * they ring us, and we can tell them. The remaining Admin re-invites in one
 * click.
 *
 * On top of all that, a deal in a cancelled stage, or with Portal Activated
 * switched off, is closed to everyone regardless.
 */

import type { VercelRequest } from '@vercel/node';

const HS = 'https://api.hubapi.com';

// ---------------------------------------------------------------------------
// Stages and tags
// ---------------------------------------------------------------------------

/**
 * The stage that ends dashboard access.
 *
 * HubSpot has 18 Lost-type stages and this list was all 18 to begin with. That
 * was wrong: checked against live data, 26 deals sat in a Lost stage with
 * Portal Activated still Yes, and 21 of them had submit dates in 2027 — schools
 * still in production on this season's book. 18 were in "Lost-Long Term", which
 * records that a school will not renew NEXT year, not that it has finished with
 * us. Closing those would have cut off schools mid-season.
 *
 * Before adding a stage, look at what is sitting in it. A stage with "Lost" in
 * its name does not always mean the school has stopped making a book.
 */
export const LOST_STAGE_IDS: string[] = [
  '157344077'    // Print Order (Renewal) -> Lost / Cancel ACTIVE Customer
];

/**
 * HubSpot's "Yearbook Title" is multi-select, and the values the API returns
 * are the INTERNAL ones, which are not the labels shown in the UI:
 *
 *   label "Admin"                   -> value "P-yb"
 *   label "Co-Admin"                -> value "Co-Chair"
 *   label "Principal/Head of School"-> value "Principal/Head of School"
 *
 * Several values arrive on one contact separated by semicolons or commas.
 */
export const ADMIN_TAG = 'p-yb';

/**
 * Tags an Admin may invite as a contributor. Everything else on the deal —
 * Payment Contact, Designer, Contract Signer, PTA/PTO President, User Only,
 * Other, Partner — is not offered.
 *
 * Note that Principal/Head of School is carried by over 20,000 contacts across
 * the marketing database, so it is only meaningful alongside the rule that the
 * contact must already be attached to THIS deal.
 */
export const CONTRIBUTOR_TAGS = ['co-chair', 'principal/head of school'];

function parseTags(yearbookTitle: any): string[] {
  return String(yearbookTitle == null ? '' : yearbookTitle)
    .split(/[,;]/)
    .map(t => t.trim().toLowerCase())
    .filter(Boolean);
}

export function isAdmin(yearbookTitle: any): boolean {
  return parseTags(yearbookTitle).indexOf(ADMIN_TAG) !== -1;
}

/** Could an Admin invite this contact? Being eligible is not having access. */
export function isContributorEligible(yearbookTitle: any): boolean {
  const tags = parseTags(yearbookTitle);
  if (tags.indexOf(ADMIN_TAG) !== -1) return false;   // already gets in on their own
  return CONTRIBUTOR_TAGS.some(t => tags.indexOf(t) !== -1);
}

// ---------------------------------------------------------------------------
// Is the school still a customer?
// ---------------------------------------------------------------------------

/** Portal Activated is a HubSpot checkbox, so it arrives as a string. */
export function isActivatedPortal(raw: any): boolean {
  const v = String(raw == null ? '' : raw).trim().toLowerCase();
  return v === 'true' || v === 'yes';
}

export function isLostStage(raw: any): boolean {
  const v = String(raw == null ? '' : raw).trim();
  return v !== '' && LOST_STAGE_IDS.indexOf(v) !== -1;
}

/**
 * The deal properties `dealAccessBlocked` needs. Append to a HubSpot
 * `?properties=` list so the check costs no extra request.
 */
export const DEAL_ACCESS_PROPERTIES = 'dealstage,portal_activated';

/**
 * Why this deal's dashboard is closed, or null when it may be served.
 *
 * The string is for logs only. Never send it to the customer: both reasons
 * return the same message, so a response cannot be used to work out which deal
 * ids exist or what stage a school is in.
 */
export function dealAccessBlocked(props: any): string | null {
  const p = props || {};
  if (isLostStage(p.dealstage)) return 'deal is in a cancelled stage';
  if (!isActivatedPortal(p.portal_activated)) return 'Portal Activated is not Yes';
  return null;
}

/** The one message a blocked caller ever sees, whatever the reason. */
export const DEAL_ACCESS_DENIED_MESSAGE =
  'This dashboard is no longer available. Please contact us at 888-680-0143 if you think this is a mistake.';

// ---------------------------------------------------------------------------
// Who is calling?
// ---------------------------------------------------------------------------

function bearerToken(req: VercelRequest): string {
  const h = String(req.headers.authorization || '');
  return h.toLowerCase().indexOf('bearer ') === 0 ? h.slice(7).trim() : '';
}

/**
 * The caller's verified email, or null.
 *
 * Taken from the Supabase session, NEVER from the query string or body. These
 * routes once accepted an email as a parameter, which turned them into a way to
 * read other people's deals.
 *
 * Fails closed: missing, expired, forged, or Supabase unreachable -> null.
 */
export async function callerEmail(req: VercelRequest): Promise<string | null> {
  return emailFromAccessToken(bearerToken(req));
}

/**
 * The same check for a token that did not arrive in a header.
 *
 * PortraitPop posts its access token in the request body, because the tool
 * opens on its own origin and cannot rely on the dashboard's headers.
 */
export async function emailFromAccessToken(accessToken: string): Promise<string | null> {
  try {
    const url = process.env.SUPABASE_URL;
    const anon = process.env.SUPABASE_ANON_KEY;
    if (!url || !anon || !accessToken) return null;

    const resp = await fetch(url + '/auth/v1/user', {
      headers: { apikey: anon, Authorization: 'Bearer ' + accessToken }
    });
    if (!resp.ok) return null;

    const user = await resp.json();
    const e = user && user.email ? String(user.email).trim().toLowerCase() : '';
    return e || null;
  } catch (e) {
    return null;
  }
}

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

// ---------------------------------------------------------------------------
// The contributor record
// ---------------------------------------------------------------------------

export const CONTRIBUTORS_TABLE = 'dashboard_contributors';

export interface ContributorRow {
  id?: number;
  deal_id: string;
  contributor_email: string;
  contributor_name?: string | null;
  invited_by_email: string;
  invited_at?: string;
  revoked_at?: string | null;
  revoked_by_email?: string | null;
}

function supabaseRest(): { url: string; key: string } | null {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return { url, key };
}

async function sb(path: string, options: any = {}) {
  const cfg = supabaseRest();
  if (!cfg) return null;
  return fetch(`${cfg.url}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: cfg.key,
      Authorization: `Bearer ${cfg.key}`,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
}

/** Every contributor row for a deal, revoked ones included, newest first. */
export async function listContributorRows(dealId: string): Promise<ContributorRow[]> {
  try {
    const resp = await sb(
      `${CONTRIBUTORS_TABLE}?deal_id=eq.${encodeURIComponent(dealId)}&order=invited_at.desc`
    );
    if (!resp || !resp.ok) return [];
    return await resp.json();
  } catch (e) {
    console.error('listContributorRows failed for deal', dealId, e);
    return [];
  }
}

/**
 * The outcome of a write, with enough detail to tell the customer something
 * useful. Vercel runtime logs do not come back for this project, so
 * console.error goes nowhere — anything we want to be able to diagnose has to
 * travel back in the response.
 */
export interface WriteResult {
  ok: boolean;
  /** 'duplicate' when the row is already there; otherwise a short code. */
  code?: string;
}

/** Postgres/PostgREST codes worth telling apart. */
function codeFromSupabase(status: number, body: string): string {
  const b = (body || '').toLowerCase();
  if (status === 409 || b.includes('duplicate key') || b.includes('23505')) return 'duplicate';
  if (b.includes('pgrst205') || b.includes('schema cache')) return 'table-missing';
  if (b.includes('permission denied') || status === 401 || status === 403) return 'permission';
  return 'db-' + status;
}

export async function addContributorRow(row: ContributorRow): Promise<WriteResult> {
  try {
    const resp = await sb(CONTRIBUTORS_TABLE, {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        deal_id: row.deal_id,
        contributor_email: row.contributor_email.toLowerCase(),
        contributor_name: row.contributor_name || null,
        invited_by_email: row.invited_by_email.toLowerCase()
      })
    });

    if (!resp) return { ok: false, code: 'not-configured' };
    if (resp.ok) return { ok: true };

    const body = await resp.text();
    const code = codeFromSupabase(resp.status, body);
    console.error('addContributorRow failed', resp.status, code, body.slice(0, 300));
    return { ok: false, code };
  } catch (e) {
    console.error('addContributorRow threw', e);
    return { ok: false, code: 'unreachable' };
  }
}

export async function revokeContributorRow(
  dealId: string, contributorEmail: string, revokedBy: string
): Promise<boolean> {
  // Revoking is forgiving: a PATCH that matches nothing still reports ok, and
  // the caller has already checked the person currently has access.
  try {
    const resp = await sb(
      `${CONTRIBUTORS_TABLE}?deal_id=eq.${encodeURIComponent(dealId)}` +
      `&contributor_email=eq.${encodeURIComponent(contributorEmail.toLowerCase())}` +
      `&revoked_at=is.null`,
      {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          revoked_at: new Date().toISOString(),
          revoked_by_email: revokedBy.toLowerCase()
        })
      }
    );
    return !!resp && resp.ok;
  } catch (e) {
    console.error('revokeContributorRow failed', e);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Putting it together
// ---------------------------------------------------------------------------

export type DealRole = 'admin' | 'contributor' | null;

export interface DealContact {
  contactId: string;
  email: string;
  yearbookTitle: string;
  firstName: string;
  lastName: string;
}

/** Every contact attached to a deal, with the fields access decisions need. */
export async function dealContacts(dealId: string, token: string): Promise<DealContact[]> {
  const out: DealContact[] = [];
  try {
    if (!/^\d+$/.test(String(dealId))) return out;

    const assocResp = await hs(`/crm/v3/objects/deals/${dealId}/associations/contacts`, token);
    if (!assocResp.ok) return out;
    const refs = (await assocResp.json()).results || [];

    for (const ref of refs) {
      const contactId = ref.toObjectId || ref.id;
      if (!contactId) continue;

      const cResp = await hs(
        `/crm/v3/objects/contacts/${contactId}?properties=email,yearbook_title,firstname,lastname`,
        token
      );
      if (!cResp.ok) continue;

      const p = (await cResp.json()).properties || {};
      const email = String(p.email || '').trim().toLowerCase();
      if (!email) continue;

      out.push({
        contactId: String(contactId),
        email,
        yearbookTitle: String(p.yearbook_title || ''),
        firstName: String(p.firstname || ''),
        lastName: String(p.lastname || '')
      });
    }
  } catch (e) {
    console.error('dealContacts failed for deal', dealId, e);
  }
  return out;
}

/**
 * How this caller reaches this deal: as the Admin, as an invited contributor,
 * or not at all.
 *
 * This does NOT ask whether the school is still a customer — `dealAccessBlocked`
 * answers that, and callers check both. Keeping them apart means a route can
 * log which of the two refused, while still showing the customer one message.
 *
 * Pass `contacts` when you already have them, to save the HubSpot round trips.
 */
export async function dealRole(
  email: string, dealId: string, token: string, contacts?: DealContact[]
): Promise<DealRole> {
  const who = String(email || '').trim().toLowerCase();
  if (!who) return null;

  const list = contacts || await dealContacts(dealId, token);
  const tagsByEmail = new Map(list.map(c => [c.email, c.yearbookTitle]));

  // Nothing is fetched for an Admin beyond the contacts we already have, so
  // the ordinary case costs no Supabase round trip.
  if (isAdmin(tagsByEmail.get(who))) return 'admin';

  return resolveDealRole(who, tagsByEmail, await listContributorRows(dealId));
}

/**
 * The decision itself, with nothing to fetch — every rule about who gets in
 * lives here, so it can be tested without HubSpot or Supabase.
 *
 * `tagsByEmail` is the Yearbook Title of every contact on the deal, keyed by
 * lower-case email. `rows` is every contributor record for that deal.
 */
export function resolveDealRole(
  email: string,
  tagsByEmail: Map<string, string | undefined>,
  rows: ContributorRow[]
): DealRole {
  const who = String(email || '').trim().toLowerCase();
  if (!who) return null;

  // The contracted adviser.
  if (isAdmin(tagsByEmail.get(who))) return 'admin';

  // Otherwise: were they invited, and is that invitation still live?
  const active = (rows || []).find(r =>
    String(r.contributor_email || '').trim().toLowerCase() === who && !r.revoked_at
  );
  if (!active) return null;

  // The cascade. The inviting Admin having lost their Admin tag — they left the
  // school, or it moved to somebody else — ends this contributor's access too,
  // even where another Admin is still on the deal. Being locked out is how a
  // principal finds out their adviser has gone.
  const invitedBy = String(active.invited_by_email || '').trim().toLowerCase();
  if (!isAdmin(tagsByEmail.get(invitedBy))) return null;

  return 'contributor';
}

/** Shorthand for the common question: may this caller see this deal at all? */
export async function canSeeDeal(
  email: string, dealId: string, token: string, contacts?: DealContact[]
): Promise<boolean> {
  return (await dealRole(email, dealId, token, contacts)) !== null;
}
