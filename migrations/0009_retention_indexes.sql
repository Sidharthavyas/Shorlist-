-- Indexed lookups for the 72-hour retention prune. The Worker also creates
-- these at runtime (IF NOT EXISTS) before its first prune.
CREATE INDEX IF NOT EXISTS jobs_age ON jobs(posted_at,last_seen_at);
CREATE INDEX IF NOT EXISTS job_matches_job ON job_matches(job_id);
CREATE INDEX IF NOT EXISTS job_dispositions_job ON job_dispositions(job_id,status);
CREATE INDEX IF NOT EXISTS notifications_job ON notifications(job_id);
CREATE INDEX IF NOT EXISTS resumes_job ON resumes(job_id);
CREATE INDEX IF NOT EXISTS applications_job ON applications(job_id);
CREATE INDEX IF NOT EXISTS duplicate_candidates_candidate ON duplicate_candidates(candidate_job_id);
CREATE INDEX IF NOT EXISTS job_decisions_job ON job_decisions(job_id);
