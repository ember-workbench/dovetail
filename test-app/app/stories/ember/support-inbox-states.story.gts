// The support inbox of an agent: a conversation with a new message, one that waits for an
// answer and one that is closed. The first one is open.
import { SupportInbox } from '@dovetail-ts/ember'
import { SupportDemo, formatMessageTime, formatTime } from './support.ts'
import Surface from './surface.gts'

const demo = new SupportDemo()
void demo.seedInbox().then(id => demo.inbox.select(id))

export const story = { name: 'Dovetail/SupportInbox/States' }

export const template = <template>
  <Surface @title="The support inbox of an agent, with one conversation open">
    <SupportInbox
      @inbox={{demo.inbox}}
      @formatTime={{formatTime}}
      @formatMessageTime={{formatMessageTime}}
    />
  </Surface>
</template>
