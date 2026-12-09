/**
 * The pathless `_app` layout: the frame (`AppShell`) every signed-in page renders in, and the
 * `ToastHost` that shows what `notify` queues. The gate is in place: without a session the lock
 * screen (`LoginView`, a `<Page landmark>` with no shell) replaces the children on the same URL, so
 * the visitor returns to the page they asked for once signed in.
 */
import { Outlet, createFileRoute, useNavigate } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ToastHost } from 'basalt-ui/page'
import { AppShell } from 'basalt-ui/shell'
import { LogOut } from 'lucide-react'
import { LoginView } from '../components/LoginView'
import { NAV } from '../lib/nav'
import { logout } from '../lib/session'
import { sessionQuery } from '../queries/mail'

export const Route = createFileRoute('/_app')({
  component: AppLayout,
})

function AppLayout() {
  const session = useQuery(sessionQuery)
  const navigate = useNavigate()
  const queryClient = useQueryClient()

  async function handleLogout() {
    await logout()
    await queryClient.invalidateQueries({ queryKey: sessionQuery.queryKey })
    await navigate({ to: '/templates' })
  }

  if (session.isPending) return null
  if (!session.data?.authenticated) return <LoginView />

  return (
    <AppShell
      nav={NAV}
      brand={{ name: 'email-gateway' }}
      settings={{
        mode: 'menu',
        items: [
          { id: 'logout', label: 'Log out', icon: LogOut, onClick: () => void handleLogout() },
        ],
      }}
    >
      <Outlet />
      <ToastHost />
    </AppShell>
  )
}
