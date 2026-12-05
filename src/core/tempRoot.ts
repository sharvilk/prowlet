// Whether an existing shared temp folder can be trusted to hold review workspaces. Another user, or
// a pull request's earlier run, could have made it, or left a link in its place.

/** What `lstat` says about the folder; `uid` is its owner and `mode` its permission bits. */
export type RootStat = { isDirectory: boolean; isSymbolicLink: boolean; uid: number; mode: number }

/** Why the folder is not acceptable, or `undefined` when it is a private folder of the current user. */
export function rejectTempRoot(stat: RootStat, currentUid: number | undefined): string | undefined {
  if (stat.isSymbolicLink) return 'the workspace root is a symbolic link'
  if (!stat.isDirectory) return 'the workspace root is not a folder'
  if (currentUid !== undefined && stat.uid !== currentUid)
    return 'the workspace root belongs to another user'
  if ((stat.mode & 0o077) !== 0) return 'the workspace root is open to other users'
  return undefined
}
