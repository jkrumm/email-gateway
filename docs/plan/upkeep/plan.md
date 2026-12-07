---
product: email-gateway
title: Upkeep plan for email-gateway
decided:
  - date: 2026-12-06
    words: "The bounds below are defaults, this plan's, 2026-12-06. The owner has not set them."
---

# Upkeep plan: email-gateway

## Destination

- Figure: error rows a day, counted over the services reporting service.namespace email-gateway. Default, this plan's, 2026-12-06: error rows a day.
- Bound: no day above 3 times the 7-day median of error rows a day. Default, this plan's, 2026-12-06: no day above 3 times the 7-day median; the owner has not set it.
- How it is read: the weekly telemetry review over the last 7 days, over the services reporting service.namespace email-gateway. Default, this plan's, 2026-12-06: the weekly telemetry review over the last 7 days, over the product's services.

## Appetite

- Issues a week: 3, at most 5. Default, this plan's, 2026-12-06: 3.
- Dollars a week: 2 USD, the most the telemetry review may spend in a week. Default, this plan's, 2026-12-06: 2, one review run at its per-run cap.

## Bounds

No-gos: a member files no Issue that touches these. Default, this plan's, 2026-12-06:

- auth
- payments
- data migrations
- a public API
- the SES send path
- the IMAP credentials
- the spam gate
- any file an open row of the repo's other plans names

## Members

- Production Analyst: files the telemetry review's findings into this plan, under its own actor, inside the Destination's figure.
- Basalt Maintainer: files library bumps into this plan, under its own actor. Only for a product that consumes basalt-ui, basalt-server or basalt-config.

## Reviewed

Not yet: the owner has not set or dated the bounds, so no words of his stand here. Until he does, every default above stands as a default, and no bound is the owner's.
