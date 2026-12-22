---
title: Teams
description: Share a space or database with a team instead of person by person. A team is a named group of people; it holds a level on the access ladder, and a person can be in several. Admins manage teams, per-person exceptions and the access matrix.
sidebar:
  order: 8
---

A **team** is a named group of people in one workspace, such as *Studio* or *Client services*. Instead of
adding twenty people to a restricted space one at a time, you share it with a team, and everyone in the
team gets that level. When someone joins or leaves the team, their access follows.

Teams use the same levels as everything else in [Access and roles](/concepts/access-and-roles/): **Can view**,
**Can comment**, **Can add**, **Can edit** and **Full**. There is no new kind of role. A team is one more place
a person's access can come from.

Only **admins** manage teams. Members and guests do not see the Teams and Access pages, and the API answers them
with 403. Admins always see everything, so they are not listed on the access screens.

## What a team gives

A person's access to a space or database is the **highest** of:

- what they have anyway: on anything that is **not restricted**, a member has **Full**;
- the level of **every team they are in**;
- a level given to them personally.

So a team can only *add* access. A member of *Studio* (Can edit on a space) who is also in *Client services* (Can
view on it) can edit it.

- **A restricted database is opened only by a share on that database.** Sharing its space with a team does not
  open it. The Share dialog shows these as **Databases follow the space unless you change one**, and a
  database set differently is tagged.
- **A person in no team** sees only what is not restricted, as before. A workspace with no teams behaves exactly
  as it did before teams existed.
- **A guest in a team** gets what the team is shared with, at that level.
- Read-only system databases stay capped at **Can comment**, whatever a team gives.

## Make and manage a team

**Settings → Teams** lists the teams, or says *No teams yet. Until you add one, everyone sees what they see
today.* Open a team to see **Members** and **What this team can open**.

- **Add people** puts members in the team. Each member row has a remove button. Press **Save** once: it sends
  only what you changed.
- **What this team can open** lists every space and its databases with the team's level. Pick a level on a row, or **No
  access** to take the share away; a database can follow its space (**Same as space**) or differ.

**New team** on the Teams list asks for a name and takes you to the new team's page to add people. **Rename** and
**Delete** are beside the team's name on its page. A name can't be blank, longer than 80 characters, or the same
as another team's (in any case).

**Delete** asks first and says what it will do: how many people lose the access the team gives them, and to how
many spaces and databases. They stay in the workspace, and their personal exceptions, roles and other teams
are not affected. It cannot be undone. A person removed from the workspace, or erased, leaves every team.

You can also create, rename and delete teams through the [API](/api/authentication/) or a connected AI
(`create_team`, `update_team`, `delete_team`).

![The Studio team page: three members with an Add people button, and What this team can open, listing each space and database with the team's level](/images/teams-team-page.png)

**Copy access from…** at the top of a team's page copies another team's levels, or a person's, onto this team.

## A new space goes to its creator's teams

When a **member who is in one or more teams** creates a space, the space starts **restricted**, shared with each of
the creator's teams at **Can edit**, and the creator keeps their own **Full** on it. Teams the creator is not in get
nothing until an admin shares wider (**Share with a team** in the space's Share dialog). The dialog says so:
*New spaces start with your team. Share wider to give other teams access.*

![The Share dialog for the Client work space: two teams with their levels, and below them two people with exceptions, one tagged Exception with No access](/images/teams-share-dialog.png)

A creator in **no team** gets an open space, as before. Spaces made by connections and mirrors, such as GitHub or
Linear, are open as before. **Members still have Full on every open space**, whatever the teams say.

## Per-person exceptions

Sometimes one person should have **more or less** than their team gives.

- **Raise**: give them a higher level personally. The highest level wins.
- **Lower**: set them to a lower level on purpose. This is an **exception**: it wins over every team's level
  for that person, even a more specific one, and it is tagged **Exception**. The lowest rung is Can view, so
  an exception never hides the space.
- **No access**: an exception that removes the space or database entirely for that person, even when a team
  gives it. It works only on a **restricted** space or database (on an open one every member has Full), and
  never on a team or a single record.

A plain personal level on a more specific place (a database in the space) raises the person again; a team never
does. Admins set exceptions on a person's page (below). Deleting an exception puts the person back on what
their teams give.

## The access matrix

**Settings → Access** is one grid of everyone's reach. Rows are spaces and their databases. Switch the columns
between **Teams** and **People** (the switch at the top right). Each cell is a level; change it and press **Save**, which sends
every change at once. A person with an exception is shown in an orange column. An **open** space reads **Full ·
Everyone** and cannot be edited here: to restrict it, use **Manage access** on the space.

![The access matrix: spaces and databases down the side, the Client services and Studio teams across, and two people with exceptions in orange columns](/images/teams-access-matrix.png)

## A person's access page

**Settings → Members**, then the person, shows **Spaces and databases** with their level on each and where it
comes from: a team (*via Studio*), **Everyone** (an open space), **Same as space**, or an **Exception**. Change
levels and press **Save**: one request, only what changed. **Copy access from…** copies another person's levels
(or a team's) onto this person, so people on the same deal can be set up in a click.

![Omar's access page: each space and database with his level and where it comes from, such as via Studio, Everyone, or an Exception with No access](/images/teams-person-access.png)

## Invites with teams

When you invite someone, you can pick their **teams** and, per space, an exception. The invite keeps them while
it is pending (**Edit invite** on its row in **Settings → Members**), including the role, and applies them the
moment the person accepts. A team deleted in between is skipped; accepting never fails because of it. Changing a
pending invite to an admin clears its teams and exceptions; guest to member takes a seat. See also
[Pending invitations](/concepts/access-and-roles/#pending-invitations).

## From the API and a connected AI

All of this is admin only, and the connection's token must be admin scope.

- **MCP**: `list_teams` (teams with their members, or one team with what it is shared with), `create_team`,
  `update_team` (rename, add and remove members), `delete_team` (needs `confirm: true`), `share_with_team`
  (a space or database at a level, or `remove`) and `get_effective_access` (one person's level on everything with
  its source, or the matrix). `list_grants` takes `include_teams`. Personal exceptions, including No access, are
  readable over MCP but not set there. Invites and personal grants stay human-only.
- **REST**: teams, team members and team shares are under `/api/v1/workspaces/{ws}/teams`; the matrix is
  `GET .../access/matrix` and a person's access `GET .../access/people/{user}`. `GET .../grants` returns person
  rows only unless you pass `team_id` or `include_teams=true`.
- Every team change and every exception is a line in the [audit log](/concepts/record-history/#workspace-wide-the-admin-audit-log):
  who changed it, for whom, and what moved.
- The workspace [export](/concepts/workspaces-spaces-databases/#taking-everything-out) carries the teams and their
  members next to the grants.
