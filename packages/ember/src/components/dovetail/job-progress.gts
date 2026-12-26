import Component from '@glimmer/component'
import type { TOC } from '@ember/component/template-only'
import { fn } from '@ember/helper'
import { on } from '@ember/modifier'
import { Badge, Button, Progress } from '@ember-joinery/ember'
import { isFinished } from '@dovetail-ts/protocol'
import type { JobResource, JobState } from '@dovetail-ts/protocol'
import { jobLabel, jobPercent } from '../../jobs.ts'
import { VISUALLY_HIDDEN } from '../../-private/visually-hidden.ts'
import { translate, type Translate } from '../../i18n.ts'
import { messages } from '../../messages.ts'

export interface JobProgressSignature {
  Args: {
    /** The job: one of `LiveJobs.jobs`, or a `job` resource from another source. */
    job: JobResource
    /** The name of the job for a person. The default makes "Nightly report" from `nightly_report`. */
    describe?: (job: JobResource) => string
    /** Shows the last lines of the log: `true` for 5 lines, or the number of lines. */
    log?: boolean | number
    /**
     * With it, a job in work has a Cancel button, which calls it with the job. The app asks its
     * server to stop the work: the component does not change the job.
     */
    onCancel?: (job: JobResource) => unknown
  }
  Blocks: {
    /** More content below the status, as a link to the result of a job that succeeded. */
    default: [job: JobResource]
  }
  Element: HTMLElement
}

const STATE_MESSAGES = {
  queued: messages.jobQueued,
  running: messages.jobRunning,
  succeeded: messages.jobSucceeded,
  failed: messages.jobFailed,
  cancelled: messages.jobCancelled,
}

const BADGES = {
  queued: 'outline',
  running: 'secondary',
  succeeded: 'default',
  // Not `destructive`: its text has too little contrast at this size. The error text is red.
  failed: 'outline',
  cancelled: 'outline',
} as const

/** The step in work, the units and the percentage of a job. */
const JobDetail: TOC<{ Args: { view: JobProgress; job: JobResource } }> = <template>
  <p
    style='display:flex;gap:0.75rem;margin:0;font-size:0.8125rem;color:var(--muted-foreground)'
    data-test-dovetail-job-detail
  >
    {{#if @job.attributes.message}}
      <span style='flex:1' data-test-dovetail-job-message>{{@job.attributes.message}}</span>
    {{/if}}
    {{#if @view.units}}
      <span data-test-dovetail-job-units>{{@view.units}}</span>
    {{/if}}
    {{#if @view.percentLabel}}
      <span data-test-dovetail-job-percent>{{@view.percentLabel}}</span>
    {{/if}}
  </p>
</template>

/** The last lines of the log of a job. */
const JobLog: TOC<{ Args: { label: string; lines: readonly string[] } }> = <template>
  <ol
    aria-label={{@label}}
    style='margin:0;padding:0.5rem;list-style:none;border-radius:0.375rem;background:var(--muted);font-family:ui-monospace,monospace;font-size:0.75rem;overflow-wrap:anywhere'
    data-test-dovetail-job-log
  >
    {{#each @lines as |line|}}
      <li data-test-dovetail-job-log-line>{{line}}</li>
    {{/each}}
  </ol>
</template>

/**
 * One job: its name, its state, a progress bar, the step in work, and the error of a failed
 * job. Its `data-state` is the state of the job. A hidden live region says each change of the
 * state, but not each step of the progress.
 */
export default class JobProgress extends Component<JobProgressSignature> {
  t: Translate = (message, values) => translate(this, message, values)

  get state(): JobState {
    return this.args.job.attributes.state
  }

  get name(): string {
    return this.args.describe?.(this.args.job) ?? jobLabel(this.args.job.attributes.name)
  }

  get stateLabel(): string {
    return this.t(STATE_MESSAGES[this.state])
  }

  get badge() {
    return BADGES[this.state]
  }

  /** With `@onCancel`, a job in work has the button. */
  get canCancel(): boolean {
    return Boolean(this.args.onCancel) && !isFinished(this.state)
  }

  /** The bar shows for a running job, and stays full for a job that succeeded. */
  get hasBar(): boolean {
    return this.state === 'running' || this.state === 'succeeded'
  }

  get percent(): number | null {
    return jobPercent(this.args.job)
  }

  get percentLabel(): string {
    return this.percent === null ? '' : this.t(messages.jobPercent, { percent: this.percent })
  }

  get units(): string {
    const { done, total } = this.args.job.attributes
    return done === null || total === null ? '' : this.t(messages.jobUnits, { done, total })
  }

  get announcement(): string {
    return this.t(messages.jobStatus, { name: this.name, state: this.stateLabel })
  }

  get logLabel(): string {
    return this.t(messages.jobLogLabel, { name: this.name })
  }

  /** The last lines of the log that show. */
  get lines(): string[] {
    const { log } = this.args
    if (!log) return []
    return this.args.job.attributes.log.slice(-(log === true ? 5 : Math.max(1, log)))
  }

  cancel = (job: JobResource) => void this.args.onCancel?.(job)

  <template>
    <article
      aria-label={{this.name}}
      data-test-dovetail-job
      data-state={{this.state}}
      style='display:grid;gap:0.375rem;color:var(--foreground)'
      ...attributes
    >
      <header style='display:flex;align-items:center;justify-content:space-between;gap:0.5rem'>
        <span
          style='font-size:0.875rem;font-weight:500'
          data-test-dovetail-job-name
        >{{this.name}}</span>
        <span style='display:inline-flex;align-items:center;gap:0.5rem'>
          <Badge @variant={{this.badge}} data-test-dovetail-job-state>{{this.stateLabel}}</Badge>
          {{#if this.canCancel}}
            <Button
              @variant='ghost'
              @size='sm'
              type='button'
              data-test-dovetail-job-cancel
              {{on 'click' (fn this.cancel @job)}}
            >{{this.t messages.jobCancel}}</Button>
          {{/if}}
        </span>
      </header>
      {{#if this.hasBar}}
        <Progress @value={{this.percent}} aria-label={{this.name}} />
      {{/if}}
      <JobDetail @view={{this}} @job={{@job}} />
      {{#if @job.attributes.error}}
        <p
          style='margin:0;font-size:0.8125rem;color:var(--destructive)'
          data-test-dovetail-job-error
        >{{@job.attributes.error}}</p>
      {{/if}}
      {{#if this.lines.length}}
        <JobLog @label={{this.logLabel}} @lines={{this.lines}} />
      {{/if}}
      {{#if (has-block)}}
        <div data-test-dovetail-job-more>{{yield @job}}</div>
      {{/if}}
      <p
        role='status'
        style={{VISUALLY_HIDDEN}}
        data-test-dovetail-job-status
      >{{this.announcement}}</p>
    </article>
  </template>
}
