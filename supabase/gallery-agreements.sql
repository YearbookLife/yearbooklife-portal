-- =============================================================================
-- Art gallery acceptances
--
-- HOW TO RUN: Supabase -> your project -> SQL Editor -> New query -> paste this
-- whole file -> Run. Safe to run more than once.
--
-- Records that somebody at a school ticked the terms box before being shown the
-- artwork. It is a record, NOT a lock: nothing checks this table before serving
-- artwork, so anyone calling the gallery endpoints directly never touches it.
-- Do not treat a row here as proof the artwork was only reached after agreeing.
--
-- WHY THIS FILE EXISTS: the table was created by hand and never granted to the
-- service role, so every acceptance was refused by Postgres and thrown away —
-- found empty on 29 Dec 2026. api/gallery-accept.ts deliberately ignores write
-- failures so a designer is never shut out of the artwork by a database
-- problem, which is reasonable but meant this went unnoticed. The grants below
-- are the part that was missing.
--
-- Row Level Security is on with no policies, as with the other tables: the
-- public anon key handed to browsers cannot read or change any of it, and only
-- the server, with the service role key, can. Do not add policies and do not
-- switch RLS off.
-- =============================================================================

create table if not exists gallery_agreements (
  id          bigint generated always as identity primary key,
  accepted_at timestamptz not null default now(),

  -- Typed by the person accepting. Not verified — it is a name they gave us.
  first_name  text,
  last_name   text,

  -- school_name is read back from HubSpot off the deal where possible, rather
  -- than trusted from the browser. deal_id is null when the link carried no
  -- usable one.
  school_name text,
  deal_id     text,

  -- Rough provenance, for telling one acceptance from another.
  user_agent  text,
  ip_address  text
);

create index if not exists gallery_agreements_deal_idx
  on gallery_agreements (deal_id);

alter table gallery_agreements enable row level security;

-- Without these the writes are refused and silently dropped, which is exactly
-- what happened. Creating a table grants nothing by itself.
grant all on table gallery_agreements to service_role;
grant usage, select on all sequences in schema public to service_role;
