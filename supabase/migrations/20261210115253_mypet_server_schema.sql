create schema mypet;
revoke all on schema mypet from public, anon, authenticated, service_role;

-- A deployment role is activated separately with a secret database password.
create role mypet_app nologin;
grant usage on schema mypet to mypet_app;

create table mypet.pets (
  id text primary key,
  owner text not null,
  data jsonb not null,
  position bigint generated always as identity
);
create index pets_owner_position on mypet.pets (owner, position desc);

create table mypet.sessions (
  token text primary key,
  owner text not null,
  name text not null,
  expires bigint not null
);
create index sessions_expires on mypet.sessions (expires);

create table mypet.oauth (
  state text primary key,
  verifier text not null,
  expires bigint not null
);
create index oauth_expires on mypet.oauth (expires);

alter table mypet.pets enable row level security;
alter table mypet.sessions enable row level security;
alter table mypet.oauth enable row level security;

-- Browser authorization is performed by the application server, which scopes
-- every user-facing pet query to the owner in the verified session.
create policy server_pets on mypet.pets to mypet_app using (true) with check (true);
create policy server_sessions on mypet.sessions to mypet_app using (true) with check (true);
create policy server_oauth on mypet.oauth to mypet_app using (true) with check (true);

grant select, insert, update, delete on mypet.pets to mypet_app;
grant select, insert, delete on mypet.sessions, mypet.oauth to mypet_app;
