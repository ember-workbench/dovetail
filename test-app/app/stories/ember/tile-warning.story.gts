// A tile with a warning status.
import { Tile } from '@dovetail-ts/ember'
import { latency } from './tiles.ts'
import Surface from './surface.gts'

export const story = { name: 'Dovetail/Tile/Warning' }

export const template = <template>
  <Surface @title="A tile with a warning status">
    <div style="max-width: 14rem">
      <Tile @tile={{latency}} />
    </div>
  </Surface>
</template>
