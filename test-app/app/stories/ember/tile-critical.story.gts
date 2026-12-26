// A tile with a critical status, and a value before of 0.
import { Tile } from '@dovetail-ts/ember'
import { errors } from './tiles.ts'
import Surface from './surface.gts'

export const story = { name: 'Dovetail/Tile/Critical' }

export const template = <template>
  <Surface @title="A tile with a critical status, and a value before of 0">
    <div style="max-width: 14rem">
      <Tile @tile={{errors}} />
    </div>
  </Surface>
</template>
