// The audit trail of a note: a create, two updates and an action of the system.
import { AuditTrail } from '@dovetail-ts/ember'
import { EVENTS, actorName, utcTime } from './audit.ts'
import Surface from './surface.gts'

export const story = { name: 'Dovetail/AuditTrail/Events' }

export const template = <template>
  <Surface @title="The audit trail of a note: a create, two updates and an action of the system">
    <div style="max-width: 32rem">
      <AuditTrail @events={{EVENTS}} @actorName={{actorName}} @formatTime={{utcTime}} />
    </div>
  </Surface>
</template>
