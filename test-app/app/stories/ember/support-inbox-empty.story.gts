// The support inbox of an agent with no conversations.
import { SupportInbox } from '@dovetail-ts/ember'
import { SupportDemo } from './support.ts'
import Surface from './surface.gts'

const demo = new SupportDemo()

export const story = { name: 'Dovetail/SupportInbox/Empty' }

export const template = <template>
  <Surface @title="The support inbox of an agent with no conversations">
    <SupportInbox @inbox={{demo.inbox}} />
  </Surface>
</template>
