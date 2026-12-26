import { afterEach, describe, expect, it } from 'vitest'
import { ConnectionMachine } from '@dovetail-ts/core'
import { readConnection, transitionLog } from '../src/switchyard.ts'
import { until, world } from './world.ts'

let current: ReturnType<typeof world> | undefined
afterEach(() => current?.close())

function setup() {
  current = world()
  return current
}

describe('the Switchyard binding', () => {
  it('gives the statechart of the connection to the Switchyard graph tools', () => {
    const config = ConnectionMachine.toConfig()
    expect(Object.keys(config.states ?? {})).toEqual([
      'idle',
      'connecting',
      'open',
      'reconnecting',
      'offline',
      'closed',
    ])
  })

  it('reads the state of a connection', async () => {
    const w = setup()
    const connection = w.connection()
    expect(readConnection(connection)).toMatchObject({ state: 'idle', attempt: 0, rooms: [] })
    connection.connect()
    await until(() => connection.isOpen)
    await connection.join('note:1')
    expect(readConnection(connection)).toMatchObject({
      state: 'open',
      attempt: 0,
      rooms: ['note:1'],
      session: connection.session,
      version: 1,
    })
  })

  it('logs each transition with its event and its time', async () => {
    const w = setup()
    const connection = w.connection()
    let now = 1000
    const log = transitionLog(connection, { now: () => now++ })
    connection.connect()
    await until(() => connection.isOpen)
    w.network.set('offline')
    await until(() => connection.state.value === 'offline')
    expect(log.entries).toEqual([
      { event: 'connect', from: 'idle', to: 'connecting', at: 1000 },
      { event: 'opened', from: 'connecting', to: 'open', at: 1001 },
      { event: 'dropped', from: 'open', to: 'offline', at: 1002 },
    ])
    log.stop()
  })

  it('keeps only the last entries, and tells its listeners', async () => {
    const w = setup()
    const connection = w.connection()
    const log = transitionLog(connection, { limit: 2 })
    let calls = 0
    const off = log.subscribe(() => calls++)
    connection.connect()
    await until(() => connection.isOpen)
    connection.close()
    expect(log.entries.map(entry => entry.event)).toEqual(['opened', 'close'])
    expect(calls).toBe(3)
    off()
    log.stop()
    connection.connect()
    await until(() => connection.isOpen)
    expect(log.entries.map(entry => entry.event)).toEqual(['opened', 'close'])
  })

  it('keeps no entry with a limit of 0, and still tells its listeners', async () => {
    const connection = setup().connection()
    const log = transitionLog(connection, { limit: 0 })
    let calls = 0
    log.subscribe(() => calls++)
    connection.connect()
    await until(() => connection.isOpen)
    expect(log.entries).toEqual([])
    expect(calls).toBe(2)
    log.stop()
  })
})
