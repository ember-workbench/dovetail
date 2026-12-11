// The audit trail with an event that does not match its hash, and a "Load older" action.
import type { TOC } from '@ember/component/template-only'
import { AuditTrail } from '@dovetail-ts/ember'
import { createStoryActions } from '@jig-ts/ember'
import { EVENTS, actorName, utcTime } from './audit.ts'
import Surface from './surface.gts'

const broken = ['e2']

export const story = {
  name: 'Dovetail/AuditTrail/Broken',
  actions: createStoryActions({ onLoadOlder: () => 'load older' }),
}

export const template: TOC<{ Args: { onLoadOlder: () => void } }> = <template>
  <Surface
    @title="The audit trail with an event that does not match its hash, and a Load older action"
  >
    <div style="max-width: 32rem">
      <AuditTrail
        @events={{EVENTS}}
        @actorName={{actorName}}
        @formatTime={{utcTime}}
        @broken={{broken}}
        @hasMore={{true}}
        @onLoadOlder={{@onLoadOlder}}
      />
    </div>
  </Surface>
</template>
