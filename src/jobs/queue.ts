import { hostname } from 'node:os'
import { createJobQueue, defaultClaimedBy } from '../db/jobs'
import { mailDb } from '../db/mail-index'
import type { JobQueue } from '../db/jobs'

// The one production JobQueue singleton, shared by every enqueue call site
// (src/spam/gate.ts, the send routes)
// and src/jobs/register.ts's runner — createJobQueue's own ensureJobsSchema
// is idempotent, and every caller points at the same mailDb, so one shared
// instance is simplest.
//
// Built lazily, behind the same kind of Proxy src/db/mail-client.ts uses for
// `mailDb`: `createJobQueue({ db: mailDb, ... })` itself calls
// `ensureJobsSchema(db)` — a synchronous `db.run(...)` — at construction
// time, which would otherwise open the real mail.sqlite file (and run its
// migrations) the moment this module is merely imported by
// src/api/plugin.ts, src/admin/plugin.tsx or src/spam/gate.ts, defeating
// `mailDb`'s whole "importing never touches the filesystem" contract.
let jobQueueInstance: JobQueue | null = null
function getJobQueue(): JobQueue {
  return (jobQueueInstance ??= createJobQueue({
    db: mailDb,
    claimedBy: defaultClaimedBy(hostname(), process.pid),
  }))
}

export const jobQueue: JobQueue = new Proxy({} as JobQueue, {
  get(_target, prop, _receiver) {
    const instance = getJobQueue()
    const value = Reflect.get(instance, prop, instance)
    return typeof value === 'function' ? value.bind(instance) : value
  },
})
