// The PATH a child program gets. A program is looked up in PATH by the child's own environment, and
// an empty entry or a relative one (`.`, `bin`) means "the current folder": for a program started
// in a checked-out pull request that is the pull request's own files. Only absolute entries stay.

/** `path` without its empty and relative entries, in the original order; empty when none is left. */
export function cleanPath(path: string): string {
  return path
    .split(':')
    .filter((entry) => entry.startsWith('/'))
    .join(':')
}

/** The absolute entries of a PATH value, in order. */
export function pathEntries(path: string): string[] {
  const cleaned = cleanPath(path)
  return cleaned === '' ? [] : cleaned.split(':')
}

/** Whether a path from `relative` points outside its folder. A name that only begins with two dots is inside. */
export const leavesFolder = (rel: string): boolean => rel === '..' || rel.startsWith('../')
