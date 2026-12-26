// A finished response, with its line breaks.
import { AiResponse } from '@dovetail-ts/ember'
import { done } from './ai.ts'
import Surface from './surface.gts'

export const story = { name: 'Dovetail/AiResponse/Done' }

export const template = <template>
  <Surface @title="A finished response, with its line breaks">
    <div style="max-width: 32rem">
      <AiResponse @response={{done}} />
    </div>
  </Surface>
</template>
