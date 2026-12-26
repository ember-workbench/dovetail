// The users in the fields of a form: two users in the title, and no user in the due date.
import { FieldPresence } from '@dovetail-ts/ember'
import { Input, Label } from '@ember-joinery/ember'
import { room } from './fixtures.ts'
import Surface from './surface.gts'

const presence = room({ field: 'title' }, { field: 'title' }, { field: 'body' }, {})

export const story = { name: 'Dovetail/FieldPresence/People' }

export const template = <template>
  <Surface @title="The users in the fields of a form: two users in the title, no user in the date">
    <div style="display: grid; gap: 1rem; max-width: 24rem">
      <div style="display: grid; gap: 0.375rem">
        <div
          style="display: flex; justify-content: space-between; align-items: center; gap: 0.5rem"
        >
          <Label for="fp-title">Title</Label>
          <FieldPresence @presence={{presence}} @field="title" />
        </div>
        <Input id="fp-title" value="Plan" />
      </div>
      <div style="display: grid; gap: 0.375rem">
        <div
          style="display: flex; justify-content: space-between; align-items: center; gap: 0.5rem"
        >
          <Label for="fp-due">Due date</Label>
          <FieldPresence @presence={{presence}} @field="due" />
        </div>
        <Input id="fp-due" value="2026-12-24" />
      </div>
    </div>
  </Surface>
</template>
