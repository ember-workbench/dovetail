import Component from '@glimmer/component'
import { Empty } from '@ember-joinery/ember'
import type { TileResource } from '@dovetail-ts/protocol'
import Tile from './tile.gts'
import { translate, type Translate } from '../../i18n.ts'
import { messages } from '../../messages.ts'

export interface TileGridSignature {
  Args: {
    /** The tiles, as `LiveTiles.tiles` gives them (`dovetail.tiles(this, rooms)`). */
    tiles: readonly TileResource[]
    /** The text of a number of a tile. The default groups the digits. */
    format?: (value: number, tile: TileResource) => string
    /** The name of the dashboard for a screen reader. Default: "Dashboard". */
    label?: string
  }
  Blocks: {
    /** More content below the number of each tile, as a link to a report. */
    default: [tile: TileResource]
  }
  Element: HTMLElement
}

/**
 * The tiles of a dashboard, live, in a grid that puts as many columns as its width has room
 * for. Its `data-state` is `empty` or `ready`.
 */
export default class TileGrid extends Component<TileGridSignature> {
  t: Translate = (message, values) => translate(this, message, values)

  get label(): string {
    return this.args.label ?? this.t(messages.tileGridLabel)
  }

  <template>
    <section
      aria-label={{this.label}}
      data-test-dovetail-tile-grid
      data-state={{if @tiles.length 'ready' 'empty'}}
      style='color:var(--foreground)'
      ...attributes
    >
      {{#if @tiles.length}}
        <ul
          style='display:grid;grid-template-columns:repeat(auto-fill,minmax(11rem,1fr));gap:0.75rem;margin:0;padding:0;list-style:none'
        >
          {{#each @tiles key='id' as |tile|}}
            <li style='display:grid'>
              {{#if (has-block)}}
                <Tile @tile={{tile}} @format={{@format}} as |current|>{{yield current}}</Tile>
              {{else}}
                <Tile @tile={{tile}} @format={{@format}} />
              {{/if}}
            </li>
          {{/each}}
        </ul>
      {{else}}
        <Empty data-test-dovetail-tile-grid-empty as |e|>
          <e.Header>
            <e.Title>{{this.t messages.tileGridEmptyTitle}}</e.Title>
            <e.Description>{{this.t messages.tileGridEmptyDescription}}</e.Description>
          </e.Header>
        </Empty>
      {{/if}}
    </section>
  </template>
}
