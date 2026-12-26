// The support chat of a customer: a conversation that an agent answered.
import { SupportChat } from '@dovetail-ts/ember'
import { SupportDemo, formatMessageTime } from './support.ts'
import Surface from './surface.gts'

const demo = new SupportDemo()
void demo.seed()

export const story = { name: 'Dovetail/SupportChat/Conversation' }

export const template = <template>
  <Surface @title="The support chat of a customer: a conversation that an agent answered">
    <div style="max-width: 24rem">
      <SupportChat @chat={{demo.ana}} @formatTime={{formatMessageTime}} />
    </div>
  </Surface>
</template>
