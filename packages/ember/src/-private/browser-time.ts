/** The text of a time when the app gives no `@formatTime`: the date and time in the locale of the browser. */
export const browserTime = (iso: string): string =>
  new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(iso),
  )
