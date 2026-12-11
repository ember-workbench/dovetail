// The tile grid on a live in-page server: add an order, or make the checkout slow.
import { on } from '@ember/modifier'
import { Button } from '@ember-joinery/ember'
import { TileGrid } from '@dovetail-ts/ember'
import { TilesDemo } from './tiles.ts'
import Surface from './surface.gts'

const demo = new TilesDemo()

export const story = { name: 'Dovetail/TileGrid/Live' }

export const template = <template>
  <Surface @title="The tile grid on a live in-page server: add an order, or make the checkout slow">
    <div style="display: flex; flex-wrap: wrap; gap: 0.5rem">
      <Button type="button" {{on "click" demo.order}}>Add an order</Button>
      <Button type="button" @variant="outline" {{on "click" demo.slow}}>Make the checkout slow</Button>
      <Button type="button" @variant="outline" {{on "click" demo.recover}}>Make it fast again</Button>
    </div>
    <TileGrid @tiles={{demo.live.tiles}} @label="Sales" />
  </Surface>
</template>
