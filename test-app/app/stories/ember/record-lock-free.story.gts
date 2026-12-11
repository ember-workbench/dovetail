// The lock of a record that no user edits.
import { RecordLock } from '@dovetail-ts/ember'
import { LockDemo } from './locks.ts'
import Surface from './surface.gts'

const demo = new LockDemo()

export const story = { name: 'Dovetail/RecordLock/Free' }

export const template = <template>
  <Surface @title="The lock of a record that no user edits">
    <div style="max-width: 32rem">
      <RecordLock @lock={{demo.ana}} />
    </div>
  </Surface>
</template>
