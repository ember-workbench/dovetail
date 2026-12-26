// The webhook log with no deliveries.
import { WebhookLog } from '@dovetail-ts/ember'
import type { WebhookDeliveryResource } from '@dovetail-ts/protocol'
import Surface from './surface.gts'

const none: WebhookDeliveryResource[] = []

export const story = { name: 'Dovetail/WebhookLog/Empty' }

export const template = <template>
  <Surface @title="The webhook log with no deliveries">
    <div style="max-width: 36rem">
      <WebhookLog @deliveries={{none}} />
    </div>
  </Surface>
</template>
