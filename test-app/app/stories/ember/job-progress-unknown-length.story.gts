// A job in work that cannot tell how far it is.
import { JobProgress } from '@dovetail-ts/ember'
import { unknownLength } from './jobs.ts'
import Surface from './surface.gts'

export const story = { name: 'Dovetail/JobProgress/UnknownLength' }

export const template = <template>
  <Surface @title="A job in work that cannot tell how far it is">
    <div style="max-width: 28rem">
      <JobProgress @job={{unknownLength}} />
    </div>
  </Surface>
</template>
