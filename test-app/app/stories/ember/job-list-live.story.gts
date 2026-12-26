// The job list on a live in-page server: start an export, move it one row, or fail it.
import { on } from '@ember/modifier'
import { Button } from '@ember-joinery/ember'
import { JobList } from '@dovetail-ts/ember'
import type { JobResource } from '@dovetail-ts/protocol'
import { JobsDemo } from './jobs.ts'
import Surface from './surface.gts'

const demo = new JobsDemo()
demo.start()
const start = () => void demo.start()
const cancel = (job: JobResource) => demo.cancel(job.id)

export const story = { name: 'Dovetail/JobList/Live' }

export const template = <template>
  <Surface
    @title="The job list on a live in-page server: start an export, move it one row, or fail it"
  >
    <div style="display: flex; gap: 0.5rem">
      <Button type="button" {{on "click" start}}>Start an export</Button>
      <Button type="button" @variant="outline" {{on "click" demo.step}}>Do one row</Button>
      <Button type="button" @variant="outline" {{on "click" demo.fail}}>Fail the oldest</Button>
    </div>
    <div style="max-width: 28rem">
      <JobList
        @jobs={{demo.live.jobs}}
        @log={{3}}
        @onCancel={{cancel}}
        @onDismissFinished={{demo.live.dismissFinished}}
      />
    </div>
  </Surface>
</template>
