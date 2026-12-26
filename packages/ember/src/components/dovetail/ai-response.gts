import Component from '@glimmer/component'
import { fn } from '@ember/helper'
import { on } from '@ember/modifier'
import { Button } from '@ember-joinery/ember'
import type { AiResponseResource, AiResponseState } from '@dovetail-ts/protocol'
import { VISUALLY_HIDDEN } from '../../-private/visually-hidden.ts'
import { translate, type Translate } from '../../i18n.ts'
import { messages } from '../../messages.ts'

export interface AiResponseSignature {
  Args: {
    /** The response: one of `LiveAiResponses.responses`, with its whole text until now. */
    response: AiResponseResource
    /** The name of the response for a screen reader. The default is "AI response". */
    label?: string
    /**
     * With it, a response in work has a Stop button, which calls it with the response. Give it
     * `{{fn responses.cancel response.id}}`, or ask your server in another way: the component
     * does not change the response.
     */
    onCancel?: (response: AiResponseResource) => unknown
  }
  Blocks: {
    /**
     * Shows the text in the place of the plain text, as with a Markdown component. It gets the
     * whole text until now, and the response.
     */
    default: [text: string, response: AiResponseResource]
  }
  Element: HTMLElement
}

const STATUS = {
  streaming: messages.aiStatusStreaming,
  done: messages.aiStatusDone,
  failed: messages.aiFailed,
  cancelled: messages.aiCancelled,
}

/**
 * One AI response: its text as the model writes it, a Stop button, and the end (stopped, or the
 * error). Its `data-state` is the state of the response. The text is plain text: the component
 * never reads it as HTML. A hidden live region says the start and the end, but not each word.
 */
export default class AiResponse extends Component<AiResponseSignature> {
  t: Translate = (message, values) => translate(this, message, values)

  get state(): AiResponseState {
    return this.args.response.attributes.state
  }

  get label(): string {
    return this.args.label ?? this.t(messages.aiLabel)
  }

  get text(): string {
    return this.args.response.attributes.text ?? ''
  }

  get streaming(): boolean {
    return this.state === 'streaming'
  }

  get busy(): 'true' | 'false' {
    return this.streaming ? 'true' : 'false'
  }

  /** The note of the end: stopped, failed, or stopped at the maximum length. */
  get note(): string {
    if (this.state === 'cancelled') return this.t(messages.aiCancelled)
    if (this.state === 'failed') return this.t(messages.aiFailed)
    return this.args.response.attributes.stopReason === 'max_length'
      ? this.t(messages.aiTooLong)
      : ''
  }

  get announcement(): string {
    return this.t(STATUS[this.state])
  }

  cancel = (response: AiResponseResource) => void this.args.onCancel?.(response)

  <template>
    <article
      aria-label={{this.label}}
      aria-busy={{this.busy}}
      data-test-dovetail-ai-response
      data-state={{this.state}}
      style='display:grid;gap:0.5rem;color:var(--foreground)'
      ...attributes
    >
      <div
        style='font-size:0.875rem;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere'
        data-test-dovetail-ai-text
      >{{#if (has-block)}}{{yield this.text @response}}{{else}}{{this.text}}{{/if}}</div>
      {{#if this.streaming}}
        <p
          style='display:flex;align-items:center;gap:0.5rem;margin:0;font-size:0.8125rem;color:var(--muted-foreground)'
        >
          <span aria-hidden='true' data-test-dovetail-ai-streaming>{{this.t
              messages.aiStreaming
            }}</span>
          {{#if @onCancel}}
            <Button
              @variant='outline'
              @size='sm'
              type='button'
              data-test-dovetail-ai-stop
              {{on 'click' (fn this.cancel @response)}}
            >{{this.t messages.aiStop}}</Button>
          {{/if}}
        </p>
      {{/if}}
      {{#if this.note}}
        <p
          style='margin:0;font-size:0.8125rem;color:var(--muted-foreground)'
          data-test-dovetail-ai-note
        >{{this.note}}</p>
      {{/if}}
      {{#if @response.attributes.error}}
        <p
          style='margin:0;font-size:0.8125rem;color:var(--destructive)'
          data-test-dovetail-ai-error
        >{{@response.attributes.error}}</p>
      {{/if}}
      <p
        role='status'
        style={{VISUALLY_HIDDEN}}
        data-test-dovetail-ai-status
      >{{this.announcement}}</p>
    </article>
  </template>
}
