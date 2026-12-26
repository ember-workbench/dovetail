// The support chat of a customer after the agent closed the conversation.
import { SupportChat } from '@dovetail-ts/ember'
import { SAM, SupportDemo, formatMessageTime } from './support.ts'
import Surface from './surface.gts'

const demo = new SupportDemo()
void demo.seed().then(id => demo.server.close(id, SAM))

export const story = { name: 'Dovetail/SupportChat/Closed' }

export const template = <template>
  <Surface @title="The support chat of a customer after the agent closed the conversation">
    <div style="max-width: 24rem">
      <SupportChat @chat={{demo.ana}} @formatTime={{formatMessageTime}} />
    </div>
  </Surface>
</template>
