import { ByTestId, Harness, testId } from '@harnessed-ts/core'
import type { Query } from '@harnessed-ts/core'
import { DovetailHarness } from '../../dovetail-harness'

/** One event of the audit trail. `state()` is `ok` or `broken`. */
@Harness({ host: testId('dovetail-audit-event') })
export class AuditEventHarness extends DovetailHarness {
  @ByTestId('dovetail-audit-title') private accessor titleText!: Query
  @ByTestId('dovetail-audit-time') private accessor timeText!: Query
  @ByTestId('dovetail-audit-summary') private accessor summaryText!: Query
  @ByTestId('dovetail-audit-change') private accessor changeTexts!: Query

  /** Who did what to which record, as "Ana updated note 1". */
  async title(): Promise<string> {
    return (await this.titleText.text()).trim()
  }

  /** The text of the time. */
  async time(): Promise<string> {
    return (await this.timeText.text()).trim()
  }

  /** The time as the event has it: an ISO 8601 date-time. */
  async at(): Promise<string | null> {
    return this.timeText.attribute('datetime')
  }

  /** The line of the app for a person. Null when the event has none. */
  async summary(): Promise<string | null> {
    if (await this.summaryText.isAbsent()) return null
    return (await this.summaryText.text()).replace(/^\s*·\s*/, '').trim()
  }

  /** The changed fields, as "title: Plan → Plan B". */
  async changes(): Promise<string[]> {
    return (await this.changeTexts.texts()).map(text => text.trim())
  }
}

/**
 * `<Dovetail::AuditTrail>`: who did what to a record, the newest first. `state()` is `empty`,
 * `loading` or `ready`.
 */
@Harness({ host: testId('dovetail-audit-trail') })
export class AuditTrailHarness extends DovetailHarness {
  @ByTestId('dovetail-audit-title') private accessor titleTexts!: Query
  @ByTestId('dovetail-audit-empty') private accessor emptyState!: Query
  @ByTestId('dovetail-audit-load-older') private accessor loadOlderButton!: Query

  /** The event at `index`, the newest first. */
  event(index: number): AuditEventHarness {
    return this.childHarness(AuditEventHarness).nth(index)
  }

  /** The titles of the events, the newest first. */
  async titles(): Promise<string[]> {
    return (await this.titleTexts.texts()).map(text => text.trim())
  }

  /** The state of each event: `ok`, or `broken` for one that does not match its hash. */
  async states(): Promise<(string | null)[]> {
    return this.childHarness(AuditEventHarness).map(event => event.state())
  }

  /** The text of the empty state, or null when the trail has events. */
  async emptyText(): Promise<string | null> {
    if (await this.emptyState.isAbsent()) return null
    return (await this.emptyState.text()).replace(/\s+/g, ' ').trim()
  }

  /** True when the "Load older" button is there. */
  async hasMore(): Promise<boolean> {
    return !(await this.loadOlderButton.isAbsent())
  }

  async loadOlder(): Promise<void> {
    await this.loadOlderButton.click()
  }
}
