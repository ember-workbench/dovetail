# Agent skills

`@dovetail-ts/skills` gives coding agents the rules of Dovetail. It installs four skills into the
`.claude/` directory of your repo. An agent loads a skill when the task needs it.

## Install the skills

```bash
pnpm add -D @dovetail-ts/skills
pnpm exec dovetail-skills
```

Run the command again after an upgrade to get the new text. It replaces the Dovetail skills, and
keeps the other files of `.claude/`. Add `--dry-run` to see the files that it writes.

## The skills

| Skill              | What it tells the agent                                                                                     |
| ------------------ | ----------------------------------------------------------------------------------------------------------- |
| `dovetail`         | The `dovetail` service, transports, live records, writes, the offline queue, presence and notifications.    |
| `dovetail-server`  | The Node server, the Rails gems, the Django app, the auth hooks, limits, stores and the security checklist. |
| `dovetail-coedit`  | The Tiptap editor, the CRDT engines and their capabilities, carets, undo, versions and comments.            |
| `dovetail-testing` | `inPageServer`, `FakeHub`, `NetworkSwitch`, `FakeClock`, the harnesses and the `should` matchers.           |

The skills follow the rules of this guide. For example, a server that an agent writes has an
`authorize` hook that returns `true` only, and a test that it writes uses a harness, not a raw DOM
query. Read [Security](../servers/security.md) and [Test support](../testing/test-support.md) for
the full rules.
