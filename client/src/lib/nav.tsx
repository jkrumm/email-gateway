import { linkOptions } from '@tanstack/react-router'
import { defineNav } from 'basalt-ui/router'
import { FileText, ShieldCheck } from 'lucide-react'

// The destinations, declared once at module scope: the rail, the phone bar and the breadcrumb read it.
export const NAV = defineNav({
  sections: [
    {
      id: 'send',
      label: 'Send',
      items: [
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
      ],
    },
  ],
})
