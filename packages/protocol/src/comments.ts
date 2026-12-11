// The `comment` resource: what a user says about a record. A server sends it through the store
// feed, so it needs no new message. A client writes a comment with an HTTP request.
import type { Resource, ResourceIdentifier } from './messages'

export const COMMENT_TYPE = 'comment'

/** What a client asks: write, change or delete a comment, or close or open a thread. */
export const COMMENT_ACTIONS = ['create', 'edit', 'delete', 'resolve', 'reopen'] as const
export type CommentAction = (typeof COMMENT_ACTIONS)[number]

/** The most characters of the body of a comment. */
export const COMMENT_MAX_BODY = 10_000
/** The most users that one comment can mention. */
export const COMMENT_MAX_MENTIONS = 20

export type CommentAttributes = {
  /** The text. It is plain text: a client shows it as text, never as HTML. Empty after a delete. */
  body: string
  /** An ISO 8601 date-time. */
  createdAt: string
  /** When the author changed the body. Null when the body is the first one. */
  editedAt: string | null
  /** When the comment was deleted. The comment stays, so its replies keep their place. */
  deletedAt: string | null
  /** When the thread was resolved. Only the first comment of a thread has it. */
  resolvedAt: string | null
  /** The name of the author, for a person. Null when the server has none. */
  authorName: string | null
  /** The ids of the users that the comment mentions. */
  mentions: string[]
  /** The W3C trace context of the request that wrote the comment. */
  traceparent: string | null
}

export interface CommentResource extends Resource {
  type: typeof COMMENT_TYPE
  id: string
  attributes: CommentAttributes
  relationships: {
    author: { data: ResourceIdentifier }
    /** The record that the comment is about. */
    target: { data: ResourceIdentifier }
    /** The first comment of the thread, for a reply. Null for the first comment. */
    parent: { data: ResourceIdentifier | null }
  }
}

/** The room of the comments of one record. */
export function commentRoom(target: ResourceIdentifier): string {
  if (!target.type || !target.id) throw new Error('dovetail: commentRoom needs a type and an id')
  return `comments:${target.type}:${target.id}`
}

/** True for a resource that is a comment. */
export function isComment(resource: Resource): resource is CommentResource {
  const relationships = resource.relationships as
    { author?: { data?: unknown }; target?: { data?: unknown } } | undefined
  const isRef = (value: unknown) =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
  return (
    resource.type === COMMENT_TYPE &&
    typeof resource.attributes?.['body'] === 'string' &&
    typeof resource.attributes['createdAt'] === 'string' &&
    isRef(relationships?.author?.data) &&
    isRef(relationships?.target?.data)
  )
}
