-- 0105: finish SAML wiring. The sso_connections SAML columns already exist (0103); here we let the
-- per-attempt login state hold a SAML AuthnRequest id (for InResponseTo matching) and make the
-- OIDC-only columns nullable, since a SAML attempt has no nonce or PKCE verifier.
alter table sso_login_states add column if not exists request_id text;
alter table sso_login_states alter column nonce drop not null;
alter table sso_login_states alter column code_verifier drop not null;
