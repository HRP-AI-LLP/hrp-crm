-- Per-scanner webhook secret so SonarQube/Snyk/etc. can POST results to SanchalanOS.
alter table code_scanners add column if not exists webhook_secret text not null default encode(gen_random_bytes(16), 'hex');
