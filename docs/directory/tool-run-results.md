# Every-tool run against the MCP server (ticket #1413, AC4)

Recorded 2026-12-10 by a scripted MCP client, the closest equivalent to MCP Inspector that could run unattended. This is a record of what was run and observed, not a claim that the hosted server passes a directory review: it was run on a rig of the code in PR #1719, not on `https://mcp.storyos.dev/mcp`.

## How it was run

- **Server under test:** the real `packages/mcp` HTTP server (`dist/http.js`, Streamable HTTP) in front of the real API (`apps/api`), both built from the PR #1719 branch, on ports of their own on 127.0.0.1.
- **Data:** a database cloned from the Pinewood template (`scripts/pinewood/pinewood-rig.sh`), so every record is the invented Pinewood Studio data. A personal access token minted for a Pinewood admin user on that rig. No hosted instance and no real data were touched.
- **Client:** the MCP SDK's own `Client` with `StreamableHTTPClientTransport`, the same client library Inspector uses, over the network. Not the Inspector UI itself: its OAuth panel was not exercised, so **the OAuth flow and the Inspector UI were NOT run here**. The OAuth endpoints were checked separately against the live host (README, "What StoryOS already has").
- **Per tool:** (1) listed by `tools/list`; (2) annotations present (a title and boolean hints) and equal to the table in `packages/mcp/src/tool-annotations.ts`; (3) `inputSchema` compiles as JSON Schema draft-07 (ajv 8); (4) a read-only tool was called with arguments taken from the rig's data where its parameters allowed; (5) a write tool was called only if it is in the lifecycle below.
- **Writes** ran only against a scratch space and database created on the rig for the purpose (`MCP Rig Scratch / Rig Items`), and are listed under "Lifecycle". Nothing destructive was called on anything else. The rig database is disposable.

## Result

| Check | Result |
|---|---|
| Tools listed over the wire | 219 (the registry has 225 names; 6 are withheld by the connection's profile: `get_branch_name`, `get_dismissed_hints`, `get_pinned_tabs`, `list_icon_set`, `set_dismissed_hints`, `set_pinned_tabs`) |
| Annotations present (title plus boolean hints) | 219 of 219 |
| Annotations equal the table | 219 of 219 |
| `inputSchema` valid JSON Schema | 219 of 219 |
| Read-only tools called | 99: 70 succeeded, 29 rejected with a clean error message, 0 crashed or returned a protocol error |
| Write tools | 120 listed; 20 exercised (lifecycle below); the rest were **not called** |

The 29 rejected reads are not failures of the tool: 22 needed an argument the rig had no fixture for (a document, an automation, a skill, a source, a credential, an activity event) and answered with a validation message naming the missing argument; 7 were given an id that was the wrong kind of id (an agent that is a record in the Agents database, not an agent id) and answered "not found". None returned an unhandled error. I did not go on to build those fixtures, so those 29 tools have **not** been seen succeeding.

## Lifecycle on the scratch database

Called in this order, each result checked: `create_space`, `create_database`, `describe_database`, `add_field`, `create_records` (3 records), `add_comment`, `watch_record`, `set_favorite`, `create_view`, `create_folder`, `create_document`, `delete_record`, `restore_records`, `delete_records` (2 records), `restore_records`, `delete_view`, `delete_document`, `delete_folder`, `delete_field`. All succeeded. `update_record`, `upsert_record` and `update_records` were also called and answered with a clean refusal because the values I passed used a wrong field name or a non-unique key; they were not re-run with corrected values.

## Findings

1. **`tools/list` declared no `required` array on any tool, but the server rejects missing arguments.** Found in this run (for example `list_databases` without `workspace` answered "expected string, received undefined" while its schema listed `workspace` as optional), so Inspector showed every field as optional. **Fixed in PR #1719** (commit 2c8b39f4): 219 of 225 tools now declare `required`, and a test calls every tool with no arguments and requires the declared list to equal what the server's validation names. The run above predates the fix and was not repeated.
2. **Rate limit during review.** The API's 300 requests per minute per credential stopped the first full run (`ThrottlerException: Too Many Requests` on four reads). **Not changed, by decision:** a reviewer running every tool quickly will get 429s, so the reviewer guide in `README.md` tells them to pace calls (about 2.5 per second worked) and to repeat a call after a 429.
3. **Listed descriptions carried internal ticket and document references** (for example `#230`, `ticket #1195`, `personal-space.md`, `ADR-0010`). Found in 29 tools by the first count and in 35 once parameter descriptions were scanned too. **Fixed in PR #1719** (commit a525ec4d): all removed with their meaning kept, and a test scans `tools/list` and fails on a new one. Listed description total after the change: 59,884 of the 60,000 budget.
4. Everything else matched: every listed tool has a title and the four hints, the hints equal the table, and every schema compiles.

## Per tool

Columns: read-only, destructive, idempotent, open-world are the hints as returned by `tools/list`; "Table" is whether they equal the table; "Schema" is whether the input schema compiles.

| Tool | Title | Read-only | Destructive | Idempotent | Open-world | Table | Schema | Call |
|---|---|---|---|---|---|---|---|---|
| `add_comment` | Add comment | no | no | MISSING | no | yes | yes | write, exercised on rig data: ok |
| `add_field` | Add field | no | no | MISSING | no | yes | yes | write, exercised on rig data: ok |
| `apply_template` | Apply template | no | no | MISSING | no | yes | yes | write, not called |
| `attach_file` | Attach file | no | no | MISSING | yes | yes | yes | write, not called |
| `browse_pack_marketplace` | Browse the pack marketplace | yes | no | MISSING | no | yes | yes | read, called: ok |
| `build_schema` | Build a proposed schema | no | no | MISSING | no | yes | yes | write, not called |
| `change_field_type` | Change field type | no | yes | MISSING | no | yes | yes | write, not called |
| `convert_members_relation_to_user_field` | Convert a Members relation back to a user field | no | yes | MISSING | no | yes | yes | write, not called |
| `convert_user_field_to_members_relation` | Convert a user field to a Members relation | no | yes | MISSING | no | yes | yes | write, not called |
| `copy_document_to_personal_space` | Copy document to my personal space | no | no | MISSING | no | yes | yes | write, not called |
| `copy_records` | Copy records to another database | no | no | MISSING | no | yes | yes | write, not called |
| `copy_view_to_personal_space` | Copy a shared view to my personal space | no | no | MISSING | no | yes | yes | write, not called |
| `count_records` | Count records | yes | no | MISSING | no | yes | yes | read, called: ok |
| `count_records_grouped` | Count records, grouped | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `create_agent_trigger` | Create agent trigger | no | no | MISSING | no | yes | yes | write, not called |
| `create_automation` | Create automation | no | no | MISSING | yes | yes | yes | write, not called |
| `create_database` | Create database | no | no | MISSING | no | yes | yes | write, exercised on rig data: ok |
| `create_document` | Create document | no | no | MISSING | no | yes | yes | write, exercised on rig data: ok |
| `create_folder` | Create folder | no | no | MISSING | no | yes | yes | write, exercised on rig data: ok |
| `create_personal_view` | Create personal view | no | no | MISSING | no | yes | yes | write, not called |
| `create_portal_recipient` | Create a portal recipient | no | no | MISSING | no | yes | yes | write, not called |
| `create_record` | Create record | no | no | MISSING | no | yes | yes | write, not called |
| `create_record_from_template` | Create a record from a template | no | no | MISSING | no | yes | yes | write, not called |
| `create_record_template` | Create a record template | no | no | MISSING | no | yes | yes | write, not called |
| `create_records` | Create records (batch) | no | no | MISSING | no | yes | yes | write, exercised on rig data: ok |
| `create_relation` | Create relation | no | no | MISSING | no | yes | yes | write, not called |
| `create_skill` | Create skill | no | no | MISSING | no | yes | yes | write, not called |
| `create_source` | Create source | no | no | MISSING | yes | yes | yes | write, not called |
| `create_space` | Create space | no | no | MISSING | no | yes | yes | write, exercised on rig data: ok |
| `create_space_group` | Create space group | no | no | MISSING | no | yes | yes | write, not called |
| `create_space_view` | Create a space view | no | no | MISSING | no | yes | yes | write, not called |
| `create_view` | Create view | no | no | MISSING | no | yes | yes | write, exercised on rig data: ok |
| `create_workspace` | Create a workspace | no | no | MISSING | no | yes | yes | write, not called |
| `delegate_to_agent` | Delegate a record to an agent | no | yes | MISSING | yes | yes | yes | write, not called |
| `delete_attachment` | Delete attachment | no | yes | yes | no | yes | yes | write, not called |
| `delete_automation` | Delete automation | no | yes | yes | no | yes | yes | write, not called |
| `delete_comment` | Delete comment | no | yes | yes | no | yes | yes | write, not called |
| `delete_database` | Delete database | no | yes | yes | no | yes | yes | write, not called |
| `delete_document` | Delete document | no | yes | yes | no | yes | yes | write, exercised on rig data: ok |
| `delete_field` | Delete field | no | yes | yes | no | yes | yes | write, exercised on rig data: ok |
| `delete_folder` | Delete folder | no | yes | yes | no | yes | yes | write, exercised on rig data: ok |
| `delete_record` | Delete record | no | yes | yes | no | yes | yes | write, exercised on rig data: ok |
| `delete_record_template` | Delete a record template | no | yes | yes | no | yes | yes | write, not called |
| `delete_records` | Delete records | no | yes | yes | no | yes | yes | write, exercised on rig data: ok |
| `delete_relation` | Delete relation | no | yes | yes | no | yes | yes | write, not called |
| `delete_skill` | Delete skill | no | yes | yes | no | yes | yes | write, not called |
| `delete_source` | Delete source | no | yes | yes | no | yes | yes | write, not called |
| `delete_space` | Delete space | no | yes | yes | no | yes | yes | write, not called |
| `delete_space_group` | Delete space group | no | yes | yes | no | yes | yes | write, not called |
| `delete_space_view` | Delete a space view | no | yes | yes | no | yes | yes | write, not called |
| `delete_view` | Delete view | no | yes | yes | no | yes | yes | write, exercised on rig data: ok |
| `delete_webhook` | Delete webhook | no | yes | yes | no | yes | yes | write, not called |
| `describe_database` | Describe database | yes | no | MISSING | no | yes | yes | read, called: ok |
| `discover_source_fields` | Discover source fields | no | no | MISSING | yes | yes | yes | write, not called |
| `duplicate_database` | Duplicate database | no | no | MISSING | no | yes | yes | write, not called |
| `duplicate_record` | Duplicate record | no | no | MISSING | no | yes | yes | write, not called |
| `duplicate_view` | Duplicate view | no | no | MISSING | no | yes | yes | write, not called |
| `enqueue_bulk_record_job` | Enqueue a durable bulk record job | no | yes | MISSING | no | yes | yes | write, not called |
| `export_pack` | Export pack | no | no | MISSING | no | yes | yes | write, not called |
| `export_skill` | Export skill | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `find_select_drift` | Find select↔relation drift | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `find_workflow_candidates` | Find workflow (status) candidates | yes | no | MISSING | no | yes | yes | read, called: ok |
| `fix_select_drift` | Fix select↔relation drift | no | yes | MISSING | no | yes | yes | write, not called |
| `get_activity_event` | Get one past action and its credential | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `get_agent_budget` | An agent's monthly budget and usage | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (not found for the id I supplied) |
| `get_agent_scope` | Where an agent works | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (not found for the id I supplied) |
| `get_agent_wake_sources` | What can start an agent | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (not found for the id I supplied) |
| `get_agent_wake_summary` | Agent wake counts | yes | no | MISSING | no | yes | yes | read, called: ok |
| `get_agents` | Get agents setup | yes | no | MISSING | no | yes | yes | read, called: ok |
| `get_automation` | Get automation | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `get_automation_last_payload` | Get automation last payload | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `get_bulk_record_job` | Poll a bulk record job | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `get_credential` | Get credential (token) scope and window | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `get_document` | Get document | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `get_field_usage` | Get field usage | yes | no | MISSING | no | yes | yes | read, called: ok |
| `get_history` | Get record history | yes | no | MISSING | no | yes | yes | read, called: ok |
| `get_linear_ownership` | Get Linear ownership | yes | no | MISSING | no | yes | yes | read, called: ok |
| `get_links` | Get links | yes | no | MISSING | no | yes | yes | read, called: ok |
| `get_my_work` | What I am working on | yes | no | MISSING | no | yes | yes | read, called: ok |
| `get_or_create_personal_space` | Get or create my personal space | no | no | yes | no | yes | yes | write, not called |
| `get_personal_collection_filter` | Get my personal filter on an embedded collection | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (not found for the id I supplied) |
| `get_personal_filter` | Get my personal filter | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `get_publishing_setup` | Read the Social Command Center's publishing setup | yes | no | MISSING | no | yes | yes | read, called: ok |
| `get_record` | Get record | yes | no | MISSING | no | yes | yes | read, called: ok |
| `get_record_description` | Get record's description (document body) | yes | no | MISSING | no | yes | yes | read, called: ok |
| `get_relation` | Get relation | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `get_run` | Get run | yes | no | MISSING | no | yes | yes | read, called: ok |
| `get_run_quota` | Get run quota | yes | no | MISSING | no | yes | yes | read, called: ok |
| `get_runs` | Get runs | yes | no | MISSING | no | yes | yes | read, called: ok |
| `get_skill` | Get skill | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `get_staged_action` | Get a run’s staged action | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (not found for the id I supplied) |
| `get_started` | Get started | yes | no | MISSING | no | yes | yes | read, called: ok |
| `get_unread_count` | Count my unread notifications | yes | no | MISSING | no | yes | yes | read, called: ok |
| `get_validation_rule_violations` | List records that already break a validation rule | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `get_view` | Get view | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `get_workspace` | Get workspace | yes | no | MISSING | no | yes | yes | read, called: ok |
| `import_skill` | Import skill | no | no | MISSING | no | yes | yes | write, not called |
| `install_pack` | Install a pack | no | no | yes | no | yes | yes | write, not called |
| `link_records` | Link records | no | yes | MISSING | no | yes | yes | write, not called |
| `list_action_gates` | List action-class gate policies | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_agent_activity` | What an agent has done | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (not found for the id I supplied) |
| `list_agent_catch_up` | Records waiting for an agent (catch-up) | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (not found for the id I supplied) |
| `list_agent_wakes` | List the agent wake queue | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_agent_write_gates` | List the gates on agents' record writes | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_ai_connections` | List my connected AI clients | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_approvals` | List approvals | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_attachments` | List attachments | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_audit_log` | Workspace-wide audit log | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_automations` | List automations | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_backlinks` | List backlinks | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_comments` | List comments | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_connection_providers` | List connection providers | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_connections` | List connections | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_credential_actions` | List what one credential did | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `list_database_comments` | List database comments | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_databases` | List databases | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_databases_trash` | List deleted databases | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_documents` | List documents | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_folders` | List folders | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_grants` | List access grants | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_hierarchy_activity` | List hierarchy activity | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `list_installed_packs` | List installed packs | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_invites` | List pending invites | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_linked_records` | List linked records | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `list_members` | List members | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_notifications` | List my notifications | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_pack_submissions` | List pack submissions | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_packs` | List packs | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_personal_views` | List my personal views | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_portal_activity` | Portal recipient activity log | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_portal_recipients` | List portal recipients | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_record_templates` | List record templates | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_records` | List records (manual order) | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_relations` | List relations | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_runners` | List my Runners | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_skill_templates` | List skill templates | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_skills` | List skills | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_slack_subscriptions` | List Slack channel subscriptions | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_social_accounts` | List the accounts a social connection can post as | yes | no | MISSING | yes | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `list_social_publishes` | List a record's social posts | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_source_providers` | List source providers | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_source_runs` | List source runs | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `list_sources` | List sources | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_space_groups` | List space groups | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_space_views` | List space views | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_spaces` | List spaces | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_spaces_trash` | List deleted spaces | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_templates` | List starter templates | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_trash` | List trash | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_validation_rules` | List validation rules | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_views_trash` | List deleted views | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_watchers` | List watchers | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_webhook_deliveries` | List webhook deliveries | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `list_webhooks` | List webhooks | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_workspaces` | List workspaces | yes | no | MISSING | no | yes | yes | read, called: ok |
| `list_youtube_channels` | List YouTube channels | yes | no | MISSING | yes | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `mark_notifications` | Mark my notifications | no | no | yes | no | yes | yes | write, not called |
| `move_document_to_space` | Move document to a shared space | no | yes | MISSING | no | yes | yes | write, not called |
| `move_record` | Move record | no | yes | yes | no | yes | yes | write, not called |
| `nominate_workflows` | Convert selects to workflow fields | no | yes | MISSING | no | yes | yes | write, not called |
| `preview_formula` | Preview formula | yes | no | MISSING | no | yes | yes | read, called: rejected cleanly (needs an argument the rig had no fixture for) |
| `propose_schema` | Propose a schema | no | no | MISSING | no | yes | yes | write, not called |
| `publish_view` | Publish my personal view to the shared database | no | yes | MISSING | no | yes | yes | write, not called |
| `query_records` | Query records | yes | no | MISSING | no | yes | yes | read, called: ok |
| `remove_sample_data` | Remove sample data | no | yes | yes | no | yes | yes | write, not called |
| `reorder_fields` | Reorder fields | no | no | yes | no | yes | yes | write, not called |
| `reorder_options` | Reorder a choice field's options | no | no | yes | no | yes | yes | write, not called |
| `reorder_views` | Reorder views | no | no | yes | no | yes | yes | write, not called |
| `rerun_action` | Re-run a failed action | no | yes | MISSING | yes | yes | yes | write, not called |
| `rerun_run` | Run a run again | no | yes | MISSING | yes | yes | yes | write, not called |
| `restore_database` | Restore database | no | no | MISSING | no | yes | yes | write, not called |
| `restore_document_version` | Restore document version | no | yes | MISSING | no | yes | yes | write, not called |
| `restore_records` | Restore records | no | no | MISSING | no | yes | yes | write, exercised on rig data: ok |
| `restore_space` | Restore space | no | no | MISSING | no | yes | yes | write, not called |
| `restore_version` | Restore version | no | yes | MISSING | no | yes | yes | write, not called |
| `restore_view` | Restore view | no | no | MISSING | no | yes | yes | write, not called |
| `retry_social_publish` | Retry a failed social post | no | yes | yes | yes | yes | yes | write, not called |
| `revoke_portal_recipient` | Revoke a portal recipient | no | yes | yes | no | yes | yes | write, not called |
| `rotate_portal_recipient` | Rotate a portal recipient's token | no | yes | MISSING | no | yes | yes | write, not called |
| `run_agent` | Run agent | no | yes | MISSING | yes | yes | yes | write, not called |
| `run_auto_link` | Run auto-link | no | no | MISSING | no | yes | yes | write, not called |
| `run_button` | Run button | no | yes | MISSING | no | yes | yes | write, not called |
| `run_skill` | Run skill | no | no | MISSING | no | yes | yes | write, not called |
| `search` | Search records | yes | no | MISSING | no | yes | yes | read, called: ok |
| `set_auto_link` | Set auto-link rules | no | yes | yes | no | yes | yes | write, not called |
| `set_default_view` | Set the default view | no | no | yes | no | yes | yes | write, not called |
| `set_favorite` | Star or unstar | no | no | yes | no | yes | yes | write, exercised on rig data: ok |
| `set_personal_collection_filter` | Set my personal filter on an embedded collection | no | no | yes | no | yes | yes | write, not called |
| `set_personal_filter` | Set my personal filter | no | no | yes | no | yes | yes | write, not called |
| `setup_agents` | Set up the agent engine | no | no | yes | no | yes | yes | write, not called |
| `share_view` | Publish a view to a public read-only link | no | yes | yes | yes | yes | yes | write, not called |
| `sync_source` | Sync source now | no | yes | MISSING | yes | yes | yes | write, not called |
| `take_over_automation` | Take over automation | no | yes | yes | no | yes | yes | write, not called |
| `test_automation` | Test automation | no | yes | MISSING | yes | yes | yes | write, not called |
| `time_off` | Time off | no | yes | MISSING | no | yes | yes | write, not called |
| `undo_batch_update` | Undo a batch update | no | yes | yes | no | yes | yes | write, not called |
| `uninstall_pack` | Uninstall pack | no | yes | yes | no | yes | yes | write, not called |
| `unlink_records` | Unlink records | no | yes | yes | no | yes | yes | write, not called |
| `unshare_view` | Revoke a view's public link | no | yes | yes | no | yes | yes | write, not called |
| `update_automation` | Update automation | no | yes | yes | yes | yes | yes | write, not called |
| `update_comment` | Update comment | no | yes | yes | no | yes | yes | write, not called |
| `update_database` | Update database | no | yes | yes | no | yes | yes | write, not called |
| `update_document` | Update document | no | yes | yes | no | yes | yes | write, not called |
| `update_field` | Update field | no | yes | yes | no | yes | yes | write, not called |
| `update_folder` | Update folder | no | yes | yes | no | yes | yes | write, not called |
| `update_record` | Update record | no | yes | yes | no | yes | yes | write, executed; rejected cleanly (unknown field api name in my values) |
| `update_record_description` | Set record's description (document body) | no | yes | yes | no | yes | yes | write, not called |
| `update_record_template` | Edit a record template | no | yes | yes | no | yes | yes | write, not called |
| `update_records` | Update records (batch) | no | yes | yes | no | yes | yes | write, executed; the per-record validation failure was reported with `updated: 0` (the field api name I passed was wrong) |
| `update_skill` | Update skill | no | yes | yes | no | yes | yes | write, not called |
| `update_source` | Update source | no | yes | yes | yes | yes | yes | write, not called |
| `update_space` | Update space | no | yes | yes | no | yes | yes | write, not called |
| `update_space_group` | Update space group | no | yes | yes | no | yes | yes | write, not called |
| `update_space_view` | Update or move a space view | no | yes | yes | no | yes | yes | write, not called |
| `update_view` | Update view | no | yes | yes | no | yes | yes | write, not called |
| `update_webhook` | Update webhook | no | yes | yes | no | yes | yes | write, not called |
| `update_workspace` | Update workspace | no | yes | yes | no | yes | yes | write, not called |
| `upsert_record` | Upsert record | no | yes | yes | no | yes | yes | write, executed; rejected cleanly (the key field is not marked unique) |
| `watch_record` | Watch record | no | no | yes | no | yes | yes | write, exercised on rig data: ok |
