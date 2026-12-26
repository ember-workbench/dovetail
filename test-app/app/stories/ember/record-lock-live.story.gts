// Record locks on a live in-page server: the same note as Ana sees it and as Ben sees it. One
// user edits at a time, and a user can take the lock over.
import { RecordLock } from '@dovetail-ts/ember'
import type { LiveLock } from '@dovetail-ts/ember'
import { Input } from '@ember-joinery/ember'
import { LockDemo } from './locks.ts'
import Surface from './surface.gts'

const demo = new LockDemo({ canTakeOver: true })
const closed = (lock: LiveLock) => !lock.isMine

export const story = { name: 'Dovetail/RecordLock/Live' }

export const template = <template>
  <Surface
    @title="Record locks on a live in-page server: the same note as Ana sees it and as Ben sees it"
  >
    <div
      style="display: grid; grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr)); gap: 1rem"
    >
      <div style="display: grid; gap: 0.5rem; align-content: start">
        <h3 style="margin: 0; font-size: 0.875rem">Ana</h3>
        <RecordLock @lock={{demo.ana}} @canTakeOver={{true}} />
        <Input aria-label="The title, for Ana" value="Plan" disabled={{closed demo.ana}} />
      </div>
      <div style="display: grid; gap: 0.5rem; align-content: start">
        <h3 style="margin: 0; font-size: 0.875rem">Ben</h3>
        <RecordLock @lock={{demo.ben}} @canTakeOver={{true}} />
        <Input aria-label="The title, for Ben" value="Plan" disabled={{closed demo.ben}} />
      </div>
    </div>
  </Surface>
</template>
