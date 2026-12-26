import Component from '@glimmer/component'
import type { TOC } from '@ember/component/template-only'
import { Badge, Card } from '@ember-joinery/ember'
import { tileDelta } from '@dovetail-ts/protocol'
import type { TileDelta, TileResource, TileStatus } from '@dovetail-ts/protocol'
import { formatTileValue, sparkline } from '../../tiles.ts'
import { VISUALLY_HIDDEN } from '../../-private/visually-hidden.ts'
import { translate, type Translate } from '../../i18n.ts'
import { messages } from '../../messages.ts'

export interface TileSignature {
  Args: {
    /** The tile: one of `LiveTiles.tiles`, or a `tile` resource from another source. */
    tile: TileResource
    /**
     * The text of a number: the value, and the change from the value before. The default groups
     * the digits in the language of the browser, with two decimal places at most.
     */
    format?: (value: number, tile: TileResource) => string
  }
  Blocks: {
    /** More content below the number, as a link to a report. */
    default: [tile: TileResource]
  }
  Element: HTMLElement
}

const STATUS_MESSAGES = {
  ok: messages.tileOk,
  warn: messages.tileWarn,
  critical: messages.tileCritical,
}

const DELTA_MESSAGES = { up: messages.tileUp, down: messages.tileDown, flat: messages.tileFlat }

const SIGNS = { up: '+', down: '−', flat: '' }

/** The size of the box of the small chart, in the units of its `viewBox`. */
const CHART = { width: 120, height: 28 }

/** The value of a tile, with its unit. */
const TileNumber: TOC<{ Args: { value: string; unit: string | null } }> = <template>
  <p style='display:flex;align-items:baseline;gap:0.25rem;margin:0'>
    <span
      style='font-size:1.75rem;font-weight:600;line-height:1.2;font-variant-numeric:tabular-nums'
      data-test-dovetail-tile-value
    >{{@value}}</span>
    {{#if @unit}}
      <span
        style='font-size:0.875rem;color:var(--muted-foreground)'
        data-test-dovetail-tile-unit
      >{{@unit}}</span>
    {{/if}}
  </p>
</template>

/** The small chart of the last values. */
const TileChart: TOC<{ Args: { points: string } }> = <template>
  <svg
    viewBox='0 -2 120 32'
    preserveAspectRatio='none'
    aria-hidden='true'
    style='display:block;width:100%;height:2rem;color:var(--primary)'
    data-test-dovetail-tile-chart
  >
    <polyline
      points={{@points}}
      fill='none'
      stroke='currentColor'
      stroke-width='1.5'
      stroke-linecap='round'
      stroke-linejoin='round'
      vector-effect='non-scaling-stroke'
    />
  </svg>
</template>

/**
 * One number of a dashboard: its label, its value and unit, the change from the value before,
 * a small chart of the last values, and its status. Its `data-state` is the status of the
 * tile: `ok`, `warn`, `critical`, or `none`. A hidden live region says each change of the
 * status, but not each change of the value.
 */
export default class Tile extends Component<TileSignature> {
  t: Translate = (message, values) => translate(this, message, values)

  get status(): TileStatus | null {
    return this.args.tile.attributes.status
  }

  get state(): TileStatus | 'none' {
    return this.status ?? 'none'
  }

  get statusLabel(): string {
    return this.status ? this.t(STATUS_MESSAGES[this.status]) : ''
  }

  /** A tile that is OK shows no badge: only a tile that needs a look has one. */
  get alert(): boolean {
    return this.status === 'warn' || this.status === 'critical'
  }

  get announcement(): string {
    if (!this.status) return ''
    const { label } = this.args.tile.attributes
    return this.t(messages.tileStatus, { label, status: this.statusLabel })
  }

  format = (value: number): string =>
    this.args.format?.(value, this.args.tile) ?? formatTileValue(value)

  get value(): string {
    const { value } = this.args.tile.attributes
    return typeof value === 'number' ? this.format(value) : formatTileValue(value)
  }

  get delta(): TileDelta | null {
    return tileDelta(this.args.tile)
  }

  /** The change as "+12 (+10%)". The percentage is absent when the value before is 0. */
  get deltaText(): string {
    const { delta } = this
    if (!delta) return ''
    const sign = SIGNS[delta.direction]
    const change = `${sign}${this.format(Math.abs(delta.change))}`
    if (delta.percent === null) return change
    return `${change} (${sign}${formatTileValue(Math.round(Math.abs(delta.percent) * 10) / 10)}%)`
  }

  /** The change for a screen reader, as "Up 12 from the value before". */
  get deltaLabel(): string {
    const { delta } = this
    if (!delta) return ''
    const change = this.format(Math.abs(delta.change))
    return this.t(DELTA_MESSAGES[delta.direction], { change })
  }

  get points(): string {
    return sparkline(this.args.tile.attributes.series, CHART.width, CHART.height)
  }

  <template>
    <Card
      @as='article'
      @size='sm'
      aria-label={{@tile.attributes.label}}
      data-test-dovetail-tile
      data-state={{this.state}}
      ...attributes
      as |c|
    >
      <c.Content style='display:grid;gap:0.25rem'>
        <div style='display:flex;align-items:center;justify-content:space-between;gap:0.5rem'>
          <span
            style='font-size:0.8125rem;color:var(--muted-foreground)'
            data-test-dovetail-tile-label
          >{{@tile.attributes.label}}</span>
          {{#if this.alert}}
            <Badge @variant='outline' data-test-dovetail-tile-status>{{this.statusLabel}}</Badge>
          {{/if}}
        </div>
        <TileNumber @value={{this.value}} @unit={{@tile.attributes.unit}} />
        {{#if this.delta}}
          <p
            style='margin:0;font-size:0.8125rem;color:var(--muted-foreground);font-variant-numeric:tabular-nums'
            data-direction={{this.delta.direction}}
            data-test-dovetail-tile-delta
          >
            <span aria-hidden='true' data-test-dovetail-tile-delta-text>{{this.deltaText}}</span>
            <span
              style={{VISUALLY_HIDDEN}}
              data-test-dovetail-tile-delta-label
            >{{this.deltaLabel}}</span>
          </p>
        {{/if}}
        {{#if this.points}}
          <TileChart @points={{this.points}} />
        {{/if}}
        {{#if @tile.attributes.description}}
          <p
            style='margin:0;font-size:0.8125rem;color:var(--muted-foreground)'
            data-test-dovetail-tile-description
          >{{@tile.attributes.description}}</p>
        {{/if}}
        {{#if (has-block)}}
          <div data-test-dovetail-tile-more>{{yield @tile}}</div>
        {{/if}}
        <p
          role='status'
          style={{VISUALLY_HIDDEN}}
          data-test-dovetail-tile-announcement
        >{{this.announcement}}</p>
      </c.Content>
    </Card>
  </template>
}
