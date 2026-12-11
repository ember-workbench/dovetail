// The job list with no jobs.
import { JobList } from '@dovetail-ts/ember'
import type { JobResource } from '@dovetail-ts/protocol'

const none: JobResource[] = []
import Surface from './surface.gts'

export const story = { name: 'Dovetail/JobList/Empty' }

export const template = <template>
  <Surface @title="The job list with no jobs">
    <div style="max-width: 28rem">
      <JobList @jobs={{none}} />
    </div>
  </Surface>
</template>
