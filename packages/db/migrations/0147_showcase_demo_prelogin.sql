-- Pre-authenticated demo link: when true, the demo_login_url signs the demo user in
-- directly (magic link / signed URL), so AI capture skips the sign-in form entirely.
alter table showcase_items add column if not exists demo_prelogin boolean not null default false;
