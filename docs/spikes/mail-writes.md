# Spike: drafts, labels and flags over Proton Bridge

Row mail-writes, 2 December 2026. The question: what does Bridge's IMAP do for a draft that is created, replaced and
discarded, and for a label that is added and removed, so the core's Proton leg (`src/write/imap-edits.ts` in the argo repo's `apps/mail-core`)
uses calls that work? Gmail needed no spike: `drafts.create/update/delete` keep a stable draft id and
`messages.batchModify` adds and removes labels.

## Setup

Three throwaway scripts (not kept) opened one IMAP connection per run, with imapflow, to one Proton address in Bridge's
split mode. Every message they made carried a unique marker in its subject and was removed at the end; every label they
made was deleted. After the last run the account listed no label but the `Labels` root, the inbox, Drafts and Trash held
nothing of the spike, and Bridge's capabilities were `IDLE MOVE UIDPLUS`.

## Results

| Step                                                                              | What was sent                                      | What Bridge did                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create a draft                                                                    | `APPEND Drafts (\Draft)`                           | A draft in Drafts at once, flags `\Draft \Seen`, our `Message-ID` kept. Nothing else changed.                                                                                                                                                     |
| Create a second copy under the same `Message-ID`                                  | `APPEND` again                                     | Two drafts. Bridge does not deduplicate, so a Message-ID names one version only.                                                                                                                                                                  |
| Update: append the new version, then `\Deleted` + `EXPUNGE` the old one in Drafts | as said                                            | The old version is gone from Drafts and **not in Trash**. One draft remains. This is the replace the core uses.                                                                                                                                   |
| Discard: `\Deleted` + `EXPUNGE` in Drafts                                         | as said                                            | Gone from Drafts, nothing in Trash.                                                                                                                                                                                                               |
| Discard: `MOVE` to Trash                                                          | `UID MOVE`                                         | The draft lands in Trash. Expunging it there removes it; one search hit lingered a moment after that and was gone on the next look. Not used.                                                                                                     |
| Reply draft with `In-Reply-To` and `References` of a message in the account       | `APPEND`                                           | Bridge replaced `References` with Proton's internal id of the parent (`...@protonmail.internalid`) and returned no `In-Reply-To`. Proton threads the reply through its own parent link, so a reply is threaded when its parent is in the account. |
| Create `Labels/gw/<name>`                                                         | `CREATE`                                           | Refused: _a label cannot have children_. The failed call still left an empty label named `gw` (it listed on the next connection; deleted afterwards). Proton labels are flat over Bridge.                                                         |
| Create `Labels/gw-<name>`                                                         | `CREATE`                                           | Created. This is the Proton spelling of the `gw/` namespace.                                                                                                                                                                                      |
| Add a label                                                                       | `COPY` of an inbox message into `Labels/gw-<name>` | A copy in the label folder; the message **stays in INBOX**.                                                                                                                                                                                       |
| Remove a label                                                                    | `\Deleted` + `EXPUNGE` in `Labels/gw-<name>`       | The copy in the label folder is gone, the inbox copy untouched. This answers the concept's open point: removal over IMAP works.                                                                                                                   |
| Seen and starred                                                                  | `UID STORE +/-FLAGS (\Seen \Flagged)`              | Set and cleared, read back.                                                                                                                                                                                                                       |

## Decisions this settles

- **A draft update is APPEND then EXPUNGE of the old version**, each version under a new Message-ID, found again by a
  `HEADER Message-ID` search. A MOVE to Trash would leave a copy per edit.
- **A discard is the same EXPUNGE**, only for a draft the core created (the `drafts` table), never for anything else.
- **Proton labels are `Labels/gw-<name>`**, Gmail labels `gw/<name>`; one function (`src/write/names.ts`) makes both, and
  the caller's name is `[a-z0-9-]{1,40}`.
- A label is added with COPY, never MOVE, and removed by expunging the label folder's copy only.

## Not observed

Proton's web app and phone were not looked at: the spike ran on a headless host through IMAP. What the IMAP view of
Drafts, Trash and the label folders shows is what Proton's own folders hold (Bridge is a view of them), so a replaced
draft should show once and a label should show on the message. The first live draft the owner creates through
`mail draft create` is the check: open Drafts in the web app and on the phone, then `mail draft update` it and see that
the old version is gone.
