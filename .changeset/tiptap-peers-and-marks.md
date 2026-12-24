---
'@dovetail-ts/tiptap': patch
---

Seven fixes in the comment threads and the Loro binding:

- The mark of a comment stays on its text while the user types. It was wrong until the next
  transaction.
- A thread or a comment of a peer that does not have its fields, or an anchor that is no position,
  no longer stops the editor. `threads.list()` skips the record, or gives null for the position.
- `threads.reply` throws for a thread that is removed or is not in the document, as `resolve` does.
- With Loro, the editor shows the carets of the peers that were there before it.
- With Loro, cursor bytes of a peer that are not valid no longer stop the editor.
- With Loro, a comment on text after a line break marks that text. Its anchor was at the line break.
- With Loro, the position of a thread is null when its block is gone. It was a position of another
  text, or a position after the end.
