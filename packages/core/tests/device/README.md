# The file outbox on a real device

This page checks the file outbox (ADR 0044) in Safari on an iPhone: the outbox stores a video of
200 MB, and the page reads it back after a reload. The gate does not run it, and the site does not
have it.

1. On a computer, in the root of the repository, run:

   ```bash
   volta run --node 24.11.1 pnpm install
   volta run --node 24.11.1 pnpm exec vite packages/core/tests/device --host
   ```

2. Connect the iPhone to the same Wi-Fi network. In Safari, open the `Network` address that the
   command shows, for example `http://192.168.1.20:5173/`.
3. Do the steps on the page. The result must be `PASS`.

The page works with no HTTPS. There, Safari has no Web Locks and no storage estimate, so use one
tab. For a check with HTTPS, put a tunnel in front of the address.

The sender of the page is a fake. No data leaves the device.
