/**
 * The one namespace the core writes labels in. The caller names a label (`needs-me`); the provider's own name for it is
 * made here and nowhere else, so a write can never reach a label outside `gw/`. Proton labels are flat over Bridge
 * (`Labels/gw/x` is refused: "a label cannot have children"), so there the namespace is the prefix `gw-`.
 */

/** A label name the caller may use: lower case letters, digits and hyphens, at most 40 characters. */
const LABEL_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/

export const isLabelName = (name: string): boolean => LABEL_NAME.test(name)

/** The Proton label folder IMAP shows for `name`. */
export const protonLabelFolder = (name: string): string => `Labels/gw-${name}`

/** The Gmail label's name for `name`. */
export const gmailLabelName = (name: string): string => `gw/${name}`
