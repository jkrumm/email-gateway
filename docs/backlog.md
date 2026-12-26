# Backlog

Open steps carried over, word for word, from the removed wave plan and VPS cutover notes.

## Dashboard on basalt-ui v2

The owner reviews this one deeply: great UX, condensed.

- [ ] Overview: one condensed screen: sends today/7d by status, bounce and
      complaint rate against SES thresholds, quota headroom, sending status,
      job and sync health, latest submissions with verdicts.
- [ ] Sends: list with filters (template, status, source), detail with the
      rendered mail (stored body) and the SES event timeline.
- [ ] Templates: gallery with live previews of every template, test-send.
      Suppressions page with delete.
- [ ] `@verifier` screenshots of every page (light/dark, narrow/wide) against
      the live build; findings fixed before close-out.

## Owner steps

- Deleting the Resend account and its domains is his click (irreversible, external).
- Once the mail core on the mini holds the mail and `https://mail.${DOMAIN}` is reachable with `/app` login working: **delete `email-gateway.sqlite`** (`/var/lib/email-gateway/email-gateway.sqlite` on the VPS). `scripts/import-legacy.ts` already migrated the one thing the fresh store couldn't rebuild (`submissions`). Not automated by any wave (D4).
  The vps backup script takes that file while it exists and skips it once it is gone.
