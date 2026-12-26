// A response that the user stopped.
import { AiResponse } from '@dovetail-ts/ember'
import { cancelled } from './ai.ts'
import Surface from './surface.gts'

export const story = { name: 'Dovetail/AiResponse/Cancelled' }

export const template = <template>
  <Surface @title="A response that the user stopped">
    <div style="max-width: 32rem">
      <AiResponse @response={{cancelled}} />
    </div>
  </Surface>
</template>
