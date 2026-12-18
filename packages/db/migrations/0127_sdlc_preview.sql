-- A live preview target for an AI delivery run: the URL where the app being built is running
-- (a dev server or a deployed/preview environment) so it can be embedded and interacted with,
-- and its kind so the UI frames it as a desktop or mobile app.
alter table sdlc_runs
  add column preview_url  text,
  add column preview_kind text check (preview_kind is null or preview_kind in ('web', 'mobile', 'static'));
