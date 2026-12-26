// The audit trail on a live in-page server: change the title, archive the note, and check the
// hash chain in the browser.
import { on } from '@ember/modifier'
import { Button } from '@ember-joinery/ember'
import { AuditTrail } from '@dovetail-ts/ember'
import { AuditDemo, actorName } from './audit.ts'
import Surface from './surface.gts'

const demo = new AuditDemo()
void demo.edit()
const edit = () => void demo.edit()
const archive = () => void demo.archive()
const check = () => void demo.live.check()

export const story = { name: 'Dovetail/AuditTrail/Live' }

export const template = <template>
  <Surface
    @title="The audit trail on a live in-page server: change the title, archive the note, and check the chain"
  >
    <div style="display: flex; gap: 0.5rem">
      <Button type="button" {{on "click" edit}}>Change the title</Button>
      <Button type="button" @variant="outline" {{on "click" archive}}>Archive</Button>
      <Button type="button" @variant="outline" {{on "click" check}}>Check the chain</Button>
    </div>
    <div style="max-width: 32rem">
      <AuditTrail
        @events={{demo.live.events}}
        @broken={{demo.live.broken}}
        @actorName={{actorName}}
      />
    </div>
  </Surface>
</template>
