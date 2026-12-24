-- A Jira issue id or Trello card id identifies a task within the project it was
-- imported into, not across the installation. No rows are changed: the wider
-- constraint already guarantees the narrower one, so these cannot fail on
-- existing data. The new indexes are created before the old ones go.
CREATE UNIQUE INDEX "tasks_project_id_trello_card_id_key" ON "tasks"("project_id", "trello_card_id");
CREATE UNIQUE INDEX "tasks_project_id_jira_issue_id_key" ON "tasks"("project_id", "jira_issue_id");

DROP INDEX "tasks_trello_card_id_key";
DROP INDEX "tasks_jira_issue_id_key";
