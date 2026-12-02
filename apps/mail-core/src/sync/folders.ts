import type { FolderInfo } from './imap.ts'

/**
 * Which folders a sync reads.
 *   proton: every selectable folder Bridge lists, Labels/* included (a label is membership of the same message), but
 *           not All Mail and Starred: both repeat messages that live in a folder and carry no membership of their own.
 *   gmail:  All Mail (every message once, X-GM-LABELS carries the membership), Spam and Trash (outside All Mail).
 *           Found by special-use, since the paths are localized.
 */
export function selectFolders(
  provider: 'proton' | 'gmail',
  listed: readonly FolderInfo[],
): FolderInfo[] {
  const selectable = listed.filter((folder) => !folder.noSelect)
  if (provider === 'gmail') {
    const wanted = new Set(['\\All', '\\Junk', '\\Trash'])
    const picked = selectable.filter((folder) => folder.specialUse && wanted.has(folder.specialUse))
    if (!picked.some((folder) => folder.specialUse === '\\All')) {
      throw new Error('gmail lists no \\All mailbox')
    }
    return picked
  }
  return selectable
    .filter((folder) => {
      if (folder.specialUse === '\\All' || folder.specialUse === '\\Flagged') return false
      const name = folder.path.toLowerCase()
      return (
        name !== 'all mail' &&
        name !== 'starred' &&
        folder.path !== 'Folders' &&
        folder.path !== 'Labels'
      )
    })
    .toSorted(
      (a, b) =>
        Number(b.path === 'INBOX') - Number(a.path === 'INBOX') || a.path.localeCompare(b.path),
    )
}
