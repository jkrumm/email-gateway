import { linkOptions } from '@tanstack/react-router'
import { defineNav } from 'basalt-ui/router'
import { Eraser, FileText, Inbox, MessagesSquare, ServerCog, ShieldCheck } from 'lucide-react'

// The destinations, declared once at module scope: the rail, the phone bar and the breadcrumb read it.
export const NAV = defineNav({
  sections: [
    {
      id: 'mail',
      label: 'Mail',
      items: [
        {
          id: 'topics',
          label: 'Topics',
          icon: MessagesSquare,
          link: linkOptions({ to: '/topics' }),
        },
        { id: 'inbox', label: 'Inbox', icon: Inbox, link: linkOptions({ to: '/inbox' }) },
        {
          id: 'templates',
          label: 'Templates',
          icon: FileText,
          link: linkOptions({ to: '/templates' }),
        },
        {
          id: 'submissions',
          label: 'Submissions',
          icon: ShieldCheck,
          link: linkOptions({ to: '/submissions' }),
        },
        { id: 'cleanup', label: 'Cleanup', icon: Eraser, link: linkOptions({ to: '/cleanup' }) },
        {
          id: 'accounts',
          label: 'Accounts',
          icon: ServerCog,
          link: linkOptions({ to: '/accounts' }),
        },
      ],
    },
  ],
})
