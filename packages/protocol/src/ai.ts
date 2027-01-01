// The `ai-response` resource: the text that a model writes, as it comes. A server sends it
// through the store feed, so it needs no new message and works on each transport. To keep the
// messages small, the server sends only the new text (`delta`) while the model writes, and the
// whole text (`text`) at the start, at the end and to a member that joins later.
import type { JsonValue, Resource, ResourceIdentifier } from './messages'

export const AI_RESPONSE_TYPE = 'ai-response'

export const AI_RESPONSE_STATES = ['streaming', 'done', 'failed', 'cancelled'] as const
export type AiResponseState = (typeof AI_RESPONSE_STATES)[number]

/** What a client asks: stop the model. */
export const AI_RESPONSE_ACTIONS = ['cancel'] as const
export type AiResponseAction = (typeof AI_RESPONSE_ACTIONS)[number]

/** The tokens of a response, as the provider counts them. */
export type AiUsage = { inputTokens: number | null; outputTokens: number | null }

export type AiResponseAttributes = {
  state: AiResponseState
  /** The number of this message of the response: 0 at the start, and one more for each message. */
  seq: number
  /** The whole text until now. Null in a message that has only the new text. */
  text: string | null
  /** The text that is new since the message with `seq - 1`. Null in a message with `text`. */
  delta: string | null
  /** The model that writes, as the app names it. */
  model: string | null
  /** An ISO 8601 date-time. */
  startedAt: string
  finishedAt: string | null
  /** The message of the error of a failed response. */
  error: string | null
  /** Why the model stopped, as the provider says it. */
  stopReason: string | null
  usage: AiUsage | null
  /** Data of the app, as the id of a conversation. Each member of the room reads it. */
  metadata: { [key: string]: JsonValue }
  /** The W3C trace context of the code that asked for the response. */
  traceparent: string | null
}

export interface AiResponseResource extends Resource {
  type: typeof AI_RESPONSE_TYPE
  id: string
  attributes: AiResponseAttributes
  relationships: {
    /** The user that asked. Null when the app did not say. */
    requester: { data: ResourceIdentifier | null }
  }
}

/** The default room of a response: only this response goes there. */
export function aiRoom(id: string): string {
  if (!id) throw new Error('dovetail: aiRoom needs a response id')
  return `ai:${id}`
}

/** True for a state that ends a response. */
export function isAiFinished(state: AiResponseState): boolean {
  return state !== 'streaming'
}

/** True for a resource that is a response with a state that this version knows. */
export function isAiResponse(resource: Resource): resource is AiResponseResource {
  const attributes = resource.attributes
  return (
    resource.type === AI_RESPONSE_TYPE &&
    AI_RESPONSE_STATES.some(known => known === attributes?.['state']) &&
    typeof attributes?.['seq'] === 'number' &&
    (typeof attributes['text'] === 'string' || typeof attributes['delta'] === 'string')
  )
}

/** The response of `incoming`, with its whole text. */
function withText(incoming: AiResponseResource, text: string): AiResponseResource {
  return { ...incoming, attributes: { ...incoming.attributes, text, delta: null } }
}

/** `current` with the new text of `incoming`. Null when `incoming` is not the next message. */
function addDelta(
  current: AiResponseResource,
  incoming: AiResponseResource,
): AiResponseResource | null {
  const { delta, seq } = incoming.attributes
  if (seq <= current.attributes.seq) return current
  if (seq !== current.attributes.seq + 1) return null
  return withText(incoming, (current.attributes.text ?? '') + (delta ?? ''))
}

/**
 * The response after a message of the feed. `current` is the response until now, with its whole
 * text. The result has the whole text too.
 *
 * - A message with `text` replaces the response, unless it is older.
 * - A message with `delta` adds to the text when it is the next one (`seq` is one more).
 * - An older message changes nothing.
 * - Null: the message is a `delta` that is not the next one. Keep it until the messages
 *   between come, or until a message with `text` comes.
 */
export function mergeAiResponse(
  current: AiResponseResource | undefined,
  incoming: AiResponseResource,
): AiResponseResource | null {
  const { text, seq } = incoming.attributes
  if (text === null) return current ? addDelta(current, incoming) : null
  return current && current.attributes.seq > seq ? current : withText(incoming, text)
}
