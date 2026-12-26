import type { TOC } from '@ember/component/template-only'
import { Empty } from '@ember-joinery/ember'

/** What a list shows when it has nothing: a title and a description. */
const EmptyNotice: TOC<{
  Args: { title: string; description: string }
  Element: HTMLElement
}> = <template>
  <Empty ...attributes as |e|>
    <e.Header>
      <e.Title>{{@title}}</e.Title>
      <e.Description>{{@description}}</e.Description>
    </e.Header>
  </Empty>
</template>

export default EmptyNotice
