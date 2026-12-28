PRAGMA loop_data.journal_mode=WAL;
CREATE TABLE IF NOT EXISTS loop_data.loop_run (
    id TEXT PRIMARY KEY NOT NULL,
    request_id TEXT NOT NULL,
    case_id TEXT,
    finished_order INTEGER,
    snapshot_enc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS loop_data.by_request ON loop_run(request_id, case_id);
CREATE TABLE IF NOT EXISTS loop_data.loop_input (
    run_id TEXT PRIMARY KEY NOT NULL REFERENCES loop_run(id) ON DELETE CASCADE,
    variables_enc TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS loop_data.loop_result (
    run_id TEXT NOT NULL REFERENCES loop_run(id) ON DELETE CASCADE,
    iteration INTEGER NOT NULL,
    summary_enc TEXT NOT NULL,
    detail_enc TEXT NOT NULL,
    PRIMARY KEY(run_id, iteration)
) WITHOUT ROWID;

-- Only the task and a per-task digest of each key survive between scan pages.
CREATE TABLE IF NOT EXISTS loop_data.redis_delete_run (
    task_id TEXT PRIMARY KEY NOT NULL,
    expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS loop_data.redis_delete_seen (
    task_id TEXT NOT NULL REFERENCES redis_delete_run(task_id) ON DELETE CASCADE,
    key_hash TEXT NOT NULL,
    PRIMARY KEY(task_id, key_hash)
) WITHOUT ROWID;
