/**
 * Who is still allowed to open a dashboard.
 *
 * Until this existed, nothing in the portal reacted to a school going Lost.
 * The deal picker (`find-my-deals`) hid deals whose Portal Activated flag was
 * not Yes, but the dashboard itself (`hubspot-deal`) only checked that the
 * caller's email was attached to the deal as an Admin. So a school that had
 * been marked Lost kept its dashboard, contract figures and all, for anyone
 * who had bookmarked the link or kept the original invite email.
 *
 * Two things now close a dashboard, and either one is enough:
 *
 *   1. The deal sits in one of the Lost stages below. This needs no workflow
 *      and no one to remember anything — the moment the stage changes in
 *      HubSpot, the next page load is refused.
 *   2. Portal Activated is not Yes. This is the manual switch, and it is what
 *      the "CANCEL - Active Customer" workflow should set, so Support can shut
 *      a dashboard without moving the deal.
 *
 * The check is per deal, deliberately. An admin who looks after several
 * schools keeps the dashboards for the schools that are still customers, and a
 * renewal marked Lost does not disturb the season still in progress on its own
 * deal.
 */

/**
 * The stage that ends dashboard access.
 *
 * HubSpot has 18 Lost-type stages across the pipelines, and this list was all
 * 18 to begin with. That was wrong. Checked against live data on 2026-12-22,
 * 26 deals sat in a Lost stage with Portal Activated still Yes, and 21 of them
 * had submit dates in 2027 — schools still in production on this season's
 * book. 18 were in "Lost-Long Term", which records that a school will not
 * renew NEXT year, not that it has finished with us this year. Closing those
 * dashboards would have cut off schools mid-season.
 *
 * So only the stage that means the customer has actually cancelled is here.
 * It is the stage the "CANCEL - Active Customer" workflow is built around.
 *
 * Before adding a stage, check what is sitting in it. A stage name with
 * "Lost" in it does not necessarily mean the school has stopped making a book.
 */
export const LOST_STAGE_IDS: string[] = [
  '157344077'    // Print Order (Renewal) -> Lost / Cancel ACTIVE Customer
];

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
 * The properties a caller must fetch for `dealAccessBlocked` to judge a deal.
 * Append this to a HubSpot `?properties=` list so the check costs no extra
 * request.
 */
export const DEAL_ACCESS_PROPERTIES = 'dealstage,portal_activated';

/**
 * Why this deal's dashboard must be closed, or null when it may be served.
 *
 * The string is for logs and the nightly report only. Never send it to the
 * customer: both reasons return the same message, so the response cannot be
 * used to work out which deal ids exist or what stage a school is in.
 */
export function dealAccessBlocked(props: any): string | null {
  const p = props || {};
  if (isLostStage(p.dealstage)) return 'deal is in a Lost stage';
  if (!isActivatedPortal(p.portal_activated)) return 'Portal Activated is not Yes';
  return null;
}

/** The one message a blocked caller ever sees, whatever the reason. */
export const DEAL_ACCESS_DENIED_MESSAGE =
  'This dashboard is no longer available. Please contact us at 888-680-0143 if you think this is a mistake.';
