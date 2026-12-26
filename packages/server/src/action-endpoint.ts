// The HTTP endpoint of the server modules: a `POST` with a JSON body that names an action, and
// the token of the user. Each module gives its actions and its own work. It has no Node code.
import type { ResourceIdentifier } from '@dovetail-ts/protocol'
import type { User } from './options'

const JSON_API = { 'content-type': 'application/vnd.api+json' }
const TITLES: Record<number, string> = {
  400: 'Bad request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not found',
  405: 'Method not allowed',
  413: 'Content too large',
}

export const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: JSON_API })
export const refuse = (status: number, title = TITLES[status]) =>
  answer(status, { errors: [{ status: String(status), title }] })

/** A request that passed the checks: its user, its action and the fields of its body. */
export interface ActionRequest<U extends User, A extends string> {
  user: U
  action: A
  fields: Record<string, unknown>
}

export interface ActionEndpointOptions<A extends string> {
  actions: readonly A[]
  /** The longest body, in the unit of `read`. */
  most: number
  /** Gives the body, or null when it is too long. Default: `most` counts the characters. */
  read?: (request: Request, most: number) => Promise<string | null>
  /** The error that the work throws to refuse a request. Its message goes into the answer. */
  refusal?: abstract new (...args: never[]) => Error & { status: number }
}

async function readText(request: Request, most: number): Promise<string | null> {
  const text = await request.text()
  return text.length > most ? null : text
}

function tokenOf(request: Request): string | undefined {
  const header = request.headers.get('authorization') ?? ''
  return header.startsWith('Bearer ') ? header.slice(7) : undefined
}

function fieldsOf(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null ? { ...parsed } : {}
  } catch {
    return {}
  }
}

/** Makes the `fetch` of a module. `run` gets only a request with a user and a known action. */
export function actionEndpoint<U extends User, A extends string>(
  server: { authenticate(token: string | undefined): Promise<U | null> },
  { actions, most, read = readText, refusal }: ActionEndpointOptions<A>,
  run: (request: ActionRequest<U, A>) => Promise<Response>,
): (request: Request) => Promise<Response> {
  return async request => {
    if (request.method !== 'POST') return refuse(405)
    const user = await server.authenticate(tokenOf(request))
    if (!user) return refuse(401)
    const text = await read(request, most)
    if (text === null) return refuse(413)
    const fields = fieldsOf(text)
    const action = actions.find(known => known === fields['action'])
    if (action === undefined) return refuse(400)
    return run({ user, action, fields }).catch((error: unknown) => {
      if (refusal && error instanceof refusal) return refuse(error.status, error.message)
      throw error
    })
  }
}

const isName = (value: unknown): value is string => typeof value === 'string' && value !== ''

/** The record of a request body, when it is valid. A type has no colon, so its room is clear. */
export function targetOf(value: unknown): ResourceIdentifier | null {
  if (typeof value !== 'object' || value === null) return null
  const { type, id } = value as { type?: unknown; id?: unknown }
  if (!isName(type) || !isName(id)) return null
  return type.includes(':') || type.length + id.length > 512 ? null : { type, id }
}

/** The record of a room `<prefix>:<type>:<id>`, or null for another room. */
export function targetOfRoom(prefix: string, room: string): ResourceIdentifier | null {
  if (!room.startsWith(`${prefix}:`)) return null
  const match = /^([^:]+):(.+)$/s.exec(room.slice(prefix.length + 1))
  return match ? { type: match[1]!, id: match[2]! } : null
}
