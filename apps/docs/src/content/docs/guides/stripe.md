---
title: Stripe
description: Copy your Stripe customers, subscriptions, invoices, payments and refunds into databases that refresh on a schedule. Read-only, with a restricted key, a guided setup and optional matching onto the customers you already have.
sidebar:
  order: 9
---

The Stripe integration copies your Stripe data into ordinary StoryOS databases and keeps them up to date on
a schedule. It is built on [Sources](/guides/sources/), so the result is databases you can filter, link,
report on and automate like any other.

**It is read-only.** StoryOS sends read requests to Stripe and nothing else. Nothing you do in StoryOS is
written back to Stripe, and a key that could move money is refused.

## Before you start

- An **admin** does the connecting: **Settings → Integrations** is an admin page.
- You need a Stripe **restricted key**. Test-mode and live-mode keys are both accepted, and the connection
  says which one it is. They read different Stripe data, so if you want to try the sync on test data and
  keep it apart from live data later, give the databases a name prefix in the setup (for example `Test`).
- Stripe needs no setup by whoever runs the server. It works the same on StoryOS Cloud and on a
  self-managed instance, because the key is yours.

## Create a restricted key

1. In the Stripe dashboard open **Developers → API keys** and choose **Create restricted key**.
2. Name it (for example "StoryOS read-only") and set **Read** on the resources you want to copy. Leave
   everything else on **None**.

   | Set to Read | Needed for |
   |---|---|
   | **Account** (required) | Letting StoryOS confirm which Stripe account the key belongs to |
   | **Customers** | Customers |
   | **Products** | Products |
   | **Prices** | Prices |
   | **Subscriptions** | Subscriptions |
   | **Invoices** | Invoices |
   | **Charges** | Payments |
   | **Refunds** | Refunds |
   | **Events** (recommended) | Finding what changed since the last run |

   **Account must be on Read.** StoryOS refuses a key that cannot name its account, so that a key from a
   different Stripe account can never be mixed into the same databases. Stripe may list it as **Account** or
   **Connect**; set whichever entry covers reading the account.

   If Stripe shows Charges and Refunds as one entry, set that entry to **Read**. Without **Events**
   everything still syncs, but every run re-reads every row, which is slower and uses more of Stripe's rate
   limit.
3. Create the key and copy the value. It starts with `rk_test_` or `rk_live_`, and Stripe shows it once.

StoryOS only ever sends read requests, but it cannot check what else a restricted key allows, so keep
everything but Read off.

Two kinds of key are refused, with a message that says why:

- A **secret key** (`sk_…`). It can also charge and refund, which is more than this needs.
- A **publishable key** (`pk_…`). It cannot read account data at all.

## Connect Stripe

1. Open **Settings → Integrations → Stripe** and choose **Connect Stripe**.
2. Give the connection a name and paste the key.
3. StoryOS checks the key with one read of your Stripe account, saves it encrypted, and never shows it again.
   If the key has no Read access to **Account**, it is refused with **Give this key Read access to Account
   in Stripe, so StoryOS can confirm which account it belongs to.** and nothing is saved. Edit the key in
   Stripe, or make a new one, and paste it again.

The card then shows **Working** and **Test** or **Live**. **Test** re-checks the key whenever you like.
**Disconnect** stops the syncs and asks first; the databases and records already created stay.

## Set up Stripe

Once Stripe is connected, the same page shows **Set up Stripe**. One press creates the databases, links them
to each other and attaches a source to each.

![The Set up Stripe form: the seven objects, new Customers database, daily at 09:00 UTC, Finance space](/images/stripe-setup-form.png)

1. **What to bring in.** Seven checkboxes, all ticked: Customers, Products, Prices, Subscriptions, Invoices,
   Payments and Refunds.
2. **Customers.** **New Customers database**, or **Match onto an existing database** (see
   [Match customers to the ones you already have](#match-customers-to-the-ones-you-already-have)).
3. **Schedule.** Every hour (at a minute you choose), every day or every week, at a time in **UTC**. The
   default is every day at 09:00 UTC. Daily keeps well inside Stripe's rate limits.
4. **Space.** Where the new databases go. A personal space is not offered: it holds documents and views,
   never databases.
5. **Name prefix** (optional) goes in front of each database name, such as `Test Invoices`.
6. **Display currency** (optional), a three-letter code such as `USD`, formats every amount column as that
   currency. Leave it empty if you bill in more than one: amounts stay plain numbers next to a **Currency**
   column on each row.

Choose **Set up Stripe**. Setup does not sync by itself. The scheduler starts the first sync within about a minute, or you
can press **Sync now** on the result screen to run the sources straight away. Sync now runs the sources one after
another, because they share one Stripe key and its rate limit, and shows what each one did.

![The result screen after Sync now: seven databases, each with its created and updated counts](/images/stripe-setup-done.png)

If one source cannot attach, the screen says which and why. The databases and the other sources are kept,
and you can add the missing source from that database's **Sync from…**.

If you match onto a database that already has a field with the name of a Stripe column (for example
**Stripe customer ID**), setup stops with a message naming it instead of guessing. Rename your field first.

## The seven databases and how they link

| Database | One record per | Record title |
|---|---|---|
| **Customers** | Stripe customer | Name, or the email when there is no name |
| **Products** | Product | Product name |
| **Prices** | Price | Nickname, amount and interval, such as `Monthly 1 kg · 38.00 USD · / month` |
| **Subscriptions** | Subscription, cancelled ones included | The customer and the plan |
| **Invoices** | Invoice | The invoice number |
| **Payments** | Stripe charge | The amount and the description |
| **Refunds** | Refund | The amount and the reason |

Every database has the Stripe ID as its key, so a second run updates the record it already has and never
duplicates it. The links are real [relations](/concepts/relations/):

| From | To | Field on each side |
|---|---|---|
| Subscriptions | Customers | **Customer** / **Subscriptions** |
| Prices | Products | **Product** / **Prices** |
| Invoices | Customers | **Customer** / **Invoices** |
| Invoices | Subscriptions | **Subscription** / **Invoices** |
| Payments | Customers | **Customer** / **Payments** |
| Payments | Invoices | **Invoice** / **Payments** |
| Refunds | Payments | **Payment** / **Refunds** |

A link is created only when both ends are databases you chose, and it fills in after each sync from the
Stripe ID columns, so an invoice links to its customer once both have synced.

![A customer record with its subscription, invoices and payments linked underneath](/images/stripe-customer-record.png)

Worth knowing about the data:

- **Amounts are real money.** Stripe sends whole units of the smallest denomination (cents). StoryOS
  converts them, including currencies with no decimals such as JPY (¥5,000 stays 5000) and with three such
  as BHD (12500 becomes 12.500), and keeps the currency in a **Currency** column.
- **Dates** such as **Created in Stripe** are real date fields.
- **Deleted in Stripe.** When something is deleted in Stripe the record stays, with **Deleted in Stripe**
  ticked, so an invoice keeps its history even if its customer is gone.
- **Your own work is safe.** A sync writes only the Stripe columns, so columns, views and relations you add
  yourself are left alone. A Stripe column you edit by hand is overwritten the next time that row is re-read.

## Match customers to the ones you already have

If you already keep customers in a database such as **Clients**, choose **Match onto an existing database**
in the setup, then pick the database and the **Email field**. Only email fields are offered, or text fields
when the database has no email field. Nothing is created for customers, and the other objects link to your
existing records.

![The setup form with Match onto an existing database chosen: Clients, matched on Email](/images/stripe-match-form.png)

The rules:

- Emails are compared ignoring upper and lower case and surrounding spaces.
- **One record** with that email and no Stripe customer ID yet is adopted: its Stripe customer ID and the
  Stripe-only columns are filled in. Its name, email and every other column of yours are never changed.
- **Two or more records** share the email: that customer is skipped and counted. Nothing is guessed.
- **No record** has the email: that customer is skipped and counted. No record is created, but the
  customer's invoices, payments and subscriptions still sync, with their email and name as text, and link up
  as soon as the customer is matched.
- A record that already holds a Stripe customer ID is never taken over. If two Stripe customers share one
  email, the first one synced adopts the record and the second is counted as unmatched.

Each run reports the tally, so a skipped customer is never hidden inside "synced":

![The result screen: 6 matched, 1 skipped for more than one record, 1 skipped for no record](/images/stripe-match-result.png)

Setup adds these columns to your database: **Stripe customer ID**, **Stripe currency**, **Stripe balance**,
**Stripe delinquent**, **Created in Stripe** and **Deleted in Stripe**. The links are named **Stripe
subscriptions**, **Stripe invoices** and **Stripe payments** on your database, and **Stripe customer** on
the Stripe databases.

![The Clients database after matching: Stripe customer IDs filled in for the matched rows only](/images/stripe-clients-matched.png)

## Sync now, schedules and run history

Each source is called **Stripe — customers**, **Stripe — invoices** and so on. To see them, open a
database's **⋯** menu and choose **Sync from…**. Each source shows its schedule, its status (**Active**,
**Paused** or **Error**) and when it last synced, with these buttons:

- **Sync now** runs that source immediately and tells you what it did.
- **Runs** lists every run with its time, `fetched · created · updated` counts and any error.

The first run copies everything. On a large account that can take several passes; the source carries on by
itself about a minute after each one until it has it all. Later runs read only what is new, by creation
time, plus what changed, found through Stripe's events, which Stripe keeps for 30 days. In the run history
that looks like `fetched 15 · created 15` for the first run, then `fetched 2 · created 1 · updated 1`.

A run re-reads everything instead, and says why in its details (`list_source_runs` returns them), when:

- the source has not run for 25 days,
- a week has passed since its last full read, as a safety net,
- the key cannot read Events, or
- too much changed to re-read one by one.

To change a source's schedule, open **Sync from…**, choose **Schedule** on its row, pick every hour,
every day or every week at a UTC time, and choose **Save schedule**. The row shows when it runs next. To pause a source, ask a connected AI
to run `update_source` with `status: "paused"`, or use the API. Deleting a source stops its sync; the records it
created stay.

## When something goes wrong

| What happened | What you see | What happens next |
|---|---|---|
| Stripe rejected the key: it was revoked, replaced, or lacks Read on a resource | The run fails with **Stripe rejected the key: it was revoked or lacks read access.** and the advice. For a permission it names the resource, for example **set Invoices to Read**. | The source goes to **Error** and the person who set it up gets a notification in their Inbox. The scheduler skips a source in **Error**, so it **stays stopped until someone fixes or replaces the key and presses Sync now**. The next successful run puts it back to **Active**. |
| Stripe is busy, is rate limiting, or cannot be reached (rate limit, outage, timeout) | The run fails with a message such as **Stripe is rate limiting requests for this account. The sync stopped and will pick up again on its next run.** | StoryOS already retried up to five times, waiting as long as Stripe asked. The source stays **Active** and tries again at its next scheduled time. Nothing is skipped: a failed run does not move where the next one starts. You do nothing. |

### Fixing a rejected key

- **The key is fine but missing a permission.** In the Stripe dashboard edit the restricted key, set the
  named resource to **Read**, then press **Sync now** on the source.
- **The key was revoked or replaced in Stripe.** Use **Replace key**, below. Do not disconnect: that deletes
  the connection and leaves its sources with nothing to read.

## Replace the key

When you roll a key in Stripe, or it is revoked, give StoryOS the new one without starting over.

1. Create the new restricted key in Stripe, with the same permissions as before (including **Account: Read**).
2. Open **Settings → Integrations → Stripe** and choose **Replace key** on the connection card. Admins only.
3. Paste the new key and confirm.

StoryOS checks the new key, saves it, and keeps the same connection, so its sources, schedules, databases and
history carry on. Every source that stopped with **Error** goes back to **Active**, and a source you paused stays
paused. Press **Sync now** to run them straight away, or leave them to their schedule. They carry on from where
they stopped.

A replacement is refused, and nothing changes, when:

- the key belongs to a **different Stripe account**: use a key from the same account, or connect the other
  account as its own connection,
- it is a **test-mode key for a live connection**, or the other way round: test and live are separate Stripe
  data, so connect the other mode as its own connection,
- StoryOS **cannot tell which account the key belongs to**, because it cannot read the account: set **Account**
  to **Read** on the key, or make a new key with it, or
- the **connection itself** does not know its account yet, because its current key could not read it (only a
  connection made before this check can be in that state). Set **Account** to **Read** on the current key
  and press **Test**, or wait for the next successful sync to record the account, then replace the key, or
- Stripe rejects the key.

## What is not synced

- **Payments that never went through.** Payments are Stripe charges. A payment attempt that never produced a
  charge (what Stripe calls a payment intent that was never confirmed) is not copied. A card that was
  declined does have a charge, and shows up as a payment with its status and failure message.
- **Anything outside the seven.** Payouts, disputes, coupons, payment methods and the rest of your Stripe
  account are not read.
- **Anything going back to Stripe.** Nothing is ever written to Stripe, whatever you change in StoryOS.

## From a connected AI

The existing [source tools](/guides/sources/#managing-one-over-the-api-or-mcp) work with Stripe:
`list_source_providers` shows the seven `stripe.*` providers, `list_connections` gives the Stripe connection's
id, and `create_source`, `update_source`, `sync_source`, `list_source_runs` and `delete_source` run and inspect
the sources. The key itself is connected in the app, never through a tool, so it cannot land in a transcript.

There is no single tool that does the whole guided setup. To build the same thing from a connected AI,
create the databases and relations with the usual tools and then a source for each one. Over the API, the
guided setup is `POST /api/v1/workspaces/{ws}/integrations/stripe/setup`; it creates the databases,
relations and sources in one call and does not sync.
