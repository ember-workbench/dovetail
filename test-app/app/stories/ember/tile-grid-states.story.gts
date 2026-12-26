// The tile grid with a tile of each kind: a count, an amount, a warning, a critical number,
// a text, a tile with no value, and a number with no change.
import { TileGrid } from '@dovetail-ts/ember'
import { door, errors, latency, orders, revenue, steady, waiting } from './tiles.ts'
import Surface from './surface.gts'

const tiles = [orders, revenue, latency, errors, door, waiting, steady]

export const story = { name: 'Dovetail/TileGrid/States' }

export const template = <template>
  <Surface @title="The tile grid with a tile of each kind">
    <TileGrid @tiles={{tiles}} @label="Sales" />
  </Surface>
</template>
