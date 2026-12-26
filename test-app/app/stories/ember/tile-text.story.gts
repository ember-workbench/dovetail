// A tile with a text value.
import { Tile } from '@dovetail-ts/ember'
import { door } from './tiles.ts'
import Surface from './surface.gts'

export const story = { name: 'Dovetail/Tile/Text' }

export const template = <template>
  <Surface @title="A tile with a text value">
    <div style="max-width: 14rem">
      <Tile @tile={{door}} />
    </div>
  </Surface>
</template>
