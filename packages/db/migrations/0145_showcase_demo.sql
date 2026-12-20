-- Demo login credentials for a showcase item: an admin-managed shared account the "Launch demo"
-- button uses, so anyone with showcase access can try the live product. The password is encrypted
-- at rest (AES-256-GCM via DATA_ENCRYPTION_KEY, tenant id as AAD) — only the username, a login URL
-- and a "has credentials" flag are ever returned in listings.
alter table showcase_items
  add column if not exists demo_username     text,
  add column if not exists demo_password_enc text,
  add column if not exists demo_login_url    text;
