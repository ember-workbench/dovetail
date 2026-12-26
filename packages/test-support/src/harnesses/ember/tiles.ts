import { ByTestId, Harness, testId } from '@harnessed-ts/core'
import type { Query } from '@harnessed-ts/core'
import { DovetailHarness } from '../../dovetail-harness'

const clean = (text: string) => text.replace(/\s+/g, ' ').trim()

const textOf = async (query: Query): Promise<string | null> =>
  (await query.isAbsent()) ? null : clean(await query.text())

/**
 * `<Dovetail::Tile>`: one number of a dashboard. `state()` is the status of the tile: `ok`,
 * `warn`, `critical`, or `none`.
 */
@Harness({ host: testId('dovetail-tile') })
export class TileHarness extends DovetailHarness {
  @ByTestId('dovetail-tile-label') private accessor labelText!: Query
  @ByTestId('dovetail-tile-value') private accessor valueText!: Query
  @ByTestId('dovetail-tile-unit') private accessor unitText!: Query
  @ByTestId('dovetail-tile-status') private accessor statusBadge!: Query
  @ByTestId('dovetail-tile-delta') private accessor deltaLine!: Query
  @ByTestId('dovetail-tile-delta-text') private accessor deltaText!: Query
  @ByTestId('dovetail-tile-delta-label') private accessor deltaLabelText!: Query
  @ByTestId('dovetail-tile-chart') private accessor chart!: Query
  @ByTestId('dovetail-tile-description') private accessor descriptionText!: Query
  @ByTestId('dovetail-tile-more') private accessor moreContent!: Query
  @ByTestId('dovetail-tile-announcement') private accessor statusRegion!: Query

  /** The label of the tile, as "Orders today". */
  async label(): Promise<string> {
    return clean(await this.labelText.text())
  }

  /** The value as it shows, as "1,204" or "Open". */
  async value(): Promise<string> {
    return clean(await this.valueText.text())
  }

  /** The unit after the value, as "ms". Null when the tile has none. */
  async unit(): Promise<string | null> {
    return textOf(this.unitText)
  }

  /** The text of the status badge, as "Warning". Null for a tile that is OK or has no status. */
  async statusLabel(): Promise<string | null> {
    return textOf(this.statusBadge)
  }

  /** The change from the value before, as "+12 (+10%)". Null when the tile has no value before. */
  async delta(): Promise<string | null> {
    return textOf(this.deltaText)
  }

  /** The change for a screen reader, as "Up 12 from the value before". Null with no change line. */
  async deltaLabel(): Promise<string | null> {
    return textOf(this.deltaLabelText)
  }

  /** The direction of the change: `up`, `down` or `flat`. Null with no change line. */
  async direction(): Promise<string | null> {
    if (await this.deltaLine.isAbsent()) return null
    return this.deltaLine.attribute('data-direction')
  }

  /** True when the tile shows the small chart of its last values. */
  async hasChart(): Promise<boolean> {
    return !(await this.chart.isAbsent())
  }

  /** The line below the number, as "The last 24 hours". Null when the tile has none. */
  async description(): Promise<string | null> {
    return textOf(this.descriptionText)
  }

  /** The text of the content that the block of the app added, as a link. Null with no block. */
  async more(): Promise<string | null> {
    return textOf(this.moreContent)
  }

  /** The text of the hidden live region, as "Latency: Warning". Empty with no status. */
  async announcement(): Promise<string> {
    return clean(await this.statusRegion.text())
  }
}

/** `<Dovetail::TileGrid>`: the tiles of a dashboard. `state()` is `empty` or `ready`. */
@Harness({ host: testId('dovetail-tile-grid') })
export class TileGridHarness extends DovetailHarness {
  @ByTestId('dovetail-tile-label') private accessor labelTexts!: Query
  @ByTestId('dovetail-tile-value') private accessor valueTexts!: Query
  @ByTestId('dovetail-tile-grid-empty') private accessor emptyState!: Query

  /** The tile at `index`, in the order of the dashboard. */
  tile(index: number): TileHarness {
    return this.childHarness(TileHarness).nth(index)
  }

  /** The labels of the tiles, in the order of the dashboard. */
  async labels(): Promise<string[]> {
    return (await this.labelTexts.texts()).map(clean)
  }

  /** The values of the tiles as they show, in the order of the dashboard. */
  async values(): Promise<string[]> {
    return (await this.valueTexts.texts()).map(clean)
  }

  /** The statuses of the tiles, in the order of the dashboard. */
  async statuses(): Promise<(string | null)[]> {
    return this.childHarness(TileHarness).map(tile => tile.state())
  }

  /** The name of the dashboard for a screen reader. */
  async name(): Promise<string | null> {
    return this.self.attribute('aria-label')
  }

  /** The text of the empty state, or null when the grid has tiles. */
  async emptyText(): Promise<string | null> {
    return textOf(this.emptyState)
  }
}
