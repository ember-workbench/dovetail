// The page is dark, so each live demo in its frame (the same origin) gets the dark theme too.
for (const frame of document.querySelectorAll('iframe[data-site-demo]')) {
  const dark = () => {
    try {
      frame.contentDocument?.documentElement?.classList.add('dark')
      frame.contentDocument?.documentElement?.classList.remove('light')
    } catch {
      // The frame is of another origin: it keeps the scheme of the system.
    }
  }
  dark()
  frame.addEventListener('load', dark)
}
