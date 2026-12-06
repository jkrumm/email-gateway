import './index.css'
import { QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider, createRouter, lazyRouteComponent } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { createQueryClient } from 'basalt-ui/data'
import { BasaltProvider, routerDefaults } from 'basalt-ui/router'
import { LucideProvider } from 'lucide-react'
import { RoutePending } from './components/route-pending'
import { routeTree } from './routeTree.gen'

// The error and not-found screens compose `basalt-ui/page` (about 80 kB gzip), so each is its own
// chunk, fetched at start: a loader that fails offline still has its screen.
const RouteError = lazyRouteComponent(() => import('./components/route-error'), 'RouteError')
const RouteMissing = lazyRouteComponent(() => import('./components/route-missing'), 'RouteMissing')
void RouteError.preload?.()
void RouteMissing.preload?.()

const queryClient = createQueryClient()
const defaults = routerDefaults()

export const router = createRouter({
  routeTree,
  // The Elysia service serves this SPA at /app.
  basepath: '/app',
  context: { queryClient },
  ...defaults.options,
  Wrap: ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  ),
  defaultPendingComponent: RoutePending,
  defaultErrorComponent: RouteError,
  defaultNotFoundComponent: RouteMissing,
})
// The route transition reads its direction from the nav `AppShell` registers on this router.
defaults.bind(router)

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}

// `link` makes every link prop navigate through the router: no document load.
// The icon defaults are the shipped basalt rule's (16 px, 1.5 px stroke): one provider per React root.
// The mail is German and the owner reads Berlin time: the provider's locale and zone feed every figure and date.
createRoot(document.getElementById('root')!).render(
  <BasaltProvider link={defaults.link} locale="de-DE" timeZone="Europe/Berlin">
    <LucideProvider size={16} strokeWidth={1.5} absoluteStrokeWidth>
      <RouterProvider router={router} />
    </LucideProvider>
  </BasaltProvider>,
)
