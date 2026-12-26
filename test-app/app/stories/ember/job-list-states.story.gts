// The job list with a job in each state. Cancel and "Clear finished" are actions.
import type { TOC } from '@ember/component/template-only'
import { JobList } from '@dovetail-ts/ember'
import type { JobResource } from '@dovetail-ts/protocol'
import { createStoryActions } from '@jig-ts/ember'
import { cancelled, failed, queued, running, succeeded, unknownLength } from './jobs.ts'
import Surface from './surface.gts'

const jobs = [queued, running, unknownLength, succeeded, failed, cancelled]

export const story = {
  name: 'Dovetail/JobList/States',
  actions: createStoryActions({
    onCancel: (job: JobResource) => `cancel ${job.id}`,
    onDismissFinished: () => 'clear finished',
  }),
}

export const template: TOC<{
  Args: { onCancel: (job: JobResource) => unknown; onDismissFinished: () => unknown }
}> = <template>
  <Surface @title="The job list with a job in each state. Cancel and Clear finished are actions">
    <div style="max-width: 28rem">
      <JobList @jobs={{jobs}} @onCancel={{@onCancel}} @onDismissFinished={{@onDismissFinished}} />
    </div>
  </Surface>
</template>
