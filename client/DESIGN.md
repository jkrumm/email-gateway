# email-gateway — Design

> Seeded by `basalt-ui init`, then yours: `sync` never rewrites it and no version is stamped here
> (run `basalt-ui doctor` for the version). It records this app's intent and its narrow deltas; the law is in
> the `basalt-*` rules the `AGENTS.md` block points at. The managed `AGENTS.md` block states the precedence once and does not
> import this file, so an agent reads it by name before it designs a screen.

## Identity

email-gateway inherits the basalt-ui identity. Every color is derived by `basalt-ui tokens:css` from
the flags recorded in `.basalt/manifest.json`, so this region names no value. Silence means "the defaults, unchanged".

- **Accent hue:** blue (one accent, spent where a decision turns on it)
- **Palette flags:** none set. Record a non-default `--accent`, `--neutral`, `--vibrancy` or `--accents` here, with its reason.
- **Density:** the `data-density` default (`dense`, `normal` or `comfortable`) if not `normal`, with its reason. Radius has no knob and the three faces ship in `fonts.css`.

## Direction

The owner's console for the mail gateway: read the mail, topics and spam verdicts the gateway keeps, preview and
test-send app templates, and clear out senders and lists after a preview. One reader, on a desktop and a phone, who wants
the list first: every page is a bar and one table or one record, with no dashboard chrome. Tone: plain words, the state
named as it is ("Could not load topics", "Not classified yet"), nothing decorative.

The pages are the ones the 2.x app had (Topics, Inbox, Templates, Submissions, Cleanup, Accounts) in the same order. The
scheme follows the system until the reader picks one; the 2.x app opened dark.

Mail is untrusted: a message body and a template preview render only in a `sandbox=""` iframe, plain text in a `pre`,
and every other mail field as text.

## Series

The color of a metric is authored once, as a `{ light, dark }` pair under `series.<group>.<key>` in
client/src/basalt.tokens.ts; a chart takes the pair, an HTML mark `groupTokens('<group>', …)`'s variable. A
series earns a hue for a trend, a status or a split a reader must tell apart; the rest stay neutral.

| Series     | Key | Why it earned a hue |
| ---------- | --- | ------------------- |
| _none yet_ |     |                     |

## Deviations

A deviation only narrows a default (a smaller set, a stricter limit) and carries its reason on the
same line, set off by " — ", " -- ", " because " or "reason:" (`- no dark charts — print needs light`). A deviation that widens the law is an eject or a waiver, recorded where it lives.

- Cleanup row actions sit in the row menu, not as four buttons — a phone card has room for one door, and a destructive action is a deliberate tap from the menu.
- Cleanup rule toggles (archive on arrival) are row-menu actions, and a sender's first and last mail are two date columns — the table has no inline switch and no range cell.
- The template preview takes two container steps (narrow, wide), not the pixel widths 375 and 600 — a child's width is its parent's job.
