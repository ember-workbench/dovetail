// The fixture hooks of the conformance contract (README.md), for the Node server. The Rails
// dummy app (ruby/dovetail-rails/conformance/server.rb) installs the same hooks.
import { createDovetailServer } from '../../server/src/index.ts'
import type { DovetailServer, WriteResult } from '../../server/src/index.ts'
import type { Resource } from '../../protocol/src/index.ts'
import { FIXTURE_ICE_SERVERS } from '../src/index.ts'

const NO_TITLE: WriteResult = {
  ok: false,
  status: 422,
  errors: [{ status: '422', title: 'Invalid', source: { pointer: '/data/attributes/title' } }],
}

/** The user that a comment with `notify` notifies. */
function notifiedBy(data: Resource): string | undefined {
  const notify = data.attributes?.['notify']
  return data.type === 'comment' && typeof notify === 'string' ? notify : undefined
}

/** A write of one record by the user `userId`. */
async function writeRecord(
  server: DovetailServer,
  userId: string,
  data: Resource,
): Promise<WriteResult> {
  if (data.attributes?.['title'] === '') return NO_TITLE
  const notified = notifiedBy(data)
  if (notified === undefined) {
    const attributes = { ...data.attributes, editedBy: userId }
    return { ok: true, document: { data: { ...data, attributes } } }
  }
  await server.notify(notified, {
    id: `n-${data.id}`,
    verb: 'commented',
    actor: { type: 'user', id: userId },
    target: { type: 'comment', id: data.id },
  })
  return { ok: true }
}

export function fixtureServer(): DovetailServer {
  const server: DovetailServer = createDovetailServer({
    authenticate: token => (token === 'bad' ? null : { id: token ?? 'anonymous' }),
    authorize: (_user, room, action) =>
      room !== 'conformance:forbidden' && !(room === 'conformance:read-only' && action === 'write'),
    // The signal cases (ADR 0033). The Rails fixture does not turn signals on yet.
    signals: (_user, room) => room !== 'conformance:signal-forbidden',
    iceServers: () => FIXTURE_ICE_SERVERS,
    async handleWrite({ user, op }): Promise<WriteResult> {
      if (op.op === 'delete') return { ok: true }
      const data = op.document.data
      if (data === null || Array.isArray(data)) return { ok: true }
      return writeRecord(server, user?.id ?? 'guest', data)
    },
  })
  return server
}
