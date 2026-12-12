-- 0002: THE TENANT REGISTRY (step 7). Which isolation tier each company is on,
-- and which business database its data lives in.
--
-- It sits here in D1, next to Better Auth's member table, so ONE query on every
-- request answers "is this user still a member, with which role, and where is
-- the company's data?" before any business database is opened.
--
-- A company with no row is on the shared tier (the default for every new
-- sign-up). `database` is a NAME from a fixed list in src/tenant.ts, never a
-- connection string: the Worker holds no connection strings.
create table "tenants" (
  "org_id" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null check ("tier" in ('shared', 'dedicated')),
  "database" text not null check ("database" in ('shared', 'enterprise')),
  "createdAt" date not null default (datetime('now')),
  -- A dedicated company must point at a dedicated database, and a shared one at the shared database.
  check (("tier" = 'shared') = ("database" = 'shared'))
);
