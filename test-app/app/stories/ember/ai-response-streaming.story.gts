// A response in work, with the Stop button.
import { AiResponse } from '@dovetail-ts/ember'
import { streaming } from './ai.ts'
import Surface from './surface.gts'

const noop = () => undefined

export const story = { name: 'Dovetail/AiResponse/Streaming' }

export const template = <template>
  <Surface @title="A response in work, with the Stop button">
    <div style="max-width: 32rem">
      <AiResponse @response={{streaming}} @onCancel={{noop}} />
    </div>
  </Surface>
</template>
