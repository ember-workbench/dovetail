import { describe, expect, it } from 'vitest'
import { ActivityLog, describeGroup, groupActivity } from '../src/activity.ts'
import type { ActivityEvent } from '../src/activity.ts'

const at = (minute: number) => new Date(Date.UTC(2026, 11, 3, 10, minute)).toISOString()
const edit = (actor: string, minute: number, id = `n${minute}`): ActivityEvent => ({
  verb: 'edited',
  actor,
  createdAt: at(minute),
  target: { type: 'note', id },
})

describe('groupActivity', () => {
  it('groups the events of one actor and verb in a short time, the newest first', () => {
    const groups = groupActivity([edit('ana', 1), edit('ana', 3), edit('ana', 2)])
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ actor: 'ana', verb: 'edited', count: 3, createdAt: at(3) })
    expect(describeGroup(groups[0]!)).toBe('ana edited 3 notes')
  })

  it('starts a new group for another actor, another verb or a long gap', () => {
    const groups = groupActivity([
      edit('ana', 1),
      edit('ana', 30),
      edit('bo', 31),
      { verb: 'commented', actor: 'bo', createdAt: at(32) },
    ])
    expect(groups.map(g => `${g.actor} ${g.verb} ${g.count}`)).toEqual([
      'bo commented 1',
      'bo edited 1',
      'ana edited 1',
      'ana edited 1',
    ])
  })

  it('counts each target one time in the text', () => {
    const one = groupActivity([edit('ana', 1, 'a'), edit('ana', 2, 'a'), edit('ana', 3, 'a')])
    expect(describeGroup(one[0]!)).toBe('ana edited note a')
    const two = groupActivity([edit('ana', 1, 'a'), edit('ana', 2, 'b'), edit('ana', 3, 'a')])
    expect(describeGroup(two[0]!)).toBe('ana edited 2 notes')
  })

  it('takes a window in milliseconds', () => {
    expect(groupActivity([edit('ana', 1), edit('ana', 30)], { window: 3_600_000 })).toHaveLength(1)
  })

  it('keeps only the events of a scope', () => {
    const groups = groupActivity([edit('ana', 1, 'a'), edit('ana', 2, 'b')], {
      scope: { type: 'note', id: 'b' },
    })
    expect(groups.map(g => g.count)).toEqual([1])
    expect(describeGroup(groups[0]!, id => id.toUpperCase())).toBe('ANA edited note b')
  })

  it('keeps an event with no target in each scope', () => {
    const groups = groupActivity(
      [edit('ana', 1, 'a'), { verb: 'commented', actor: 'bo', createdAt: at(2) }],
      { scope: { type: 'note', id: 'b' } },
    )
    expect(groups.map(g => `${g.actor} ${g.verb}`)).toEqual(['bo commented'])
  })

  it('takes Tiptap activity events, and actors as resource identifiers', () => {
    // The shape of the ActivityEvent of @dovetail-ts/tiptap.
    const tiptap = { verb: 'commented' as const, actor: 'ana', createdAt: at(1), threadId: 't1' }
    const groups = groupActivity([
      tiptap,
      { verb: 'commented', actor: { type: 'user', id: 'ana' }, createdAt: at(2) },
    ])
    expect(describeGroup(groups[0]!)).toBe('ana commented 2 times')
  })
})

describe('ActivityLog', () => {
  it('keeps the events that it gets, as an onActivity callback', () => {
    const log = new ActivityLog()
    log.add(edit('ana', 1))
    log.add(edit('ana', 2))
    expect(log.events.map(e => e.createdAt)).toEqual([at(1), at(2)])
  })
})
