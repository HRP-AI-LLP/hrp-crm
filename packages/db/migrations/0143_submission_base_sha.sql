-- Record the base commit a submission was built against, so apply can detect base drift.
alter table code_submissions add column if not exists base_sha text;
