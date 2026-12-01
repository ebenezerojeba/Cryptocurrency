-- Health of each background job, shown to administrators. No customer data.
CREATE TABLE worker_jobs (
  name text PRIMARY KEY,
  last_started_at timestamptz,
  last_ok_at timestamptz,
  last_error text,
  failures int NOT NULL DEFAULT 0 -- consecutive
);
GRANT SELECT, INSERT, UPDATE ON worker_jobs TO cp_worker;
GRANT SELECT ON worker_jobs TO cp_admin;
