// A job in work, with its units, its percent and its log.
import { JobProgress } from '@dovetail-ts/ember'
import { running } from './jobs.ts'
import Surface from './surface.gts'

export const story = { name: 'Dovetail/JobProgress/Running' }

export const template = <template>
  <Surface @title="A job in work, with its units, its percent and its log">
    <div style="max-width: 28rem">
      <JobProgress @job={{running}} @log={{true}} />
    </div>
  </Surface>
</template>
