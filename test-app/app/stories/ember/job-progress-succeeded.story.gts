// A job that succeeded. The block of the app adds a link to the result.
import { JobProgress } from '@dovetail-ts/ember'
import type { JobResource } from '@dovetail-ts/protocol'
import { succeeded } from './jobs.ts'
import Surface from './surface.gts'

const url = (job: JobResource) => (job.attributes.result as { url: string }).url

export const story = { name: 'Dovetail/JobProgress/Succeeded' }

export const template = <template>
  <Surface @title="A job that succeeded. The block of the app adds a link to the result">
    <div style="max-width: 28rem">
      <JobProgress @job={{succeeded}} as |job|>
        <a
          href={{url job}}
          style="font-size: 0.875rem; color: inherit; text-decoration: underline"
        >Download the export</a>
      </JobProgress>
    </div>
  </Surface>
</template>
