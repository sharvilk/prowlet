import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Makes PRowlet's state folder its owner's only, and says whether it changed anything. Only the folder PRowlet makes
 * for itself, `<home>/.prowlet`: a `PROWLET_HOME` somewhere else may be a folder that also serves something else.
 * A link, a folder another user owns and anything that cannot be opened are left as they are. The folder is judged
 * and changed through one handle, so it cannot be swapped for a link in between.
 */
export async function tightenStateFolder(
  folder: string,
  home: string,
  uid: number | undefined = process.getuid?.(),
): Promise<boolean> {
  if (uid === undefined || folder !== join(home, '.prowlet')) return false
  try {
    const handle = await open(
      folder,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY,
    )
    try {
      const info = await handle.stat()
      if (info.uid !== uid || (info.mode & 0o077) === 0) return false
      await handle.chmod(0o700)
      return true
    } finally {
      await handle.close()
    }
  } catch {
    return false
  }
}
