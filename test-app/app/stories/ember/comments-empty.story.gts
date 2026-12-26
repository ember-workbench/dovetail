// The comments of a record with no comment: the empty state, and the field to write the first.
import { Comments } from '@dovetail-ts/ember'
import { CommentDemo, formatTime } from './comments.ts'
import Surface from './surface.gts'

const demo = new CommentDemo()

export const story = { name: 'Dovetail/Comments/Empty' }

export const template = <template>
  <Surface @title="A record with no comment">
    <Comments @comments={{demo.ana}} @formatTime={{formatTime}} />
  </Surface>
</template>
