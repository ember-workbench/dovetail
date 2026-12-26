// The support chat of a customer with no conversation yet.
import { SupportChat } from '@dovetail-ts/ember'
import { SupportDemo } from './support.ts'
import Surface from './surface.gts'

const demo = new SupportDemo()

export const story = { name: 'Dovetail/SupportChat/Empty' }

export const template = <template>
  <Surface @title="The support chat of a customer with no conversation yet">
    <div style="max-width: 24rem">
      <SupportChat @chat={{demo.ana}} />
    </div>
  </Surface>
</template>
