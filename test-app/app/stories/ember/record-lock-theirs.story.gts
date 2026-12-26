// The lock of a record that another user edits, with and without a "Take over" button.
import { RecordLock } from '@dovetail-ts/ember'
import { LockDemo } from './locks.ts'
import Surface from './surface.gts'

const demo = new LockDemo()
void demo.ben.acquire().then(() => demo.ana.acquire())

export const story = { name: 'Dovetail/RecordLock/Theirs' }

export const template = <template>
  <Surface @title="The lock of a record that another user edits">
    <div style="display: grid; gap: 0.75rem; max-width: 32rem">
      <RecordLock @lock={{demo.ana}} />
      <RecordLock @lock={{demo.ana}} @canTakeOver={{true}} />
    </div>
  </Surface>
</template>
