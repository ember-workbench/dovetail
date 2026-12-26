import { describe, expect, it } from 'vitest'
import { JOB_STATES, JOB_TYPE, isFinished, isJob, jobRoom } from '../src/index.ts'

describe('the job resource', () => {
  it('has a type, five states and a room for each job', () => {
    expect(JOB_TYPE).toBe('job')
    expect(JOB_STATES).toEqual(['queued', 'running', 'succeeded', 'failed', 'cancelled'])
    expect(jobRoom('j1')).toBe('job:j1')
    expect(() => jobRoom('')).toThrow('a job id')
  })

  it('knows the states that end a job', () => {
    expect(JOB_STATES.filter(isFinished)).toEqual(['succeeded', 'failed', 'cancelled'])
  })

  it('knows a job resource', () => {
    expect(isJob({ type: 'job', id: '1', attributes: { name: 'export', state: 'queued' } })).toBe(
      true,
    )
    expect(isJob({ type: 'note', id: '1' })).toBe(false)
    expect(isJob({ type: 'job', id: '1', attributes: { state: 'other' } })).toBe(false)
    expect(isJob({ type: 'job', id: '1' })).toBe(false)
  })
})
