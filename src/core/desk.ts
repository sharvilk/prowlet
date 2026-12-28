// One holder at a time, served in the order they asked. A release said twice counts once.

export type Release = () => void

export type Desk = { take(): Promise<Release> }

export function createDesk(): Desk {
  let free: Promise<void> = Promise.resolve()
  return {
    take() {
      let release!: Release
      const released = new Promise<void>((resolve) => void (release = resolve))
      const turn = free
      free = turn.then(() => released)
      return turn.then(() => release)
    },
  }
}
