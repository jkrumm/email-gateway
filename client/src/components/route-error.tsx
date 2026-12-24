/**
 * `defaultErrorComponent`: the crash copy with a retry. The entry loads it through
 * `lazyRouteComponent`, so `basalt-ui/page` stays out of the first load.
 *
 * An app with accounts takes `error` too and branches on its numeric `status` before the crash copy:
 * 403 is an `EmptyState` saying the page is not theirs, 401 one whose `action` is the sign-in link
 * (`href: navTarget(linkOptions({ to: '/sign-in' }))`).
 *
 * Scaffold written by `basalt-ui init` to `src/components/route-error.tsx`. This file is yours — `basalt-ui sync` will not overwrite it.
 */
import type { ErrorComponentProps } from '@tanstack/react-router'
import { EmptyState, Page, PageBar } from 'basalt-ui/page'
import { useRouteRetry } from 'basalt-ui/router'

export function RouteError({ reset }: ErrorComponentProps) {
  const retry = useRouteRetry(reset)
  // The bar names the screen once, as every page does: the shell's crumb and title, the `h1`.
  return (
    <Page>
      <PageBar title="Something went wrong" />
      <EmptyState
        cause="Something went wrong loading this page. Try again."
        action={{ label: 'Try again', onClick: retry }}
      />
    </Page>
  )
}
