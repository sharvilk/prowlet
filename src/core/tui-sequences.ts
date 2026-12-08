// The terminal control sequences the full-screen UI writes. They are PRowlet's own fixed strings; nothing from a
// pull request is ever put in one.

const ESC = '\u001b'

/** Switch to the alternate screen and hide the cursor. */
export const ENTER_SCREEN = `${ESC}[?1049h${ESC}[?25l`

/** Reset colours, show the cursor and return to the normal screen: undoes `ENTER_SCREEN` and any colours. */
export const LEAVE_SCREEN = `${ESC}[0m${ESC}[?25h${ESC}[?1049l`

/** Move to the top left; each line then ends by erasing to its end, and the frame ends by erasing below. */
export const HOME = `${ESC}[H`
export const ERASE_LINE_END = `${ESC}[K`
