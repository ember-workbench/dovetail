// The webhook log on a live in-page server: send a webhook, get one, and stop the receiver.
import { on } from '@ember/modifier'
import { Button } from '@ember-joinery/ember'
import { WebhookLog } from '@dovetail-ts/ember'
import { WebhooksDemo } from './webhooks.ts'
import Surface from './surface.gts'

const demo = new WebhooksDemo()
void demo.send()
const send = () => void demo.send()
const receive = () => void demo.receive()

export const story = { name: 'Dovetail/WebhookLog/Live' }

export const template = <template>
  <Surface
    @title="The webhook log on a live in-page server: send a webhook, get one, and stop the receiver"
  >
    <div style="display: flex; flex-wrap: wrap; gap: 0.5rem">
      <Button type="button" {{on "click" send}}>Send a webhook</Button>
      <Button type="button" @variant="outline" {{on "click" receive}}>Get a webhook</Button>
      <Button
        type="button"
        @variant="outline"
        aria-pressed={{if demo.receiverIsDown "true" "false"}}
        {{on "click" demo.toggleReceiver}}
      >{{if demo.receiverIsDown "Start the receiver" "Stop the receiver"}}</Button>
    </div>
    <div style="max-width: 36rem">
      <WebhookLog @deliveries={{demo.live.deliveries}} @onRetry={{demo.live.retry}} />
    </div>
  </Surface>
</template>
