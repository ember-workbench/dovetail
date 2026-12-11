// A job that waits in the queue.
import { JobProgress } from '@dovetail-ts/ember'
import { queued } from './jobs.ts'
import Surface from './surface.gts'

export const story = { name: 'Dovetail/JobProgress/Queued' }

export const template = <template>
  <Surface @title="A job that waits in the queue">
    <div style="max-width: 28rem">
      <JobProgress @job={{queued}} />
    </div>
  </Surface>
</template>
