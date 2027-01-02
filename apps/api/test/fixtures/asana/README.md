# Asana importer fixtures (ticket #1505)

There are **no fixture files here on purpose**. The fake Asana the tests talk to is generated in code (`apps/api/test/helpers/asana-fake.ts`),
so the pull request stays small and a recording can later be loaded over it.

## What these fixtures are, and what they are not

They are written **from Asana's published API documentation** (developers.asana.com), by hand. **They are not recordings.** No Asana token,
workspace or account was used, and nothing in the importer's tests proves that the live Asana answers with these shapes. The ticket's
acceptance line "tested against a real sample workspace, not only fixtures" is therefore **not met** by this change. The recorder that
closes that gap is ticket #1557; this README is its input.

The fake does honour three things the documentation states, so the importer cannot lean on them silently: `opt_fields` (a field that was not
asked for is **absent** from the answer), offset paging (`limit` at most 100, `next_page.offset`, null on the last page), and `Retry-After`
seconds on a 429. It also makes an attachment's `download_url` stop working a few requests after it was issued (a stand-in for "about two
minutes").

## What the importer reads (the recorder's allowlist)

Base `https://app.asana.com/api/1.0`, `GET` only, `Authorization: Bearer <personal access token>`. Every list is asked with `limit=100`
(`offset` from the previous answer's `next_page.offset`). These are the **only** calls and fields:

| Endpoint | `opt_fields` the importer asks for |
|---|---|
| `/workspaces` | `name,is_organization` |
| `/organizations/{gid}/teams` | `name` |
| `/workspaces/{gid}/projects?archived=false` and `/teams/{gid}/projects?archived=false` | `name,team.gid,team.name` |
| `/projects/{gid}` | `name,notes,color,start_on,due_on,owner.name,owner.email,team.gid,team.name,workspace.gid,workspace.name` and `custom_field_settings.custom_field.{gid,name,resource_subtype,description,precision,format,currency_code,is_formula_field,id_prefix,enum_options.gid,enum_options.name,enum_options.enabled,enum_options.color}` |
| `/projects/{gid}/sections` | `name` |
| `/projects/{gid}/task_counts` | `num_tasks` |
| `/projects/{gid}/tasks` and `/tasks/{gid}/subtasks` | `name,notes,completed,completed_at,created_at,modified_at,due_on,start_on,num_subtasks,permalink_url,resource_subtype,parent.gid,assignee.name,assignee.email,tags.name,tags.color,dependencies.gid,memberships.project.gid,memberships.project.name,memberships.section.gid,memberships.section.name` and `custom_fields.{gid,name,resource_subtype,display_value,text_value,number_value,enum_value.name,multi_enum_values.name,date_value,people_value.name,people_value.email}` |
| `/tasks/{gid}/stories` | `type,resource_subtype,text,created_at,created_by.name,created_by.email` |
| `/attachments?parent={task gid}` | `name,resource_subtype,size,download_url` |

The exact strings are `TASK_OPT_FIELDS` and the two other constants at the top of `apps/api/src/asana-import/asana-client.ts`; the test
"asks Asana only for the fields the importer reads" fails if the importer asks for anything else.

The attachment file itself is fetched from the `download_url` Asana gave, **without any credential**, and only if the address is `https`, has
no user or password in it, and is on an Asana file host (`asana.com`, `asanausercontent.com`, or the object storage Asana serves files from).

## The answers most likely to differ from the documentation

Each of these is an assumption the importer makes that the documentation does not settle. Record these first.

1. **Custom field value keys for `multi_enum`, `date` and `people`.** The importer reads `multi_enum_values: [{name}]`, `date_value: {date}`
   (or `{date_time}`) and `people_value: [{name, email}]`. The documentation gives the shape of `enum_value`, `text_value` and `number_value`
   but not these three.
2. **`assignee.email`, `created_by.email`, `owner.email`, `people_value.email`.** Whether Asana returns an email depends on the token's
   scope and the domain's settings. When it is absent the person is listed in the report by name and never matched; nothing is guessed.
3. **Whether `num_tasks` from `/projects/{gid}/task_counts` counts subtasks.** The importer accepts either reading (it compares with the
   top-level tasks it read, and with that number plus the subtasks it wrote) and reports a number that fits neither.
4. **Whether `/projects/{gid}/tasks` returns a subtask that was put in a project itself.** The importer assumes it can (a task with `parent`
   set) and writes it only through its parent, once.
5. **The file host of `download_url`.** Asana does not document it. The allowlist is a guess; a recording will say which host(s) are used.
   Also whether `download_url` is absent (null) for non-Asana attachments, and whether `size` is present only for `resource_subtype: asana`.
6. **`memberships` on a subtask.** The importer uses a subtask's own memberships when it has any in a chosen project, otherwise its parent's
   projects.
7. **Which stories are comments.** The importer keeps stories whose `type` is `comment` or `resource_subtype` is `comment_added`, and
   skips the rest (assignments, due-date changes and other activity).
8. **The shape of a rejected offset.** The importer treats an HTTP 400 on a request that carries `offset` as "the page marker expired" and
   starts that project's tasks again from the top.
9. **The shape of the PAT.** Asana says it is opaque and must not be validated, so the importer does no token-shape check and the shared
   credential guard has no Asana value pattern (a bare token typed into an import option is refused as an unknown option, not as a token).
10. **The unlisted custom field `resource_subtype`s.** Any value other than `text`, `number`, `enum`, `multi_enum`, `date`, `people` or
    `reference` is dropped and named in the report; whether others exist is what a recording would show.

## Recording (not done here)

Do not write a recorder in this folder from this README alone; ticket #1557 owns it. When it exists it should read only the endpoints and
fields above, take the token from an environment variable only, scrub every name, email and file name, and drop its output where
`asana-fake.ts` can load it.
