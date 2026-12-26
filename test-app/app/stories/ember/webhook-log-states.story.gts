// The webhook log with a delivery in each state. Retry is an action.
import type { TOC } from '@ember/component/template-only'
import { WebhookLog } from '@dovetail-ts/ember'
import { createStoryActions } from '@jig-ts/ember'
import { ALL } from './webhooks.ts'
import Surface from './surface.gts'

export const story = {
  name: 'Dovetail/WebhookLog/States',
  actions: createStoryActions({ onRetry: (id: string) => `retry ${id}` }),
}

export const template: TOC<{ Args: { onRetry: (id: string) => unknown } }> = <template>
  <Surface @title="The webhook log with a delivery in each state. Retry is an action">
    <div style="max-width: 36rem">
      <WebhookLog @deliveries={{ALL}} @onRetry={{@onRetry}} />
    </div>
  </Surface>
</template>
