-- 0112: extra columns for portal self-service TOTP (see 0111 for totp_secret / totp_enabled).
-- totp_secret holds the AES-encrypted secret (never plaintext). These add a replay guard and
-- one-time recovery codes so a client who loses their authenticator can still get in.
alter table portal_users add column if not exists totp_last_step bigint;
alter table portal_users add column if not exists totp_recovery_hashes text[] not null default '{}';
