// The responses of a room on a live in-page server: ask, write one word, stop or fail.
import { on } from '@ember/modifier'
import { Button } from '@ember-joinery/ember'
import { AiResponse } from '@dovetail-ts/ember'
import type { AiResponseResource } from '@dovetail-ts/protocol'
import { AiDemo } from './ai.ts'
import Surface from './surface.gts'

const demo = new AiDemo()
demo.ask()
demo.step()
const ask = () => void demo.ask()
const cancel = (response: AiResponseResource) => void demo.live.cancel(response.id)

export const story = { name: 'Dovetail/AiResponse/Live' }

export const template = <template>
  <Surface
    @title="The responses of a room on a live in-page server: ask, write one word, stop or fail"
  >
    <div style="display: flex; flex-wrap: wrap; gap: 0.5rem">
      <Button type="button" {{on "click" ask}}>Ask</Button>
      <Button type="button" @variant="outline" {{on "click" demo.step}}>Write one word</Button>
      <Button type="button" @variant="outline" {{on "click" demo.finish}}>Write the rest</Button>
      <Button type="button" @variant="outline" {{on "click" demo.fail}}>Fail the oldest</Button>
    </div>
    <div style="display: grid; gap: 1rem; max-width: 32rem">
      {{#each demo.live.responses key="id" as |response|}}
        <AiResponse @response={{response}} @onCancel={{cancel}} />
      {{/each}}
    </div>
  </Surface>
</template>
