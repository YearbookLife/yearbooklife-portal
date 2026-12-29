-- =============================================================================
-- Dashboard contributors: the table behind "Dashboard Access"
--
-- HOW TO RUN: Supabase -> your project -> SQL Editor -> New query -> paste this
-- whole file -> Run. Safe to run more than once.
--
-- A contributor is a Co-Admin or Principal whom the contracted Admin has
-- invited, from inside their dashboard, to see and work on their school's book.
-- Nobody becomes a contributor by carrying a tag in HubSpot; an Admin has to
-- invite them, and this table is the record of that.
--
-- It is also what makes the cascade work. Each row remembers WHO did the
-- inviting, so when that Admin loses their Admin tag on the deal — they have
-- left the school, or the tag has moved to someone else — everyone they invited
-- loses access at the same moment. That is deliberate: principals often do not
-- hear that their adviser has gone, and being locked out is how they find out.
--
-- Row Level Security is switched on with NO policies, exactly like the
-- PortraitPop tables and gallery_agreements. That means the public "anon" key
-- the dashboard hands to browsers cannot read or change any of this; only the
-- server, using the service role key, can. Do not add policies and do not
-- switch RLS off.
-- =============================================================================

create table if not exists dashboard_contributors (
  id                bigint generated always as identity primary key,

  -- The HubSpot deal (one school, one season).
  deal_id           text not null,

  -- Who was given access. Always stored lower-case; the portal lower-cases
  -- before writing and before looking up.
  contributor_email text not null,
  contributor_name  text,

  -- The Admin who invited them. The cascade reads this, so it is not optional.
  invited_by_email  text not null,
  invited_at        timestamptz not null default now(),

  -- Set when access is taken away. A revoked row is kept rather than deleted,
  -- so there is a history of who had access to a school and when.
  revoked_at        timestamptz,
  revoked_by_email  text
);

-- The common lookup: everyone on one deal.
create index if not exists dashboard_contributors_deal_idx
  on dashboard_contributors (deal_id);

-- Used when checking whether a signed-in person is a contributor anywhere.
create index if not exists dashboard_contributors_email_idx
  on dashboard_contributors (contributor_email);

-- One LIVE row per person per deal. Revoked rows are ignored, so somebody can
-- be removed and invited again later and both are kept in the history. This is
-- what stops a double click, or two Admins acting at once, creating two active
-- grants that then need revoking twice.
create unique index if not exists dashboard_contributors_one_active_idx
  on dashboard_contributors (deal_id, contributor_email)
  where revoked_at is null;

alter table dashboard_contributors enable row level security;

-- The portal talks to Supabase as the service role. Without these grants the
-- very first invite fails with "permission denied" and nothing is saved — which
-- is exactly what happened on 29 Dec 2026, because creating the table does not
-- grant anything by itself. The sequence grant is needed too: the id column
-- uses a hidden counter, and inserting a row has to be able to read it.
grant all on table dashboard_contributors to service_role;
grant usage, select on all sequences in schema public to service_role;
