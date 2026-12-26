// The two sides of the support chat on a live in-page server: Ana writes as a customer, and
// Sam answers from the inbox.
import { SupportChat, SupportInbox } from '@dovetail-ts/ember'
import { SupportDemo, formatMessageTime, formatTime } from './support.ts'
import Surface from './surface.gts'

const demo = new SupportDemo()

export const story = { name: 'Dovetail/SupportChat/Live' }

export const template = <template>
  <Surface @title="The two sides of the support chat on a live in-page server">
    <div style="display: flex; flex-wrap: wrap; gap: 1.5rem; align-items: flex-start">
      <div style="display: grid; gap: 0.5rem; flex: 1 1 18rem; max-width: 24rem">
        <strong style="font-size: 0.875rem">Ana, a customer</strong>
        <SupportChat @chat={{demo.ana}} @formatTime={{formatMessageTime}} />
      </div>
      <div style="display: grid; gap: 0.5rem; flex: 2 1 24rem">
        <strong style="font-size: 0.875rem">Sam, a support agent</strong>
        <SupportInbox
          @inbox={{demo.inbox}}
          @formatTime={{formatTime}}
          @formatMessageTime={{formatMessageTime}}
        />
      </div>
    </div>
  </Surface>
</template>
