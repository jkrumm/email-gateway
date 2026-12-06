/**
 * `defaultPendingComponent`: shown after 300 ms of loading, and for at least 300 ms once shown, so a
 * fast route never flashes it. Without this component the router never arms that timer.
 *
 * The entry imports it, so it takes nothing from the package: `basalt-ui/page` would add about
 * 80 kB gzip to the first load.
 *
 * Scaffold written by `basalt-ui init` to `src/components/route-pending.tsx`. This file is yours — `basalt-ui sync` will not overwrite it.
 */
export function RoutePending() {
  return (
    <output className="block px-6 py-16 text-center text-md text-muted-foreground">
      Loading this page.
    </output>
  )
}
