// The audit trail with no events.
import { AuditTrail } from '@dovetail-ts/ember'
import type { AuditResource } from '@dovetail-ts/protocol'
import Surface from './surface.gts'

const none: AuditResource[] = []

export const story = { name: 'Dovetail/AuditTrail/Empty' }

export const template = <template>
  <Surface @title="The audit trail with no events">
    <div style="max-width: 32rem">
      <AuditTrail @events={{none}} />
    </div>
  </Surface>
</template>
