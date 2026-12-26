// The version history of one document, with previews and restores in the editor.
import type { JSONContent } from '@tiptap/core'
import { CapabilityError, requireCapability } from '@dovetail-ts/crdt'
import type { Dovetail } from './index'
import type { ThreadHost } from './threads'

/** The meta of the transaction of a restore. */
export const RESTORE = 'dovetail:restore'

/** What the versions need of the Dovetail features of their editor. */
export interface VersionHost extends Pick<
  ThreadHost,
  'handle' | 'binding' | 'user' | 'emit' | 'attached'
> {
  /** The root type of the content. */
  field: string
}

/** Makes the versions of `host.handle`. */
export function createVersions(host: VersionHost): Dovetail['versions'] {
  const { handle, binding, user, field, emit, attached } = host

  function versions() {
    requireCapability(handle.engine, 'history')
    if (!handle.versions) throw new CapabilityError(handle.engine.name, 'history')
    return handle.versions
  }

  function preview(id: string): JSONContent {
    const version = versions().open(id)
    try {
      return binding.content(version, field, attached().schema)
    } finally {
      version.destroy()
    }
  }

  function restore(id: string): void {
    const content = preview(id)
    attached()
      .chain()
      .command(({ tr }) => {
        tr.setMeta(RESTORE, true)
        return true
      })
      .setContent(content)
      .run()
    emit('restored', { versionId: id })
  }

  return {
    list: () => versions().list(),
    create: name => versions().create({ name, by: user.id }),
    preview,
    restore,
    subscribe: listener => versions().onChange(listener),
  }
}
