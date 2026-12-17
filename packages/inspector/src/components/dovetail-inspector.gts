import Component from '@glimmer/component'
import type Owner from '@ember/owner'
import type { TOC } from '@ember/component/template-only'
import { registerDestructor } from '@ember/destroyable'
import { Badge, Card } from '@ember-joinery/ember'
import type { Connection, LedgerError, PresencePeer } from '@dovetail-ts/core'
import { InspectorModel } from '../model.ts'
import type {
  DocLike,
  InspectorSnapshot,
  InspectorDoc,
  InspectorRoom,
  InspectorSources,
  PresenceLike,
  SyncLike,
} from '../model.ts'

export interface DovetailInspectorSignature {
  Args: {
    /** The `dovetail` service of `@dovetail-ts/ember`. */
    dovetail?: InspectorSources['dovetail']
    /** A connection, in place of the one of the service. */
    connection?: Connection | undefined
    /** A sync client, in place of the one of the service. */
    sync?: SyncLike | undefined
    /** The presence rooms to show, for example `dovetail.presence(owner, room)`. */
    presence?: readonly PresenceLike[]
    /** The doc sessions to show. */
    docs?: readonly DocLike[]
    /** Plain data in place of the live objects, for example in a story. */
    snapshot?: InspectorSnapshot
  }
  Element: HTMLElement
}

/** `upsert note 1`, `delete note 1` or `upsert 3 records`. */
function describeOp(op: LedgerError['op']): string {
  if (op.op === 'delete') return `delete ${op.ref.type} ${op.ref.id}`
  const data = op.document.data
  if (Array.isArray(data)) return `upsert ${data.length} records`
  return data ? `upsert ${data.type} ${data.id}` : 'upsert'
}

/** A refused write: `upsert note 1 (422): The title is empty`. */
function describeRefusal(refusal: Pick<LedgerError, 'op' | 'status' | 'errors'>): string {
  const first = refusal.errors[0]
  return `${describeOp(refusal.op)} (${refusal.status}): ${first?.detail ?? first?.title ?? 'refused'}`
}

/** `note:1 @ 3 (2 holders)`, or `note:1 (1 holder)` with no cursor. */
const roomText = (r: InspectorRoom) =>
  `${r.cursor === undefined ? r.room : `${r.room} @ ${r.cursor}`} (${r.holders} ${r.holders === 1 ? 'holder' : 'holders'})`

const peerText = (room: string, peer: PresencePeer) => `${room}: ${peer.user.name} (${peer.status})`

const docText = (d: InspectorDoc) => `${d.room} ${d.doc}: ${d.synced ? 'synced' : 'syncing'}`

interface PanelSignature {
  Args: { view: InspectorSnapshot }
}

interface ConnectionSignature {
  Args: { view: InspectorSnapshot; state: string }
}

const ConnectionCard = <template>
  <Card @size='sm' as |c|>
    <c.Header>
      <c.Title>Connection</c.Title>
      <c.Action><Badge @variant='outline'>{{@state}}</Badge></c.Action>
    </c.Header>
    <c.Content>
      {{#if @view.connection}}
        <p>Attempt
          {{@view.connection.attempt}}{{#if @view.connection.session}}, session
            {{@view.connection.session}}{{/if}}</p>
      {{/if}}
      <h3>Transitions</h3>
      <ol>
        {{#each @view.history as |t|}}
          <li data-test-dovetail-inspector-transition>{{t.event}}: {{t.from}} → {{t.to}}</li>
        {{else}}
          <li>None</li>
        {{/each}}
      </ol>
      <h3>Rooms</h3>
      <ul>
        {{#each @view.rooms as |r|}}
          <li data-test-dovetail-inspector-room data-holders={{r.holders}}>{{roomText r}}</li>
        {{else}}
          <li>None</li>
        {{/each}}
      </ul>
    </c.Content>
  </Card>
</template> satisfies TOC<ConnectionSignature>

const QueueCard = <template>
  <Card @size='sm' as |c|>
    <c.Header>
      <c.Title>Queue</c.Title>
      <c.Action><Badge @variant='secondary'>{{if @view.sync @view.sync.queued 0}}
          queued</Badge></c.Action>
    </c.Header>
    <c.Content>
      <h3>Dead letters</h3>
      <ul>
        {{#each @view.sync.deadLetters as |letter|}}
          <li data-test-dovetail-inspector-dead-letter>{{describeRefusal letter}}</li>
        {{else}}
          <li>None</li>
        {{/each}}
      </ul>
      <h3>Ledger errors</h3>
      <ul>
        {{#each @view.sync.errors as |error|}}
          <li data-test-dovetail-inspector-error>{{describeRefusal error}}</li>
        {{else}}
          <li>None</li>
        {{/each}}
      </ul>
    </c.Content>
  </Card>
</template> satisfies TOC<PanelSignature>

const PresenceCard = <template>
  <Card @size='sm' as |c|>
    <c.Header><c.Title>Presence</c.Title></c.Header>
    <c.Content>
      <ul>
        {{#each @view.presence as |p|}}
          {{#each p.peers as |peer|}}
            <li data-test-dovetail-inspector-peer>{{peerText p.room peer}}</li>
          {{/each}}
        {{/each}}
      </ul>
    </c.Content>
  </Card>
</template> satisfies TOC<PanelSignature>

const DocumentsCard = <template>
  <Card @size='sm' as |c|>
    <c.Header><c.Title>Documents</c.Title></c.Header>
    <c.Content>
      <ul>
        {{#each @view.docs as |d|}}
          <li data-test-dovetail-inspector-doc>{{docText d}}</li>
        {{else}}
          <li>None</li>
        {{/each}}
      </ul>
    </c.Content>
  </Card>
</template> satisfies TOC<PanelSignature>

/**
 * A development panel for Dovetail: the connection state and its transitions, the rooms, the
 * write queue, the dead letters, the ledger errors, the presence peers and the sync state of
 * each document. The arguments are read once, when the panel renders.
 */
export default class DovetailInspector extends Component<DovetailInspectorSignature> {
  readonly model: InspectorModel | undefined

  constructor(owner: Owner, args: DovetailInspectorSignature['Args']) {
    super(owner, args)
    if (args.snapshot) return
    const model = new InspectorModel(args)
    this.model = model
    registerDestructor(this, () => model.destroy())
  }

  get view(): InspectorSnapshot {
    return this.args.snapshot ?? this.model!
  }

  get state(): string {
    return this.view.connection?.state ?? 'none'
  }

  <template>
    <section
      aria-label='Dovetail inspector'
      data-test-dovetail-inspector
      data-state={{this.state}}
      data-queued={{if this.view.sync this.view.sync.queued 0}}
      style='display: grid; gap: 0.75rem'
      ...attributes
    >
      <ConnectionCard @view={{this.view}} @state={{this.state}} />
      <QueueCard @view={{this.view}} />
      <PresenceCard @view={{this.view}} />
      <DocumentsCard @view={{this.view}} />
    </section>
  </template>
}
