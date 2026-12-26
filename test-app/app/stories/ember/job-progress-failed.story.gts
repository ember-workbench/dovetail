// A failed job, with the message of its error.
import { JobProgress } from '@dovetail-ts/ember'
import { failed } from './jobs.ts'
import Surface from './surface.gts'

export const story = { name: 'Dovetail/JobProgress/Failed' }

export const template = <template>
  <Surface @title="A failed job, with the message of its error">
    <div style="max-width: 28rem">
      <JobProgress @job={{failed}} />
    </div>
  </Surface>
</template>
