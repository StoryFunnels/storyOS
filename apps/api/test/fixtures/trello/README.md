# Trello importer fixtures (ticket #1490)

There are **no fixture files here on purpose**. The fake Trello the tests talk to is generated in code (`apps/api/test/helpers/trello-fake.ts`), so the
pull request stays small and a recording can later be loaded over it. The only files the tests use are the three sample attachments of
`apps/api/test/fixtures/clickup/pinewood/files` (`sample.png`, `sample.pdf`, `notes.md`).

## What these fixtures are, and what they are not

They are written **from Trello's published API documentation** (developer.atlassian.com/cloud/trello), by hand. **They are not recordings.** No Trello
account, API key or token was used by anyone, and nothing in the importer's tests proves that the live Trello answers with these shapes. The ticket's
acceptance line "tested against a real sample board, not only fixtures" is therefore **not met** by this change. The key and token the tests use are random
strings made when the suite starts.

The fake does honour what the documentation states, so the importer cannot lean on it silently: the `Authorization: OAuth oauth_consumer_key=…, oauth_token=…`
header (and a 401 for a key or token in the address, or for anything else); `fields` on cards (a field that was not asked for is **absent**); `limit` (1 to
1000) with the `before` marker on cards and on comments, newest first; a `429` whose JSON names the limit and which carries `Retry-After` only when a test asks
for one (the documentation names no such header); an uploaded attachment that downloads from `trello.com` **only with the credential** and answers a redirect
to its object storage host, which takes none.

## What the importer reads (the recorder's allowlist)

Base `https://api.trello.com/1`, `GET` only, the credential in the header on `api.trello.com` and `trello.com` only. These are the **only** calls and fields:

| Endpoint | Query the importer sends |
|---|---|
| `/members/me` | `fields=username` (the connection's own check, and the start-time check) |
| `/members/me/boards`, `/organizations/{id}/boards` | `fields=name,closed,idOrganization&filter=open` |
| `/members/me/organizations` | `fields=displayName` |
| `/boards/{id}` | `fields=name,desc,closed,url,idOrganization&organization=true&organization_fields=displayName` |
| `/boards/{id}/lists` | `filter=all&fields=name,closed,pos` |
| `/boards/{id}/labels` | `fields=name,color&limit=1000` |
| `/boards/{id}/members` | `fields=fullName,username,email` |
| `/boards/{id}/customFields` | none (the whole definition, with `options`) |
| `/boards/{id}/cards/all` (the index) | `fields=id,closed,idList,badges&limit=1000` (`before=<card id>`) |
| `/boards/{id}/cards/visible` and `/cards/all` (the cards) | `fields=name,desc,closed,idList,idMembers,labels,due,dueComplete,start,dateLastActivity,shortUrl,shortLink`, `attachments=true&attachment_fields=name,url,bytes,isUpload`, `checklists=all&checklist_fields=name,pos`, `customFieldItems=true`, `limit` (200) and `before=<card id>` |
| `/boards/{id}/actions` | `filter=commentCard&limit=1000&fields=id,date,data&memberCreator=true&memberCreator_fields=fullName,username,email` (`before=<action id>`) |
| `trello.com/1/cards/{card}/attachments/{id}/download/{name}` | the uploaded file, then the redirect it answers, requested **without** the credential |

The exact strings are the constants at the top of `apps/api/src/trello-import/trello-client.ts`; the test "asks Trello only for the fields the importer reads"
fails if the importer asks for anything else.

A file is fetched only if its address is `https`, has no user or password in it and no port other than 443, and is on `trello.com`, `api.trello.com` or
`trello-attachments.s3.amazonaws.com`. `apps/api/src/trello-import/trello-files.test.ts` tests both sides (what is allowed and what is refused, with look-alike
hosts), and the full-import test proves the object storage request carries no credential.

## The answers most likely to differ from the documentation

Each of these is an assumption the importer makes that the documentation does not settle. Record these first.

1. **The `visible` card filter.** The importer assumes `/cards/visible` returns the open cards in open lists (so an archived card and a card in an archived list
   are left out), and `/cards/all` returns every card. It COUNTS the archived ones from the index so the preview can say how many are left out.
2. **Paging cards by `before`.** The importer reads a board's cards `limit` at a time and passes the **smallest card id** of the page as `before`. Trello's own
   documentation describes `before` as a date or id; whether it accepts a card id on `/boards/{id}/cards` is exactly what a recording must show. If it does
   not, the importer will read the first page again (the report will say the count disagrees with Trello's own).
3. **Whether the download from `trello.com` accepts the `Authorization` header** (the importer sends it, and only to `trello.com` and `api.trello.com`), or needs the
   key and token in the address (which the importer will never do: an address with a secret in it is kept out of every log and answer by design).
4. **The host an upload's download redirects to.** `trello-attachments.s3.amazonaws.com` is a guess from what Trello has served historically.
5. **Retry-After on a 429.** The documentation names none, so the importer waits 10 seconds (Trello's own window) unless the header is present, and stops after six
   refusals in a row.
6. **Email on a member.** Whether `/boards/{id}/members` and a comment's `memberCreator` return an email depends on the member's own privacy settings; when it is
   absent the person is named in the report and never matched.
7. **Whether `/boards/{id}/actions?filter=commentCard` returns the card's `shortLink` and `id` in `data.card`**, and a comment's `date`.
8. **Custom field item value keys.** The importer reads `value.text`, `value.number` (a string), `value.date`, `value.checked` (the string `"true"`) and, for a list,
   `idValue` matched to the definition's `options`.
9. **`badges.attachments` and `badges.comments` in the card index.** They give the preview its estimate of the file and comment calls; a board whose badges are
   missing is estimated at zero and the report shows the real figures.
10. **A custom field type Trello adds later.** Any type other than text, number, date, checkbox or list is dropped and named in the report.
11. **The rate limits.** 300 requests per 10 seconds per API key and 100 per 10 seconds per token, and `/members/` 100 per 900 seconds (what the importer paces
    under: one request at least every 150 ms).

## Recording (not done here)

Do not write a recorder in this folder from this README alone. When one exists it should read only the endpoints and fields above, take the key and token from
environment variables only, scrub every name, email and file name, and drop its output where `trello-fake.ts` can load it.
