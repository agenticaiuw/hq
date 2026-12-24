-- Allow tasks created directly from the All Leads page without requiring a synthetic teams row.
ALTER TABLE tasks ADD COLUMN all_leads INTEGER NOT NULL DEFAULT 0 CHECK (all_leads IN (0, 1));
CREATE INDEX IF NOT EXISTS idx_tasks_all_leads ON tasks(all_leads, status, due_date);
