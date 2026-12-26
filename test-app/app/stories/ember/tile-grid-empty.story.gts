// The tile grid of a dashboard that has no tiles yet.
import { TileGrid } from '@dovetail-ts/ember'
import type { TileResource } from '@dovetail-ts/protocol'
import Surface from './surface.gts'

const none: TileResource[] = []

export const story = { name: 'Dovetail/TileGrid/Empty' }

export const template = <template>
  <Surface @title="The tile grid of a dashboard that has no tiles yet">
    <TileGrid @tiles={{none}} />
  </Surface>
</template>
