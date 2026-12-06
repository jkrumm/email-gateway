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
import { useRouter } from '@tanstack/react-router'
import type { ErrorComponentProps } from '@tanstack/react-router'
import { EmptyState, Page, PageBar } from 'basalt-ui/page'

/** The shell's scrollport, the skip link's target: where focus goes once the retry has replaced this screen. */
const MAIN_ID = 'shell-main'

export function RouteError({ reset }: ErrorComponentProps) {
  // `reset` alone re-renders the boundary over the same failed match; invalidating first re-runs the loader.
  const router = useRouter()
  const retry = async () => {
    await router.invalidate()
    reset()
    // The button goes with this screen and focus falls to `<body>`; main takes it two frames on. A
    // retry that failed again keeps the button, and with it the focus.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (document.activeElement !== null && document.activeElement !== document.body) return
        document.getElementById(MAIN_ID)?.focus({ preventScroll: true })
      }),
    )
  }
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
