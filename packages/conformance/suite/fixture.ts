// The fixture hooks of the conformance contract (README.md), for the Node server. The Rails
// dummy app (ruby/dovetail-rails/conformance/server.rb) installs the same hooks.
import { createDovetailServer } from '../../server/src/index.ts'
import type { DovetailServer, WriteResult } from '../../server/src/index.ts'
import { FIXTURE_ICE_SERVERS } from '../src/index.ts'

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
      if (data.attributes?.['title'] === '') {
        return {
          ok: false,
          status: 422,
          errors: [
            { status: '422', title: 'Invalid', source: { pointer: '/data/attributes/title' } },
          ],
        }
      }
      const notify = data.attributes?.['notify']
      if (data.type === 'comment' && typeof notify === 'string') {
        await server.notify(notify, {
          id: `n-${data.id}`,
          verb: 'commented',
          actor: { type: 'user', id: user?.id ?? 'guest' },
          target: { type: 'comment', id: data.id },
        })
        return { ok: true }
      }
      const attributes = { ...data.attributes, editedBy: user?.id ?? 'guest' }
      return { ok: true, document: { data: { ...data, attributes } } }
    },
  })
  return server
}
