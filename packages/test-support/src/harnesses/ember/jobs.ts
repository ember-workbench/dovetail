import { ByTestId, Harness, testId } from '@harnessed-ts/core'
import type { Query } from '@harnessed-ts/core'
import { DovetailHarness } from '../../dovetail-harness'

const textOf = async (query: Query): Promise<string | null> =>
  (await query.isAbsent()) ? null : (await query.text()).trim()

/**
 * `<Dovetail::JobProgress>`: one job. `state()` is the state of the job: `queued`, `running`,
 * `succeeded`, `failed` or `cancelled`.
 */
@Harness({ host: testId('dovetail-job') })
export class JobProgressHarness extends DovetailHarness {
  @ByTestId('dovetail-job-name') private accessor nameText!: Query
  @ByTestId('dovetail-job-state') private accessor stateBadge!: Query
  @ByTestId('dovetail-job-message') private accessor messageText!: Query
  @ByTestId('dovetail-job-units') private accessor unitsText!: Query
  @ByTestId('dovetail-job-percent') private accessor percentText!: Query
  @ByTestId('dovetail-job-error') private accessor errorText!: Query
  @ByTestId('dovetail-job-log-line') private accessor logLines!: Query
  @ByTestId('dovetail-job-more') private accessor moreContent!: Query
  @ByTestId('dovetail-job-status') private accessor statusRegion!: Query
  @ByTestId('dovetail-job-cancel') private accessor cancelButton!: Query

  /** The name of the job, as "Export". */
  async name(): Promise<string> {
    return (await this.nameText.text()).trim()
  }

  /** The text of the state, as "Running" or "Done". */
  async stateLabel(): Promise<string> {
    return (await this.stateBadge.text()).trim()
  }

  /** The step in work, as "Row 5". Null when the job has none. */
  async message(): Promise<string | null> {
    return textOf(this.messageText)
  }

  /** The units that are done, as "5 of 20". Null when the job does not count. */
  async units(): Promise<string | null> {
    return textOf(this.unitsText)
  }

  /** The part that is done, as "25%". Null when the job cannot tell. */
  async percent(): Promise<string | null> {
    return textOf(this.percentText)
  }

  /** The error of a failed job. Null when the job has none. */
  async error(): Promise<string | null> {
    return textOf(this.errorText)
  }

  /** The log lines that show, the oldest first. */
  async log(): Promise<string[]> {
    return (await this.logLines.texts()).map(line => line.trim())
  }

  /** The text of the content that the block of the app added, as a link. Null with no block. */
  async more(): Promise<string | null> {
    return textOf(this.moreContent)
  }

  /** The text of the hidden live region, as "Export: Done". */
  async announcement(): Promise<string> {
    return (await this.statusRegion.text()).trim()
  }

  /** True when the job has a Cancel button. */
  async canCancel(): Promise<boolean> {
    return !(await this.cancelButton.isAbsent())
  }

  async cancel(): Promise<void> {
    await this.cancelButton.click()
  }
}

/** `<Dovetail::JobList>`: the jobs of a user or a team. `state()` is `empty` or `ready`. */
@Harness({ host: testId('dovetail-job-list') })
export class JobListHarness extends DovetailHarness {
  @ByTestId('dovetail-job-name') private accessor nameTexts!: Query
  @ByTestId('dovetail-job-list-empty') private accessor emptyState!: Query
  @ByTestId('dovetail-jobs-dismiss') private accessor dismissButton!: Query

  /** The job at `index`, top to bottom. */
  job(index: number): JobProgressHarness {
    return this.childHarness(JobProgressHarness).nth(index)
  }

  /** The names of the jobs, top to bottom. */
  async names(): Promise<string[]> {
    return (await this.nameTexts.texts()).map(name => name.trim())
  }

  /** The states of the jobs, top to bottom. */
  async states(): Promise<(string | null)[]> {
    return this.childHarness(JobProgressHarness).map(job => job.state())
  }

  /** The text of the empty state, or null when the list has jobs. */
  async emptyText(): Promise<string | null> {
    if (await this.emptyState.isAbsent()) return null
    return (await this.emptyState.text()).replace(/\s+/g, ' ').trim()
  }

  /** True when the "Clear finished" button is there. */
  async canDismissFinished(): Promise<boolean> {
    return !(await this.dismissButton.isAbsent())
  }

  async dismissFinished(): Promise<void> {
    await this.dismissButton.click()
  }
}
