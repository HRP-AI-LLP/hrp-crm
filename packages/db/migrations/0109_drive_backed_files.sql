-- Large files (call recordings, big client documents) live in the workspace's connected Google Drive,
-- not in R2. A file row may reference a Drive file instead of stored bytes: drive_file_id is set and
-- storage_key stays empty. The 25 MB hard cap is raised so the true size can be recorded; R2 uploads
-- stay limited in code (saveFile's maxBytes), this only lifts the ceiling for Drive-backed rows.
alter table files drop constraint if exists files_size_bytes_check;
alter table files add constraint files_size_bytes_check check (size_bytes > 0 and size_bytes <= 10737418240);
alter table files add column if not exists drive_file_id text;
alter table files add column if not exists drive_link text;
