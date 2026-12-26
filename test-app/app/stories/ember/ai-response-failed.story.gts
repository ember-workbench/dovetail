// A failed response: the text until the error, and the message of the error.
import { AiResponse } from '@dovetail-ts/ember'
import { failed } from './ai.ts'
import Surface from './surface.gts'

export const story = { name: 'Dovetail/AiResponse/Failed' }

export const template = <template>
  <Surface @title="A failed response: the text until the error, and the message of the error">
    <div style="max-width: 32rem">
      <AiResponse @response={{failed}} />
    </div>
  </Surface>
</template>
