-- Composite and partial indexes for Hub hot paths (layout, inbox, meetings, tasks, KB, Discord, GitHub, files, outreach).

-- 1. Layout open-task badge + boardTasks (eliminates full scans of board_task_recipients view)
CREATE INDEX IF NOT EXISTS idx_board_task_people_member ON board_task_people(member_id, task_id);
CREATE INDEX IF NOT EXISTS idx_subteam_members_member ON subteam_members(member_id, subteam_id);
CREATE INDEX IF NOT EXISTS idx_subteam_members_team ON subteam_members(team_id, subteam_id, member_id);
CREATE INDEX IF NOT EXISTS idx_board_task_subteams_subteam ON board_task_subteams(subteam_id, task_id);
CREATE INDEX IF NOT EXISTS idx_board_tasks_status_due ON board_tasks(status, due_date, created_at);
CREATE INDEX IF NOT EXISTS idx_board_tasks_creator_status ON board_tasks(created_by, status, due_date);

-- 2. Meetings hot paths
CREATE INDEX IF NOT EXISTS idx_meetings_date_time ON meetings(date, time, id);
CREATE INDEX IF NOT EXISTS idx_meetings_all_leads_date ON meetings(all_leads, date, time) WHERE all_leads = 1;
CREATE INDEX IF NOT EXISTS idx_meetings_publish_website ON meetings(publish_website, date, time) WHERE publish_website = 1;
CREATE INDEX IF NOT EXISTS idx_meeting_updates_member ON meeting_updates(member_id, updated_at DESC);

-- 3. Tasks hot paths
CREATE INDEX IF NOT EXISTS idx_tasks_assignee_status_due ON tasks(assignee_id, status, due_date, id);
CREATE INDEX IF NOT EXISTS idx_tasks_assignee_done_at ON tasks(assignee_id, completed_at DESC) WHERE status = 'done';
CREATE INDEX IF NOT EXISTS idx_tasks_assigned_by_open ON tasks(assigned_by, due_date, id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS idx_tasks_team_status_due ON tasks(team_id, status, due_date);
CREATE INDEX IF NOT EXISTS idx_tasks_meeting_status ON tasks(meeting_id, status);

-- 4. Attendance covering indexes
CREATE INDEX IF NOT EXISTS idx_attendance_meeting_status ON attendance(meeting_id, status);
CREATE INDEX IF NOT EXISTS idx_attendance_member_status ON attendance(member_id, status, meeting_id);

-- 5. Inbox & Email (fixes sentList 150x full scan + layout unreadCount + threadList)
CREATE INDEX IF NOT EXISTS idx_inbox_threads_active ON inbox_threads(status, last_at DESC, id DESC) WHERE merged_into IS NULL;
CREATE INDEX IF NOT EXISTS idx_inbox_messages_thread_desc ON inbox_messages(thread_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_inbox_messages_out_subject ON inbox_messages(direction, subject, created_at DESC) WHERE direction = 'out';
CREATE INDEX IF NOT EXISTS idx_inbox_attachments_msg_inline ON inbox_attachments(message_id, inline);
CREATE INDEX IF NOT EXISTS idx_email_log_kind_id ON email_log(kind, id DESC);

-- 6. Knowledge Base & site_content_versions view
CREATE INDEX IF NOT EXISTS idx_kb_revisions_public_ver ON kb_revisions(public_key, public_version DESC) WHERE public_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_kb_revisions_page_notes ON kb_revisions(page_id, id DESC) WHERE public_key IS NULL AND social_post_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_kb_website_fields_page ON kb_website_fields(page_id, sort, section);
CREATE INDEX IF NOT EXISTS idx_kb_pages_active_sort ON kb_pages(removed_at, sort, title);

-- 7. Discord, GitHub, Files, Sessions, Outreach
CREATE INDEX IF NOT EXISTS idx_discord_messages_ch_live ON discord_messages(channel_id, created_at DESC, id DESC) WHERE deleted_at = '';
CREATE INDEX IF NOT EXISTS idx_github_items_repo_updated ON github_items(repo COLLATE NOCASE, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_github_items_author_lower ON github_items(lower(author_login), updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_github_commits_repo_nc ON github_commits(repo COLLATE NOCASE, committed_at DESC);
CREATE INDEX IF NOT EXISTS idx_github_files_repo_nc ON github_files(repo COLLATE NOCASE, path);
CREATE INDEX IF NOT EXISTS idx_club_files_website ON club_files(show_on_website, removed_at, media_type) WHERE removed_at = '' AND show_on_website = 1;
CREATE INDEX IF NOT EXISTS idx_sessions_member ON sessions(member_id);
CREATE INDEX IF NOT EXISTS idx_outreach_priority_org ON outreach(priority, organization COLLATE NOCASE, name COLLATE NOCASE);
