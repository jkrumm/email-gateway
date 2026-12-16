import { mailDb } from './mail-client'
import { createMailSubmissionsRepo } from './mail-submissions'
import { createTemplatesRepo } from './templates'
import { createSendLogRepo } from './send-log'
import { createSendBodiesRepo } from './send-bodies'
import { createSesAccountRepo } from './ses-account'
import { createIdempotencyRepo } from './idempotency'

// Singletons bound to the lazily-opened mail.sqlite database, for production
// call sites (jobs, gate, send routes). Tests build their own repos via
// create*Repo(openMailDatabase(":memory:")) from ./mail-client. Mirrors src/db/index.ts's
// pattern for the old email-gateway.sqlite store.
export const mailSubmissionsRepo = createMailSubmissionsRepo(mailDb)
export const templatesRepo = createTemplatesRepo(mailDb)
export const sendLogRepo = createSendLogRepo(mailDb)
export const sendBodiesRepo = createSendBodiesRepo(mailDb)
export const sesAccountRepo = createSesAccountRepo(mailDb)
export const idempotencyRepo = createIdempotencyRepo(mailDb)

export { mailDb } from './mail-client'
export * from './mail-submissions'
export * from './templates'
export * from './send-log'
export * from './send-bodies'
export * from './ses-account'
export * from './idempotency'
