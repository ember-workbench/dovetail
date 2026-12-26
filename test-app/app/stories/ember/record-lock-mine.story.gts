// The lock of a record that the local user edits.
import { RecordLock } from '@dovetail-ts/ember'
import { LockDemo } from './locks.ts'
import Surface from './surface.gts'

const demo = new LockDemo()
void demo.ana.acquire()

export const story = { name: 'Dovetail/RecordLock/Mine' }

export const template = <template>
  <Surface @title="The lock of a record that the local user edits">
    <div style="max-width: 32rem">
      <RecordLock @lock={{demo.ana}} />
    </div>
  </Surface>
</template>
