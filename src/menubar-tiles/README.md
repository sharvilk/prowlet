# src/menubar-tiles: the owl pictures of the menu bar

PRowlet's own artwork for the macOS menu bar: the geometric-face owl in green on a black rounded tile, one picture per
state, as PNGs. They are copied into the built package (`dist/menubar-tiles`, by `scripts/copy-window.mjs`) and, by
`prowlet menubar install`, into the applet's resources, where the applet picks the picture for the state it is told.

```text
 <state>-<pixels>.png      state: idle, needs, needs-1 ... needs-9, needs-9plus, reviewing, paused, problem
                           pixels: 16, 18, 22 (1x) and 32, 36, 44 (2x) for 16, 18 and 22 points
```

| State | Silhouette (never colour or motion alone) |
| --- | --- |
| `idle` | the face, nothing waiting |
| `needs` | a round bite with a dot: something waits for you (the count is written beside it as text) |
| `needs-1` to `needs-9`, `needs-9plus` | the count drawn in a green disc, for places that cannot write text beside the icon |
| `reviewing` | narrowed eyes |
| `paused` | closed eyes |
| `problem` | X eyes |

The picture is chosen by `core/menubar-model.ts` (the states are `ICON_STATES`); the applet loads the 36-pixel file at
18 points, so it is sharp on a Retina bar.

**Which of the 90 macOS loads today: five.** The macOS applet writes the count as text beside the plain `needs` tile and
draws every picture from its 36-pixel file, so it loads `idle-36`, `needs-36`, `reviewing-36`, `paused-36` and
`problem-36`. The other 85 are reserved for the Windows and Linux trays to come: those cannot write text beside an icon, so
they will use the `needs-1` to `needs-9plus` tiles that draw the count in, and the sizes a tray icon is drawn at (16, 18
and 22 pixels, and twice that on a high-density screen). They ship now so the package gate, which allows exactly these 90
names and no other binary file, does not change when those trays arrive. Every picture is as wide and as high as the
number in its name (a test reads each file's header). The tiles carry their own contrast, so macOS does not tint them (they are not
template images). They are PRowlet's own brand artwork; nothing here is a stock icon.
