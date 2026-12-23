---
title: Ask someone to sign
description: Send a record's text, or a PDF attached to it, to people outside your workspace for signature. They confirm with an emailed code, sign in their browser, and everyone gets a sealed PDF. Available on every plan.
sidebar:
  order: 9
---

A **sign request** sends the text of a record, or one PDF attached to it, to one or more people and collects their
signatures. The people signing need no StoryOS account. They get a personal link by email, confirm it is them with
a six-digit code, sign on a page in their own browser, and when the last person has signed everyone gets a sealed
PDF. Sign requests are on **every plan**.

This is an electronic signature with an audit trail. It is not a "qualified" signature scheme, and whether a signed
copy is enforceable depends on the document and on where you and the signer are. If a contract needs a particular
kind of signature, check with a lawyer first. The details of how a request works, its states and the API are in
[Sign requests](/concepts/sign-requests/); this page is the walkthrough.

## Send a request

1. Open the record. You need **edit** access to it; guests do not see the option.
2. Open the **⋯** menu at the top right of the record and choose **Request signatures…**.
3. Under **What they sign**, choose **This record's text** (the title and the description on the record) or
   **Attached PDF** and pick one of the PDFs attached to the record. A record with no text and no PDF has nothing
   to sign, and the dialog says so.
4. Under **Signers**, enter each person's **name** and **email**. Press **Add signer** for more (up to ten), or
   **Add me** to put yourself in the list. Under each name, the chips choose what that person fills in:
   **Signature**, **Date** and **I agree** are on by default; **Job title** and **Field…** add a text box with
   your own label. Press a chip to turn it off.
5. **In order** decides whether signers go one after another. With it on, only the first person is emailed, and each
   next person is emailed when the one before has signed. With it off, everyone gets their link at once.
6. Optionally set a **Due** day. With none, the links work for 30 days.
7. Press **Preview what they see** to check the steps and fields each signer will get, then **Send for signature**.

![The Request signatures dialog on a record: the record's text selected, two signers in order with Signature, Date and I agree, and a due date](/images/sign-request-dialog.png)

Nothing is created until you press **Send for signature**. If sending is refused (for example the server has no PDF
renderer, or you hit a limit), nothing is sent and nothing is left behind, so you can simply try again. You can send
20 requests an hour and a workspace 100 a day.

**Sign what you sent.** The text signers read is a snapshot taken when you send. If you change the record's text
after that, the request is **voided** and every link stops working, so that nobody signs words that have changed.
Changing any other field on the record does not void it. Start a new request for new text.

## Follow it on the record

Once a request is sent, a **Signatures** card appears on the record, below its description. It shows the request's
status (**Out for signature**, **Partly signed**, **Signed**, and so on), when it was sent, the due day, and one row
per signer with where they are: **Waiting for their turn**, **Link sent**, **Opened**, **Code confirmed**, **Signed**
or **Declined**.

![The Signatures card on a record: an ordered request, Maria with her link sent and Jonas waiting for his turn, with Remind and Revoke buttons](/images/sign-status-panel.png)

- **Remind** emails every signer whose turn it is and who has not signed, with their link again. The link stays the
  same and keeps working. The one exception is a **locked** signer (five wrong codes): for them Remind gives a **new
  link**, the old one stays dead, and the count of wrong codes starts again. A person is reminded at most once every ten
  minutes.
- **Revoke** ends the request. It asks first and tells you how many people lose their link. Their links stop
  working at once and cannot be brought back; signatures already given stay in the request's history, but nothing is
  sealed, so to ask again you send a new request.
- **Send** appears on a request that was saved as a draft and not yet sent (only the API and a connected AI can save
  a draft).
- If you are one of the signers, **Sign now** opens your own page without waiting for the email.

Requests that have ended stay on the card (under **Earlier requests** when another request is still open), with how they
ended: signed (with a **Sealed PDF** button), declined (with the signer's note), revoked, voided, or expired. A request expires at the end of its due day, or 30
days after it was sent if it had none.

## What the signer sees

The signer gets an email, *"Ada Reyes asks you to sign …"*, with their personal link. The page has three steps.

**1. Confirm it's you.** The page mails a **six-digit code** to the same address and asks for it. A code works for ten
minutes. A wrong code says how many tries are left; after **five wrong codes** that link is **locked** until you press
**Remind**, which gives that signer a fresh link. They can ask for a new code with **Send it again** after a short wait.
Opening the link is not enough on its own: a forwarded email cannot sign, because only the person who can read that
inbox gets the code.

![The signer's first step: a page titled Check your email, with six boxes for the code sent to a masked address](/images/sign-signer-code.png)

![The same step after a wrong code: the message says the code is not right and 4 tries are left](/images/sign-signer-wrong-code.png)

**2. Read.** The signer reads the text exactly as it was when you sent it, or opens the PDF.

**3. Sign.** They add their signature, either **typed** or **drawn** with a mouse, a finger or a pen, fill in the
other fields you asked for, tick that they have read the document and agree to sign electronically, and press
**Sign**. The date is filled in for them.

![The signer's page: the agreement text, a drawn signature, today's date, the agreement tick, and the Sign button](/images/sign-signer-ready.png)

A signer who does not want to sign presses **Decline with a note**. Declining ends the request for everyone, every
other link stops working, and you see their note on the record.

When they have signed, the page says so. If others still have to sign, it says who it is waiting for and that the
sealed PDF will be emailed when they have.

![The signer's page after signing, saying the request is waiting for Jonas Weber to sign](/images/sign-signer-waiting.png)

A link that is revoked, expired, voided, declined, replaced after a lock or simply wrong all answer the same way,
with the same "not found" page. Nobody holding a link can tell which of those it is. The one exception is
a locked link, which says so.

## The sealed copy

When the last person has signed, StoryOS builds the **sealed PDF**: the text they signed, every signature, and a
certificate page with a fingerprint of the text and each signer's trail. It is **attached to the record**, you will
find it from the **Sealed PDF** button on the **Signatures** card, and a copy is emailed to every signer and to you.

![The page a signer sees once everyone has signed: a button to download their signed copy and the date until which it works](/images/sign-signer-download.png)

After everyone has signed, each signer's link no longer shows the text or lets them sign again. It lets them
**download the signed copy** until **30 days after the request was completed**, and then stops working. The sealed PDF
stays on the record for you.

If you named a status option and a date field when you sent the request through the API or a connected AI, they are
set on the record when everyone has signed, which is also what an automation or an agent can wake on. The dialog in
the app does not offer this.

## From the API or a connected AI

A connected AI can send, remind and revoke requests, and list who has not signed yet, with the `request_signature`
and `list_sign_requests` tools. It needs the same access you do. **No tool can sign**: signing, the emailed code and
declining happen only on the signer's own page. See
[Asking for a signature from an AI](/concepts/sign-requests/#asking-for-a-signature-from-an-ai) and the API list in
[Sign requests](/concepts/sign-requests/#the-api).

## If you run StoryOS yourself

Sending a request needs the PDF renderer, because a request that could never be sealed is refused up front. See
[PDF export](/self-hosting/pdf-export/). Signers' emails and the codes go through your mail setup, so
[email delivery](/self-hosting/configuration/) must work.
