import { describe, expect, it } from 'vitest'
import {
  COMMENT_ACTIONS,
  COMMENT_MAX_BODY,
  COMMENT_TYPE,
  commentRoom,
  isComment,
} from '../src/index.ts'

const comment = {
  type: 'comment',
  id: 'c1',
  attributes: {
    body: 'Looks good',
    createdAt: '2026-12-11T09:00:00.000Z',
    editedAt: null,
    deletedAt: null,
    resolvedAt: null,
    authorName: 'Ana',
    mentions: [],
    traceparent: null,
  },
  relationships: {
    author: { data: { type: 'user', id: 'u1' } },
    target: { data: { type: 'note', id: '1' } },
    parent: { data: null },
  },
}

describe('the comment resource', () => {
  it('has a type, five actions, a limit and a room for each record', () => {
    expect(COMMENT_TYPE).toBe('comment')
    expect(COMMENT_ACTIONS).toEqual(['create', 'edit', 'delete', 'resolve', 'reopen'])
    expect(COMMENT_MAX_BODY).toBe(10_000)
    expect(commentRoom({ type: 'note', id: '1' })).toBe('comments:note:1')
    expect(() => commentRoom({ type: '', id: '1' })).toThrow(/type and an id/)
  })

  it('knows a comment from another resource', () => {
    expect(isComment(comment)).toBe(true)
    expect(isComment({ ...comment, type: 'note' })).toBe(false)
    expect(isComment({ type: 'comment', id: 'c1' })).toBe(false)
    expect(isComment({ ...comment, relationships: { author: { data: null } } })).toBe(false)
  })
})
