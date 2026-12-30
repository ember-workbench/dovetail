// The conformance cases (ADR 0001). Each Dovetail server must pass each case: the Node server
// and the Rails gem (M5). A protocol change needs a new case. The list grows with each
// milestone. The server under test installs the fixture hooks of the README (ADR 0012).
import type { ClientMessage, NotificationResource, ServerMessage } from '@dovetail-ts/protocol'

/** The clients of a case. One connection each. */
export type ClientName = 'a' | 'b'

/** One step of a case, on the connection of `client` (`a` by default). */
export type Step =
  /** Sends a message. */
  | { client?: ClientName; send: ClientMessage }
  /** Sends text that is not a valid message. */
  | { client?: ClientName; sendRaw: string }
  /**
   * Waits for the next message on the connection. It must have the fields of `expect`, and can
   * have more (a server chooses the session id, for example). Nested objects match the same
   * way. Arrays must have the same length.
   */
  | { client?: ClientName; expect: Partial<ServerMessage> & { type: ServerMessage['type'] } }
  /** Closes the connection. */
  | { client?: ClientName; close: true }

export interface ConformanceCase {
  id: string
  title: string
  steps: Step[]
}

const hello = (client: ClientName = 'a', token = 'guest'): Step[] => [
  { client, send: { type: 'hello', versions: [1], token } },
  { client, expect: { type: 'welcome', version: 1 } },
]

const joinRoom = (client: ClientName, room: string, id = `j-${client}`): Step[] => [
  { client, send: { type: 'join', id, room } },
  { client, expect: { type: 'ack', ref: id } },
]

const joined = (client: ClientName, room: string, token?: string): Step[] => [
  ...hello(client, token),
  ...joinRoom(client, room),
]

/** The room of a case. Each case has its own rooms, because the cases share one server. */
const room = (id: string) => `conformance:${id}`

const note = (title: string) => ({
  op: 'upsert' as const,
  document: { data: { type: 'note', id: '1', attributes: { title } } },
})

/** A comment that the fixture `handleWrite` turns into a notification for `notify`. */
const comment = (id: string, notify: string) => ({
  op: 'upsert' as const,
  document: { data: { type: 'comment', id, attributes: { body: 'Hi', notify } } },
})

const notification = (
  id: string,
  readAt: string | null,
  archivedAt: string | null = null,
): NotificationResource => ({
  type: 'notification',
  id,
  attributes: {
    verb: 'commented',
    createdAt: '2026-12-03T10:00:00.000Z',
    readAt,
    seenAt: null,
    archivedAt,
  },
  relationships: {
    actor: { data: { type: 'user', id: 'u1' } },
    target: { data: { type: 'comment', id: id.replace(/^n-/, '') } },
  },
})

/** The cases, as a new list on each call. */
export function conformanceCases(): ConformanceCase[] {
  return [
    {
      id: 'hello-welcome',
      title: 'The server answers hello with welcome and the common version',
      steps: hello(),
    },
    {
      id: 'hello-unsupported-version',
      title: 'The server refuses a hello with no common version',
      steps: [
        { send: { type: 'hello', versions: [99] } },
        { expect: { type: 'error', code: 'unsupported-version' } },
      ],
    },
    {
      id: 'hello-first',
      title: 'The server needs hello before other messages',
      steps: [
        { send: { type: 'ping', id: 'p1' } },
        { expect: { type: 'error', ref: 'p1', code: 'invalid-message' } },
      ],
    },
    {
      id: 'hello-user',
      title: 'The server names the user of the token in welcome',
      steps: [
        { send: { type: 'hello', versions: [1], token: 'u1' } },
        { expect: { type: 'welcome', version: 1, user: { id: 'u1' } } },
      ],
    },
    {
      id: 'auth-reject',
      title: 'The server refuses a token that authenticate refuses',
      steps: [
        { send: { type: 'hello', versions: [1], token: 'bad' } },
        { expect: { type: 'error', code: 'unauthorized' } },
      ],
    },
    {
      id: 'auth-no-token',
      title: 'The server refuses a hello with no token or a blank token, before authenticate',
      steps: [
        { send: { type: 'hello', versions: [1] } },
        { expect: { type: 'error', code: 'unauthorized' } },
        { client: 'b', send: { type: 'hello', versions: [1], token: ' ' } },
        { client: 'b', expect: { type: 'error', code: 'unauthorized' } },
      ],
    },
    {
      id: 'invalid-message',
      title: 'The server answers a message that is not valid with an invalid-message error',
      steps: [
        ...hello(),
        { sendRaw: '{"type":"join","id":"r1"}' },
        { expect: { type: 'error', code: 'invalid-message' } },
      ],
    },
    {
      id: 'parse-name-utf16',
      title: 'The server counts the length of a name in UTF-16 units',
      steps: [
        ...hello(),
        { sendRaw: JSON.stringify({ type: 'join', id: 'j1', room: '\u{1F600}'.repeat(200) }) },
        { expect: { type: 'error', code: 'too-large' } },
      ],
    },
    {
      id: 'parse-impossible-date',
      title: 'The server refuses a notification with an impossible date-time',
      steps: [
        ...joined('a', 'user:u1', 'u1'),
        {
          sendRaw: JSON.stringify({
            type: 'write',
            id: 'w1',
            room: 'user:u1',
            op: {
              op: 'upsert',
              document: {
                data: {
                  type: 'notification',
                  id: 'n1',
                  attributes: { readAt: '2026-99-99T99:99:99Z' },
                },
              },
            },
          }),
        },
        { expect: { type: 'error', code: 'invalid-message' } },
      ],
    },
    {
      id: 'join-ack',
      title: 'The server acks a join',
      steps: joined('a', room('join-ack')),
    },
    {
      id: 'join-forbidden',
      title: 'The server refuses a join that authorize refuses',
      steps: [
        ...hello(),
        { send: { type: 'join', id: 'r1', room: 'conformance:forbidden' } },
        { expect: { type: 'error', ref: 'r1', code: 'forbidden' } },
      ],
    },
    {
      id: 'join-other-user-room',
      title: 'The server refuses a join to the per-user room of another user',
      steps: [
        ...hello('a', 'u1'),
        { send: { type: 'join', id: 'r1', room: 'user:u2' } },
        { expect: { type: 'error', ref: 'r1', code: 'forbidden' } },
      ],
    },
    {
      id: 'leave-ack',
      title: 'The server acks a leave',
      steps: [
        ...joined('a', room('leave-ack')),
        { send: { type: 'leave', id: 'r2', room: room('leave-ack') } },
        { expect: { type: 'ack', ref: 'r2' } },
      ],
    },
    {
      id: 'leave-not-joined',
      title: 'The server acks a leave of a room that was never joined or whose join it refused',
      steps: [
        ...hello(),
        { send: { type: 'join', id: 'j1', room: 'conformance:forbidden' } },
        { expect: { type: 'error', ref: 'j1', code: 'forbidden' } },
        { send: { type: 'leave', id: 'l1', room: 'conformance:forbidden' } },
        { expect: { type: 'ack', ref: 'l1' } },
        { send: { type: 'leave', id: 'l2', room: room('leave-not-joined') } },
        { expect: { type: 'ack', ref: 'l2' } },
      ],
    },
    {
      id: 'ping-pong',
      title: 'The server answers ping with pong',
      steps: [
        ...hello(),
        { send: { type: 'ping', id: 'p1' } },
        { expect: { type: 'pong', ref: 'p1' } },
      ],
    },
    {
      id: 'write-not-joined',
      title: 'The server refuses a write to a room that the client did not join',
      steps: [
        ...hello(),
        {
          send: {
            type: 'write',
            id: 'w1',
            room: room('write-not-joined'),
            op: { op: 'delete', ref: { type: 'note', id: '1' } },
          },
        },
        { expect: { type: 'error', ref: 'w1', code: 'not-joined' } },
      ],
    },
    {
      id: 'write-ack-feed',
      title: 'The server acks a write with the server document, and feeds it to the other members',
      steps: [
        ...joined('a', room('write-ack-feed'), 'u1'),
        ...joined('b', room('write-ack-feed')),
        { send: { type: 'write', id: 'w1', room: room('write-ack-feed'), op: note('Plan') } },
        {
          expect: {
            type: 'ack',
            ref: 'w1',
            document: { data: { type: 'note', id: '1', attributes: { editedBy: 'u1' } } },
          },
        },
        {
          client: 'b',
          expect: {
            type: 'feed',
            room: room('write-ack-feed'),
            ops: [
              {
                op: 'upsert',
                document: { data: { type: 'note', id: '1', attributes: { title: 'Plan' } } },
              },
            ],
          },
        },
      ],
    },
    {
      id: 'join-reset',
      title: 'The server answers a join with reset when it cannot replay the feed after since',
      steps: [
        ...joined('a', room('join-reset')),
        { send: { type: 'write', id: 'w1', room: room('join-reset'), op: note('Plan') } },
        { expect: { type: 'ack', ref: 'w1' } },
        ...hello('b'),
        {
          client: 'b',
          send: { type: 'join', id: 'j1', room: room('join-reset'), since: 'c99999999999999999' },
        },
        { client: 'b', expect: { type: 'ack', ref: 'j1', reset: true } },
        { client: 'b', send: { type: 'ping', id: 'p1' } },
        { client: 'b', expect: { type: 'pong', ref: 'p1' } },
      ],
    },
    {
      id: 'write-reject',
      title: 'The server sends the reject of handleWrite, with the status and the errors',
      steps: [
        ...joined('a', room('write-reject')),
        { send: { type: 'write', id: 'w1', room: room('write-reject'), op: note('') } },
        {
          expect: {
            type: 'reject',
            ref: 'w1',
            status: 422,
            errors: [{ status: '422', source: { pointer: '/data/attributes/title' } }],
          },
        },
      ],
    },
    {
      id: 'write-delete-feed',
      title: 'The server feeds an acked delete to the other members',
      steps: [
        ...joined('a', room('write-delete-feed')),
        ...joined('b', room('write-delete-feed')),
        {
          send: {
            type: 'write',
            id: 'w1',
            room: room('write-delete-feed'),
            op: { op: 'delete', ref: { type: 'note', id: '2' } },
          },
        },
        { expect: { type: 'ack', ref: 'w1' } },
        {
          client: 'b',
          expect: {
            type: 'feed',
            room: room('write-delete-feed'),
            ops: [{ op: 'delete', ref: { type: 'note', id: '2' } }],
          },
        },
      ],
    },
    {
      id: 'write-notification-shared-room',
      title: 'The server refuses a notification in a write to a room that is not a per-user room',
      steps: [
        ...joined('a', room('write-notification-shared-room')),
        {
          send: {
            type: 'write',
            id: 'w1',
            room: room('write-notification-shared-room'),
            op: { op: 'upsert', document: { data: notification('n-fake', null) } },
          },
        },
        { expect: { type: 'reject', ref: 'w1', status: 403 } },
      ],
    },
    {
      id: 'doc-update-relay',
      title: 'The server relays a doc update to the other members of the room',
      steps: [
        ...joined('a', room('doc-update-relay')),
        ...joined('b', room('doc-update-relay')),
        {
          client: 'a',
          send: { type: 'doc-update', room: room('doc-update-relay'), doc: 'body', update: 'AAEC' },
        },
        {
          client: 'b',
          expect: {
            type: 'doc-update',
            room: room('doc-update-relay'),
            doc: 'body',
            update: 'AAEC',
          },
        },
      ],
    },
    {
      id: 'doc-update-read-only',
      title: 'The server refuses a doc update without the write right, and does not store it',
      steps: [
        ...joined('a', 'conformance:read-only'),
        {
          send: {
            type: 'doc-update',
            room: 'conformance:read-only',
            doc: 'doc-update-read-only',
            update: 'AAEC',
          },
        },
        {
          expect: {
            type: 'error',
            code: 'forbidden',
            room: 'conformance:read-only',
            doc: 'doc-update-read-only',
          },
        },
        {
          send: {
            type: 'doc-sync',
            room: 'conformance:read-only',
            doc: 'doc-update-read-only',
            step: 2,
            update: 'AAED',
          },
        },
        {
          expect: {
            type: 'error',
            code: 'forbidden',
            room: 'conformance:read-only',
            doc: 'doc-update-read-only',
          },
        },
        {
          send: {
            type: 'doc-sync',
            room: 'conformance:read-only',
            doc: 'doc-update-read-only',
            step: 1,
            stateVector: 'AA==',
          },
        },
        { expect: { type: 'doc-sync', doc: 'doc-update-read-only', step: 2, update: '' } },
      ],
    },
    {
      id: 'doc-sync-empty',
      title: 'The server answers step 1 of a document with no updates with an empty step 2',
      steps: [
        ...joined('a', room('doc-sync-empty')),
        {
          send: {
            type: 'doc-sync',
            room: room('doc-sync-empty'),
            doc: 'body',
            step: 1,
            stateVector: 'AA==',
          },
        },
        {
          expect: {
            type: 'doc-sync',
            room: room('doc-sync-empty'),
            doc: 'body',
            step: 2,
            update: '',
          },
        },
      ],
    },
    {
      id: 'doc-sync-stored',
      title: 'The server answers step 1 with the updates that it stored',
      steps: [
        ...joined('a', room('doc-sync-stored')),
        {
          send: { type: 'doc-update', room: room('doc-sync-stored'), doc: 'body', update: 'AAEC' },
        },
        {
          send: {
            type: 'doc-sync',
            room: room('doc-sync-stored'),
            doc: 'body',
            step: 1,
            stateVector: 'AA==',
          },
        },
        { expect: { type: 'doc-sync', doc: 'body', step: 2, update: 'AAEC' } },
      ],
    },
    {
      id: 'doc-sync-step-2-relay',
      title: 'The server stores a step 2 of a client and relays it as a doc update',
      steps: [
        ...joined('a', room('doc-sync-step-2-relay')),
        ...joined('b', room('doc-sync-step-2-relay')),
        {
          send: {
            type: 'doc-sync',
            room: room('doc-sync-step-2-relay'),
            doc: 'body',
            step: 2,
            update: 'AAED',
          },
        },
        { client: 'b', expect: { type: 'doc-update', doc: 'body', update: 'AAED' } },
      ],
    },
    {
      id: 'awareness-relay',
      title: 'The server relays awareness to the other members of the room, with the client id',
      steps: [
        ...joined('a', room('awareness-relay')),
        ...joined('b', room('awareness-relay')),
        {
          client: 'a',
          send: { type: 'awareness', room: room('awareness-relay'), state: { typing: true } },
        },
        {
          client: 'b',
          expect: { type: 'awareness', room: room('awareness-relay'), state: { typing: true } },
        },
      ],
    },
    {
      id: 'awareness-user-id',
      title: 'The server sets state.user.id of an awareness state to the user of the session',
      steps: [
        ...joined('a', room('awareness-user-id'), 'u1'),
        ...joined('b', room('awareness-user-id'), 'u2'),
        {
          send: {
            type: 'awareness',
            room: room('awareness-user-id'),
            state: { user: { id: 'u2', name: 'Not me' } },
          },
        },
        {
          client: 'b',
          expect: { type: 'awareness', state: { user: { id: 'u1', name: 'Not me' } } },
        },
      ],
    },
    {
      id: 'awareness-not-joined',
      title: 'The server refuses awareness for a room that the client did not join',
      steps: [
        ...hello(),
        { send: { type: 'awareness', room: room('awareness-not-joined'), state: {} } },
        { expect: { type: 'error', code: 'not-joined' } },
      ],
    },
    {
      id: 'awareness-leave',
      title: 'The server removes the awareness state of a client that leaves',
      steps: [
        ...joined('a', room('awareness-leave')),
        ...joined('b', room('awareness-leave')),
        { send: { type: 'awareness', room: room('awareness-leave'), state: { typing: true } } },
        { client: 'b', expect: { type: 'awareness', state: { typing: true } } },
        { send: { type: 'leave', id: 'l1', room: room('awareness-leave') } },
        { expect: { type: 'ack', ref: 'l1' } },
        {
          client: 'b',
          expect: { type: 'awareness', room: room('awareness-leave'), state: null },
        },
      ],
    },
    {
      id: 'awareness-close',
      title: 'The server removes the awareness state of a client that disconnects',
      steps: [
        ...joined('a', room('awareness-close')),
        ...joined('b', room('awareness-close')),
        { send: { type: 'awareness', room: room('awareness-close'), state: { typing: true } } },
        { client: 'b', expect: { type: 'awareness', state: { typing: true } } },
        { close: true },
        {
          client: 'b',
          expect: { type: 'awareness', room: room('awareness-close'), state: null },
        },
      ],
    },
    {
      id: 'notify',
      title: 'The server sends a notification on the per-user room of the user',
      steps: [
        ...joined('b', 'user:u2', 'u2'),
        ...joined('a', room('notify'), 'u1'),
        { send: { type: 'write', id: 'w1', room: room('notify'), op: comment('c-notify', 'u2') } },
        { expect: { type: 'ack', ref: 'w1' } },
        {
          client: 'b',
          expect: {
            type: 'feed',
            room: 'user:u2',
            ops: [
              {
                op: 'upsert',
                document: {
                  data: {
                    type: 'notification',
                    id: 'n-c-notify',
                    attributes: { verb: 'commented', readAt: null, seenAt: null },
                    relationships: {
                      actor: { data: { type: 'user', id: 'u1' } },
                      target: { data: { type: 'comment', id: 'c-notify' } },
                    },
                  },
                },
              },
            ],
          },
        },
      ],
    },
    {
      id: 'notification-mark-read',
      title: 'The server marks a notification as read on a write to the per-user room',
      steps: [
        ...joined('b', 'user:u2', 'u2'),
        ...joined('a', room('notification-mark-read'), 'u1'),
        {
          send: {
            type: 'write',
            id: 'w1',
            room: room('notification-mark-read'),
            op: comment('c-read', 'u2'),
          },
        },
        { expect: { type: 'ack', ref: 'w1' } },
        { client: 'b', expect: { type: 'feed', room: 'user:u2' } },
        {
          client: 'b',
          send: {
            type: 'write',
            id: 'w2',
            room: 'user:u2',
            op: {
              op: 'upsert',
              document: { data: notification('n-c-read', '2026-12-03T11:00:00.000Z') },
            },
          },
        },
        {
          client: 'b',
          expect: {
            type: 'ack',
            ref: 'w2',
            document: {
              data: {
                type: 'notification',
                id: 'n-c-read',
                attributes: { readAt: '2026-12-03T11:00:00.000Z' },
              },
            },
          },
        },
      ],
    },
    {
      id: 'notification-write-keeps-times',
      title: 'A notification write sets a time only when it has no value',
      steps: [
        ...joined('b', 'user:u2', 'u2'),
        ...joined('a', room('notification-write-keeps-times'), 'u1'),
        {
          send: {
            type: 'write',
            id: 'w1',
            room: room('notification-write-keeps-times'),
            op: comment('c-keep', 'u2'),
          },
        },
        { expect: { type: 'ack', ref: 'w1' } },
        { client: 'b', expect: { type: 'feed', room: 'user:u2' } },
        {
          client: 'b',
          send: {
            type: 'write',
            id: 'w2',
            room: 'user:u2',
            op: {
              op: 'upsert',
              document: { data: notification('n-c-keep', null, '2026-12-03T11:00:00.000Z') },
            },
          },
        },
        { client: 'b', expect: { type: 'ack', ref: 'w2' } },
        {
          client: 'b',
          send: {
            type: 'write',
            id: 'w3',
            room: 'user:u2',
            op: {
              op: 'upsert',
              document: { data: notification('n-c-keep', '2026-12-03T12:00:00.000Z', null) },
            },
          },
        },
        {
          client: 'b',
          expect: {
            type: 'ack',
            ref: 'w3',
            document: {
              data: {
                type: 'notification',
                id: 'n-c-keep',
                attributes: {
                  readAt: '2026-12-03T12:00:00.000Z',
                  archivedAt: '2026-12-03T11:00:00.000Z',
                },
              },
            },
          },
        },
      ],
    },
    {
      id: 'notification-write-partial',
      title: 'A notification write to the per-user room can send only the times that change',
      steps: [
        ...joined('b', 'user:u2', 'u2'),
        ...joined('a', room('notification-write-partial'), 'u1'),
        {
          send: {
            type: 'write',
            id: 'w1',
            room: room('notification-write-partial'),
            op: comment('c-partial', 'u2'),
          },
        },
        { expect: { type: 'ack', ref: 'w1' } },
        { client: 'b', expect: { type: 'feed', room: 'user:u2' } },
        {
          client: 'b',
          send: {
            type: 'write',
            id: 'w2',
            room: 'user:u2',
            op: {
              op: 'upsert',
              document: {
                data: {
                  type: 'notification',
                  id: 'n-c-partial',
                  attributes: { seenAt: '2026-12-03T11:00:00.000Z' },
                },
              },
            },
          },
        },
        {
          client: 'b',
          expect: {
            type: 'ack',
            ref: 'w2',
            document: {
              data: {
                type: 'notification',
                id: 'n-c-partial',
                attributes: { verb: 'commented', seenAt: '2026-12-03T11:00:00.000Z', readAt: null },
              },
            },
          },
        },
      ],
    },
  ]
}
