import Component from '@glimmer/component'
import { on } from '@ember/modifier'
import { Button } from '@ember-joinery/ember'
import { isFinished } from '@dovetail-ts/protocol'
import type { JobResource } from '@dovetail-ts/protocol'
import JobProgress from './job-progress.gts'
import EmptyNotice from '../../-private/empty-notice.gts'
import { translate, type Translate } from '../../i18n.ts'
import { messages } from '../../messages.ts'

export interface JobListSignature {
  Args: {
    /** The jobs, as `LiveJobs.jobs` gives them (`dovetail.jobs(this, rooms)`). */
    jobs: readonly JobResource[]
    /** The name of a job for a person. The default makes "Nightly report" from `nightly_report`. */
    describe?: (job: JobResource) => string
    /** Shows the last lines of the log of each job: `true` for 5 lines, or the number of lines. */
    log?: boolean | number
    /** With it, each job in work has a Cancel button, which calls it with the job. */
    onCancel?: (job: JobResource) => unknown
    /**
     * With it, a list with finished jobs has a "Clear finished" button, which calls it. Give
     * `live.dismissFinished` of a `LiveJobs`.
     */
    onDismissFinished?: () => unknown
  }
  Blocks: {
    /** More content below the status of each job, as a link to its result. */
    default: [job: JobResource]
  }
  Element: HTMLElement
}

/**
 * The jobs of a user or a team, live: each one with its state and its progress. Its
 * `data-state` is `empty` or `ready`.
 */
export default class JobList extends Component<JobListSignature> {
  t: Translate = (message, values) => translate(this, message, values)

  /** With `@onDismissFinished`, a list with finished jobs has the button. */
  get canDismiss(): boolean {
    const { jobs, onDismissFinished } = this.args
    return Boolean(onDismissFinished) && jobs.some(job => isFinished(job.attributes.state))
  }

  dismissFinished = () => void this.args.onDismissFinished?.()

  <template>
    <section
      aria-label={{this.t messages.jobListLabel}}
      data-test-dovetail-job-list
      data-state={{if @jobs.length 'ready' 'empty'}}
      style='display:grid;gap:0.75rem;color:var(--foreground)'
      ...attributes
    >
      {{#if @jobs.length}}
        <ul style='display:grid;gap:1rem;margin:0;padding:0;list-style:none'>
          {{#each @jobs key='id' as |job|}}
            <li>
              {{#if (has-block)}}
                <JobProgress
                  @job={{job}}
                  @describe={{@describe}}
                  @log={{@log}}
                  @onCancel={{@onCancel}}
                  as |current|
                >{{yield current}}</JobProgress>
              {{else}}
                <JobProgress
                  @job={{job}}
                  @describe={{@describe}}
                  @log={{@log}}
                  @onCancel={{@onCancel}}
                />
              {{/if}}
            </li>
          {{/each}}
        </ul>
        {{#if this.canDismiss}}
          <Button
            @variant='outline'
            @size='sm'
            type='button'
            style='justify-self:start'
            data-test-dovetail-jobs-dismiss
            {{on 'click' this.dismissFinished}}
          >{{this.t messages.jobListDismiss}}</Button>
        {{/if}}
      {{else}}
        <EmptyNotice
          @title={{this.t messages.jobListEmptyTitle}}
          @description={{this.t messages.jobListEmptyDescription}}
          data-test-dovetail-job-list-empty
        />
      {{/if}}
    </section>
  </template>
}
