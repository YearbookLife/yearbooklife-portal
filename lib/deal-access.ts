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
 * Every Lost-type stage across the deal pipelines, taken from HubSpot on
 * 2026-12-22. These are the stages carrying a 0% win probability.
 *
 * Adding a new Lost stage in HubSpot does NOT add it here. Until it is added,
 * a deal in that stage is still closed off by the Portal Activated check, so
 * nothing is wide open in the meantime — but add the id here when a pipeline
 * gains a stage, so the cutoff goes back to being automatic.
 */
export const LOST_STAGE_IDS: string[] = [
  '1398240922',  // Primary Lead Pipeline (Instaquote) -> Closed Lost
  '22481318',    // Traditional PL Pipeline -> Closed Lost (Restored)
  '25203342',    // Traditional PL Pipeline -> Unqualified (Restored)
  '31415977',    // Print Order (Renewal) -> Lost Renewal - Price
  '46447132',    // Print Order (Renewal) -> Lost Renewal - Quality
  '46463004',    // Print Order (Renewal) -> Lost Renewal - Shipping Delays
  '46447134',    // Print Order (Renewal) -> Lost Renewal - Software
  '46447135',    // Print Order (Renewal) -> Lost Renewal - Other
  '157344077',   // Print Order (Renewal) -> Lost / Cancel ACTIVE Customer
  '46459176',    // Print Order (Renewal) -> Lost-Long Term
  '44074363',    // Band Book Lead -> Closed Lost
  '45448775',    // Military Book Lead -> Closed Lost
  '48122475',    // Media Guide Lead -> Closed Lost
  '48119575',    // Dance/Cheer Lead -> Closed Lost
  '48130884',    // Church Directory Lead -> Closed Lost
  '80746886',    // Doggy Day Care Lead -> Closed lost
  '31898752',    // FC Yearbook Pipeline -> Closed lost
  '1475052341'   // Pixel Yearbooks -> Closed Lost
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
