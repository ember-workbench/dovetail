// A tile with a value that went up, a chart and a description.
import { Tile } from '@dovetail-ts/ember'
import { orders } from './tiles.ts'
import Surface from './surface.gts'

export const story = { name: 'Dovetail/Tile/Up' }

export const template = <template>
  <Surface @title="A tile with a value that went up, a chart and a description">
    <div style="max-width: 14rem">
      <Tile @tile={{orders}} />
    </div>
  </Surface>
</template>
