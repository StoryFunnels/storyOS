---
title: Sign requests
description: Ask someone outside the workspace to sign a record's terms with a link and a mailed code, and keep a sealed PDF with an audit trail.
sidebar:
  order: 19
---

A **sign request** asks one or more people, who need no account, to read the terms on a record and
sign them. It produces an **electronic signature with an audit trail**: who was asked, when they
opened the link, when the code was mailed and confirmed, what they typed or drew, and the exact text
they signed, all sealed into one PDF.

For the step-by-step walkthrough in the app, see [Ask someone to sign](/guides/sign-requests/). Sign requests are
on every plan.

This is a record-keeping tool. It is not a "qualified" signature scheme, and whether a signed copy
is enforceable depends on the document and on where you and the signer are. If a contract needs a
particular kind of signature in your jurisdiction, check with a lawyer before relying on this.

## How a request works

1. A member with edit access to a record starts a request. The **terms** are either the record's own
   description (the document on the record) or one PDF attachment on that record.
2. They name one to ten **signers** (name and email), choose whether the order matters, and may set a
   due date and a short message. Each signer can be asked for a signature, a date (filled in
   automatically or picked), an "I agree" tick and named text fields.
3. On **send**, StoryOS takes a snapshot of the terms and records its SHA-256 hash. Signers read that
   snapshot, never the live record. In an ordered request only the first signer is mailed; the next
   is mailed when the previous one has signed.
4. Each signer opens their link, asks for a **six-digit code** that is mailed to the same address,
   enters it, reads the terms and signs. A code lasts ten minutes and allows five tries. The fifth
   wrong one locks that link until the sender sends a reminder, which issues a new link.
5. When the last signer has signed, the request is **signed**. StoryOS builds the sealed PDF (the
   terms, the signatures and a certificate page with the hash and every signer's trail), attaches it
   to the record, and mails a copy to every signer and to the sender.

After everyone has signed, each signer's link becomes **download-only** for the sealed copy and
stops working **30 days after completion**. They can ask for a fresh code and download the PDF
until then. They cannot read the terms again, sign again or decline, and a link that has not been
sent yet (a draft, or an ordered request that has not reached their turn) shows nothing. After 30
days it answers with the same 404 as any other dead link; the sealed PDF stays on the record.

If you named a status field and a date field when you created the request, they are set on the
record when everyone has signed. That write is an ordinary record update, so automations and agents
that react to a record changing wake as they would for any other edit. That write is made as the
person who sent the request, tagged as an automation, because the signers are not members. The
**Everyone signed** entry in the audit log names the signers and the completion time, so the record's
own history is not the place to look for who signed.

## States

| Request | Meaning |
|---|---|
| `draft` | Saved, nobody mailed, no snapshot yet. |
| `sent` | Mailed; nobody has signed. |
| `partly_signed` | At least one signer has signed. |
| `signed` | Everyone signed. Final. |
| `declined` | A signer declined; every other link stops working. Final. |
| `revoked` | The sender withdrew it. Final. |
| `voided` | The terms changed or the record or attachment was deleted after sending. Final. |
| `expired` | The due date (end of that day, UTC) or, with none, 30 days passed. Final. |

A request that is created and sent in one call but refused (no PDF renderer, empty terms, a rate limit) leaves nothing behind, so retrying never piles up drafts. Only `send: false` saves a draft on purpose.

An illegal move (signing a revoked request, sending twice, revoking a finished one) is refused with a
`409` and a stable error code; it never silently succeeds.

**Editing the terms voids the request.** Signers must sign exactly what they were shown, so a changed
description, or a deleted record or attachment, voids it and the links stop working. Changing any
other field on the record does not. Start a new request for the new terms.

## What the signer sees, and what a dead link looks like

A link that is revoked, expired, voided, declined, rotated away by a reminder, tampered with or made
up all answer with the same **404**. Nobody holding a link can tell which of those it is, or whether
the request ever existed. The one exception is a locked link (five wrong codes), which says so, because
that signer needs to know to ask the sender for a new one.

The link alone is never enough: reading the terms, signing and declining all need the session the
mailed code opens. A forwarded email cannot sign.

## Who can do what

- Starting, sending, reminding, revoking and retrying the seal need **edit** access to the record,
  and are refused to guests. Reading a request needs **view** access to the record.
- A person who cannot reach the record cannot tell a request exists: it answers the same as one that
  does not.
- Starting requests is rate limited: 20 per person per hour and 100 per workspace per day.
- Sending needs the PDF renderer (see [PDF export](/self-hosting/pdf-export/)), because a request that
  could never be sealed is refused up front rather than after people have signed.
- A signer's own link is shown only to a signed-in person at a keyboard, and only for their own
  address, so a sender who is also a signer can sign without waiting for the email. Tokens and agents
  never receive a signer's link.

## The API

All routes are under `/api/v1/workspaces/:ws` and need a member session or token. The sender's side is
also available to a connected AI: see [Asking for a signature from an AI](#asking-for-a-signature-from-an-ai).

- `POST /databases/:db/records/:rec/sign-requests` — create (and send unless `send: false`).
- `GET /databases/:db/records/:rec/sign-requests` — the requests on one record.
- `GET /sign-requests` — filter by `record_id`, `status`, `signer_email`; `limit`, `cursor`.
- `GET /sign-requests/:id`, `POST /sign-requests/:id/send`, `/remind`, `/revoke`, `/seal`.
- `GET /sign-requests/:id/sealed` — the sealed PDF.
- `GET` and `DELETE /sign-requests/signer-data?email=` — admin only, see below.

## Asking for a signature from an AI

A connected AI does everything the sender does, with two tools:

- `request_signature` with `action`:
  - `create` (the default) asks people to sign a record: its own text, or a PDF attached to it
    (`attachment_id`). It takes the signers (name and email, each with the fields they fill in), `in_order`,
    `due_date`, `message` and `on_signed`. It **emails each signer at once**, unless you pass `send: false`,
    which saves a draft and emails nobody.
  - `send` emails a draft. `remind` emails the signers who have not signed (or one, with `signer_id`). `seal`
    makes the sealed PDF again after it failed.
  - `revoke` kills every link for good and cannot be undone, so it needs `confirm: true`; without it nothing
    is revoked.
- `list_sign_requests` answers "who has not signed the NDA yet": filter by record (with its database), `status`
  or `signer_email`, or pass an `id` for one request with each signer's progress (sent, opened, verified, signed,
  declined with their note, and when), the timeline and, once everyone has signed, the sealed copy's hash,
  filename and attachment id.

Sending, reminding and revoking go to people outside the workspace, so the tool is marked as reaching outside
StoryOS and as changing existing data, and a client asks before it runs. They need the same access as in the
app: edit access to the record, a member and not a guest, and the same rate limits. A token that can only read
is offered `list_sign_requests` and not `request_signature`. What the AI does is recorded against the member
who connected it, with the source "mcp".

**No tool can sign.** Signing, confirming the emailed code and declining happen only on the signer's own page, in
their own browser, and no tool reaches any of that. A signer's link is never in a tool's answer. To get an agent
moving when everyone has signed, pass `on_signed` (a status option and, optionally, a date field to set) and give
the agent a trigger on that status option: it wakes when the record moves there.

**What is not a tool, on purpose.** The admin export and erasure of one signer's data by email stay in the app and
the API: a tool answer is transcript, and the export carries another person's signature, IP address and browser,
and erasing is an act for a named person. Downloading the sealed PDF is a signed-in person's click (the tool shows
where it is, and it is attached to the record).

## Personal data and the legal hold

The audit trail holds a signer's name, email, IP address and browser string, because that is what
makes it an audit trail. Workspace admins can **export** everything held about an email address, and
**erase** it. Erasing revokes that person's open requests and wipes their name, email, signature,
answers, IP address and browser string from the request.

**The sealed PDF is kept.** It is the signed record of an agreement and it is the sender's document,
so erasure does not remove it, and it still contains the signer's name and signature as they appeared
when they signed. If you are under a legal hold, or an agreement must be retained for a statutory
period, erase signer data only after you have decided what to do with the sealed copy, and delete the
attachment from the record yourself if it must go too.
