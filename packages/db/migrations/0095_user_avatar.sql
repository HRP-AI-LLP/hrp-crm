-- Profile photo: a file id pointing at the uploaded avatar image (null = show initials).
alter table users add column if not exists avatar_file_id uuid;
