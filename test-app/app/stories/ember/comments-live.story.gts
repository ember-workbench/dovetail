// Comments on a live in-page server: the same note as Ana sees it and as Ben sees it. A comment
// of one user shows for the other user at once.
import { Comments } from '@dovetail-ts/ember'
import { CommentDemo, PEOPLE, formatTime } from './comments.ts'
import Surface from './surface.gts'

const demo = new CommentDemo()
void demo.seed()

export const story = { name: 'Dovetail/Comments/Live' }

export const template = <template>
  <Surface
    @title="Comments on a live in-page server: the same note as Ana sees it and as Ben sees it"
  >
    <div
      style="display: grid; grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr)); gap: 1rem"
    >
      <div style="display: grid; gap: 0.5rem; align-content: start">
        <h3 style="margin: 0; font-size: 0.875rem">Ana</h3>
        <Comments
          aria-label="Comments, for Ana"
          @comments={{demo.ana}}
          @people={{PEOPLE}}
          @formatTime={{formatTime}}
        />
      </div>
      <div style="display: grid; gap: 0.5rem; align-content: start">
        <h3 style="margin: 0; font-size: 0.875rem">Ben</h3>
        <Comments
          aria-label="Comments, for Ben"
          @comments={{demo.ben}}
          @people={{PEOPLE}}
          @formatTime={{formatTime}}
        />
      </div>
    </div>
  </Surface>
</template>
