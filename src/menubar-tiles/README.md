# src/menubar-tiles: the owl pictures of the menu bar

PRowlet's own artwork for the macOS menu bar: one owl per state, a sticker with a black outline and nothing behind it, as
PNGs. They are copied into the built package (`dist/menubar-tiles`, by `scripts/copy-window.mjs`) and, by
`prowlet menubar install`, into the applet's resources, where the applet picks the pictures of the state it is told.

```text
 <state>-<pixels>.png      state: idle, needs, reviewing, needs-reviewing, waiting, retrying, quiet, approved, paused,
                                  problem
                           pixels: 20 and 40, for 20 points at one and two pixels a point
```

| State | What it looks like | What it means | What the owner has to do |
| --- | --- | --- | --- |
| `idle` | green owl, eyes open | nothing waits, nothing runs | nothing |
| `needs` | the same eyes, the head tilted | one or more pull requests wait for him; the number stands beside the owl | look |
| `reviewing` | eyes on its work | a review runs | nothing |
| `needs-reviewing` | the eyes of reviewing, the head tilted | both at once, with the number | look |
| `waiting` | grey, one eye open | the Claude usage limit is reached; it goes on by itself | nothing |
| `retrying` | eyes looking aside | GitHub or Claude does not answer or slows PRowlet down; it tries again by itself | nothing |
| `quiet` | green, asleep under a moon | the quiet hours, in which it starts no review | nothing |
| `approved` | happy eyes | PRowlet approved a pull request less than a minute ago | nothing |
| `paused` | grey, eyes closed | the owner paused it, or PRowlet paused itself because the usage limit kept coming back | resume it |
| `problem` | rose, crossed eyes | it does not run, Claude is off for the account, reviews keep failing, or the GitHub sign-in ended | fix it; the menu says what |

**Colour says how much it matters, the eyes say what it is.** Green: all is well, even when something waits. Grey: no
reviews run now. Rose: only the owner can fix it. The eyes or the tilt differ in every state, so the colour is never the
only sign.

**When two are true**, `core/menubar-model.ts` shows the first of: problem; paused; waiting; needs (with or without a
review); approved; reviewing; retrying; quiet; idle.

**How they are drawn.** Every picture is the same canvas at the same scale, so the owl never changes size, tilted or not.
One picture serves a light menu bar and a dark one: the black outline gives the owl its edge on a light bar. The pictures
are not template images, so macOS does not recolour them. Each is as wide and as high as the number in its name, and is a
plain PNG with no text chunk (tests read the headers, and the package gate allows exactly these twenty names and no other
binary file here). They are PRowlet's own brand artwork; nothing here is a stock icon.
