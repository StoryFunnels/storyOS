/**
 * ticket #1413 - MCP tool annotations: the one table that says, for every tool, whether it only reads, whether it can delete or overwrite,
 * whether repeating it is harmless, and whether it can reach outside StoryOS.
 *
 * Why it exists: Claude's Connectors Directory and ChatGPT's app review require every tool to carry a human `title` plus `readOnlyHint` /
 * `destructiveHint`, and clients use the same hints to decide what to auto-approve. A tool that says `readOnlyHint: true` and writes is a
 * security defect, not a cosmetic one, so this file is checked against the handlers themselves in tool-annotations.test.ts (a read-only tool
 * may not issue POST/PUT/PATCH/DELETE; a tool that calls DELETE must be destructive; the table must name exactly the registered tools).
 *
 * How the hints are meant (MCP spec, 2025-06-18):
 *  - readOnlyHint   true = changes nothing in the workspace. A POST that only reads (a filter or aggregate body) counts; an endpoint that
 *                   "creates nothing" but is metered or reaches a provider (propose_schema, export_pack, discover_source_fields) stays
 *                   false, because being wrong in that direction costs a confirmation, and being wrong the other way skips one.
 *  - destructiveHint true = may delete or OVERWRITE existing content, access or credentials (an update that replaces a value is destructive:
 *                   on the Free plan there is no version history to undo it). false = it only adds, or only changes presentation
 *                   (field/view/option ORDER, a default view, the caller's own preferences, their notification inbox).
 *                   Always stated explicitly, because the spec's default for it is true.
 *  - idempotentHint true = calling again with the same arguments changes nothing more. Only stated where the handler/endpoint says so.
 *                   Left out (not "false") when unsure, and never stated on a read-only tool, where the spec defines it as meaningless.
 *  - openWorldHint  true = the call can reach outside this StoryOS workspace (an outbound email / HTTP request / social post / provider
 *                   read, a URL fetch, a public link). Always stated explicitly, because the spec's default for it is true.
 *
 * A tool NOT in this table is annotated as the worst case (not read-only, destructive, open world), so forgetting one costs a prompt and
 * never grants trust; the test fails on it as well.
 */

export interface ToolHints {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint?: boolean;
  openWorldHint: boolean;
}

export interface ToolAnnotations extends ToolHints {
  title: string;
}

interface Opts {
  /** Repeating the call with the same arguments changes nothing more. */
  same?: boolean;
  /** The call can reach outside StoryOS. */
  open?: boolean;
}

/** Only reads. */
const read = (o: Opts = {}): ToolHints => ({ readOnlyHint: true, destructiveHint: false, openWorldHint: o.open ?? false });
/** Writes, but only adds (or changes presentation / the caller's own preference): nothing existing is deleted or overwritten. */
const add = (o: Opts = {}): ToolHints => ({ readOnlyHint: false, destructiveHint: false, ...(o.same ? { idempotentHint: true } : {}), openWorldHint: o.open ?? false });
/** Overwrites existing content (update / replace / revert / move). */
const overwrite = (o: Opts = {}): ToolHints => ({ readOnlyHint: false, destructiveHint: true, ...(o.same ? { idempotentHint: true } : {}), openWorldHint: o.open ?? false });
/** Deletes, trashes, revokes, unpublishes. Repeating it removes nothing more. */
const remove = (o: Opts = {}): ToolHints => ({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: o.open ?? false });

export const ANNOTATIONS: Readonly<Record<string, ToolHints>> = {
  // --- orientation, workspaces, databases ---
  get_started: read(),
  list_workspaces: read(),
  create_workspace: add(),
  get_workspace: read(),
  update_workspace: overwrite({ same: true }),
  list_databases: read(),
  describe_database: read(),
  create_database: add(),
  update_database: overwrite({ same: true }),
  duplicate_database: add(),
  delete_database: remove(),
  list_databases_trash: read(),
  restore_database: add(),

  // --- finding and reading records ---
  search: read(),
  count_records: read(),
  count_records_grouped: read(),
  query_records: read(),
  get_record: read(),
  list_records: read(),
  list_trash: read(),
  get_links: read(),
  get_record_description: read(),
  list_attachments: read(),
  list_backlinks: read(),
  list_linked_records: read(),
  list_watchers: read(),
  get_branch_name: read(),
  get_history: read(),
  get_bulk_record_job: read(),

  // --- writing records ---
  create_record: add(),
  create_records: add(),
  upsert_record: overwrite({ same: true }), // merges into the match when there is one
  update_record: overwrite({ same: true }),
  update_records: overwrite({ same: true }),
  undo_batch_update: overwrite({ same: true }),
  update_record_description: overwrite({ same: true }),
  delete_record: remove(),
  delete_records: remove(),
  restore_records: add(), // from the trash
  restore_version: overwrite(), // replaces the current content with an older version
  restore_document_version: overwrite(),
  duplicate_record: add(),
  copy_records: add(),
  move_record: overwrite({ same: true }), // reposition, optionally patching values in the same step
  link_records: overwrite(), // `replace: true` rewrites the whole link set, so the tool as a whole may drop links
  unlink_records: remove(),
  enqueue_bulk_record_job: overwrite(), // op is update or delete
  attach_file: add({ open: true }), // can fetch a URL the caller names
  delete_attachment: remove(),
  watch_record: add({ same: true }), // the caller's own subscription only
  run_button: overwrite(), // sets values, comments, notifies, updates linked records
  time_off: overwrite(), // list | mark | change | remove the caller's own days
  time_off_requests: overwrite(), // list | approve | decline: a decision changes the request (a declined one leaves the calendar)
  list_sign_requests: read(),
  import_from_tool: add({ open: true }), // sources | list | preview | start | status | report: reads the other tool, and start ADDS records (a re-run updates by the source's own id, it never deletes)
  request_signature: overwrite({ open: true }), // create | send | remind EMAIL outside people; revoke kills every link for good

  // --- comments ---
  add_comment: add(),
  list_comments: read(),
  list_database_comments: read(),
  list_hierarchy_activity: read(),
  update_comment: overwrite({ same: true }),
  delete_comment: remove(),

  // --- schema: fields, relations, views ---
  add_field: add(),
  update_field: overwrite({ same: true }),
  delete_field: remove(),
  change_field_type: overwrite(),
  reorder_fields: add({ same: true }), // order only
  reorder_options: add({ same: true }),
  reorder_views: add({ same: true }),
  get_field_usage: read(),
  preview_formula: read(), // POST, but it evaluates a formula and writes nothing
  create_relation: add(),
  list_relations: read(),
  get_relation: read(),
  delete_relation: remove(),
  set_auto_link: overwrite({ same: true }),
  run_auto_link: add(),
  convert_user_field_to_members_relation: overwrite(),
  convert_members_relation_to_user_field: overwrite(),
  find_workflow_candidates: read(),
  nominate_workflows: overwrite(),
  find_select_drift: read(),
  fix_select_drift: overwrite(),
  create_view: add(),
  create_personal_view: add(),
  update_view: overwrite({ same: true }),
  delete_view: remove(),
  list_views_trash: read(),
  restore_view: add(),
  duplicate_view: add(),
  set_default_view: add({ same: true }), // moves a pointer; no view is changed
  publish_view: overwrite(), // a one-way move: a personal view becomes shared
  copy_view_to_personal_space: add(),
  share_view: overwrite({ same: true, open: true }), // a public, unauthenticated link; re-sharing keeps the link and replaces the allowlist
  unshare_view: remove(),
  get_view: read(),
  list_space_views: read(),
  list_personal_views: read(),
  create_space_view: add(),
  update_space_view: overwrite({ same: true }),
  delete_space_view: remove(),

  // --- the caller's own preferences (their own UI state, nothing a teammate sees) ---
  get_personal_filter: read(),
  set_personal_filter: add({ same: true }),
  get_pinned_tabs: read(),
  set_pinned_tabs: add({ same: true }),
  get_dismissed_hints: read(),
  set_dismissed_hints: add({ same: true }),
  get_personal_collection_filter: read(),
  set_personal_collection_filter: add({ same: true }),
  set_favorite: add({ same: true }),
  get_my_work: read(),

  // --- spaces, folders, documents ---
  list_spaces: read(),
  create_space: add(),
  get_or_create_personal_space: add({ same: true }),
  update_space: overwrite({ same: true }),
  delete_space: remove(),
  list_spaces_trash: read(),
  restore_space: add(),
  list_folders: read(),
  create_folder: add(),
  update_folder: overwrite({ same: true }),
  delete_folder: remove(),
  list_space_groups: read(),
  create_space_group: add(),
  update_space_group: overwrite({ same: true }),
  delete_space_group: remove(),
  list_documents: read(),
  get_document: read(),
  create_document: add(),
  update_document: overwrite({ same: true }),
  delete_document: remove(),
  move_document_to_space: overwrite(), // a one-way move out of Personal
  copy_document_to_personal_space: add(),

  // --- templates, packs, schema building ---
  list_templates: read(),
  apply_template: add(),
  remove_sample_data: remove(),
  list_record_templates: read(),
  create_record_template: add(),
  update_record_template: overwrite({ same: true }),
  delete_record_template: remove(),
  create_record_from_template: add(),
  propose_schema: add(), // POST that creates nothing; kept non-read-only because the storyos_ai mode is metered
  build_schema: add(),
  list_packs: read(),
  install_pack: add({ same: true }),
  list_installed_packs: read(),
  uninstall_pack: remove(),
  export_pack: add(), // POST that creates nothing, returns a manifest; kept non-read-only like propose_schema
  browse_pack_marketplace: read(),
  list_pack_submissions: read(),
  list_icon_set: read(),

  // --- skills ---
  list_skills: read(),
  get_skill: read(),
  list_skill_templates: read(),
  export_skill: read(),
  create_skill: add(),
  update_skill: overwrite({ same: true }),
  delete_skill: remove(),
  import_skill: add(), // creates nothing unless create: true
  run_skill: add(), // invokes no model; records the run

  // --- agents and runs ---
  get_agents: read(),
  get_agent_scope: read(),
  get_agent_wake_sources: read(),
  list_agent_activity: read(),
  list_agent_wakes: read(),
  get_run_steps: read(),
  get_agent_wake_summary: read(),
  list_agent_catch_up: read(),
  get_agent_budget: read(),
  get_agent_personality: read(),
  list_agent_candidates: read(),
  hire_agent: add(), // creates a NEW agent every call (it never overwrites one); without confirm it only reads
  get_agent_contract: read(),
  set_agent_personality: overwrite({ same: true }), // each part passed replaces that part whole; the same call twice changes nothing more
  coach_agent: overwrite(), // add saves another note each time it is called (not idempotent); delete removes one
  get_agent_usage: read(),
  list_agent_write_gates: read(),
  list_action_gates: read(),
  list_runners: read(),
  get_staged_action: read(),
  get_run: read(),
  get_runs: read(),
  get_run_quota: read(),
  setup_agents: add({ same: true }),
  create_agent_trigger: add(),
  run_agent: overwrite({ open: true }), // an agent works with its own tools and may act outward (outward steps are gated for a person)
  delegate_to_agent: overwrite({ open: true }),
  rerun_run: overwrite({ open: true }), // repeats comments, emails, HTTP calls
  stop_agent_run: overwrite({ same: true }), // cancels work under way; a second call changes nothing more (changed: false)
  rerun_action: overwrite({ open: true }),

  // --- automations ---
  list_automations: read(),
  get_automation: read(),
  get_automation_last_payload: read(),
  create_automation: add({ open: true }), // a rule can send email, call an HTTP API and post to Slack
  update_automation: overwrite({ same: true, open: true }),
  take_over_automation: overwrite({ same: true }),
  delete_automation: remove(),
  test_automation: overwrite({ open: true }), // with action_index it really sends that http_request

  // --- sources and publishing ---
  list_sources: read(),
  list_source_providers: read(),
  list_source_runs: read(),
  list_youtube_channels: read({ open: true }), // reads through to YouTube
  list_social_accounts: read({ open: true }), // reads through to the network
  list_social_publishes: read(),
  get_publishing_setup: read(),
  discover_source_fields: add({ open: true }), // POST that writes nothing but asks the provider; kept non-read-only
  create_source: add({ open: true }),
  update_source: overwrite({ same: true, open: true }),
  delete_source: remove(),
  sync_source: overwrite({ open: true }), // pulls from the provider and updates the mapped records
  retry_social_publish: overwrite({ same: true, open: true }), // sends the post publicly (a post already out is refused, so repeating is harmless)

  // --- people, access, notifications, audit ---
  list_members: read(),
  list_grants: read(),
  list_invites: read(),
  // ticket #1428 - teams. Every route is admin only; what removes or replaces access is destructive, what only adds is not.
  list_teams: read(),
  create_team: add(),
  update_team: overwrite(), // can remove people from a team, which removes what the team gave them
  delete_team: remove(), // deletes the team and every share it held
  share_with_team: overwrite({ same: true }), // replaces the earlier level; "remove" stops sharing
  get_effective_access: read(),
  list_audit_log: read(),
  list_notifications: read(),
  get_unread_count: read(),
  mark_notifications: add({ same: true }), // read / archive / unarchive the caller's own inbox
  list_approvals: read(),
  list_ai_connections: read(),
  get_credential: read(),
  list_credential_actions: read(),
  get_activity_event: read(),
  list_portal_recipients: read(),
  create_portal_recipient: add(),
  revoke_portal_recipient: remove(),
  rotate_portal_recipient: overwrite(), // the old token stops working
  list_portal_activity: read(),

  // --- connections, webhooks, validation ---
  list_connections: read(),
  list_connection_providers: read(),
  get_linear_ownership: read(),
  list_slack_subscriptions: read(),
  list_webhooks: read(),
  list_webhook_deliveries: read(),
  update_webhook: overwrite({ same: true }),
  delete_webhook: remove(),
  list_validation_rules: read(),
  get_validation_rule_violations: read(),
};

/**
 * Tools whose handler calls DELETE but which only remove the CALLER'S OWN preference row (their star, their subscription, their pinned tabs,
 * their personal filter, their dismissed hints), never workspace content. They are the only exception to "a tool that calls DELETE is
 * destructive"; the test fails if one stops calling DELETE, so the list cannot become a free pass.
 */
export const DELETE_NOT_DESTRUCTIVE: ReadonlySet<string> = new Set([
  'watch_record',
  'set_favorite',
  'set_personal_filter',
  'set_pinned_tabs',
  'set_dismissed_hints',
  'set_personal_collection_filter',
]);

/** The annotations a tool is registered with. A tool nobody classified gets the worst case, so an omission costs a prompt, never trust. */
export function annotationsFor(name: string, title: string): ToolAnnotations {
  const hints = ANNOTATIONS[name] ?? { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
  return { title, ...hints };
}
