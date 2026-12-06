/**
 * TanStack Router root route. `RouterContext` types what `createRouter({ context })` carries (the
 * app's `QueryClient`). The frame is the pathless `_app` layout (`_app.tsx`), so a route outside it
 * renders with no shell.
 */
import type { QueryClient } from '@tanstack/react-query'
import { Outlet, createRootRouteWithContext } from '@tanstack/react-router'

export type RouterContext = { queryClient: QueryClient }

export const Route = createRootRouteWithContext<RouterContext>()({
  component: Outlet,
})
