// The comments of a record as Ana sees them: a thread with a reply that mentions her, and a
// resolved thread.
import { Comments } from '@dovetail-ts/ember'
import { CommentDemo, PEOPLE, formatTime } from './comments.ts'
import Surface from './surface.gts'

const demo = new CommentDemo()
void demo.seed()

export const story = { name: 'Dovetail/Comments/Threads' }

export const template = <template>
  <Surface @title="Two threads: one with a reply, and one that is resolved">
    <Comments @comments={{demo.ana}} @people={{PEOPLE}} @formatTime={{formatTime}} />
  </Surface>
</template>
