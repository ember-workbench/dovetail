# @dovetail-ts/skills

Installs the Dovetail agent skills for coding agents.

```bash
npm i -D @dovetail-ts/skills && npx dovetail-skills
```

It writes these files into `.claude/`:

| File                               | What it is                                                                                                                                                                                                  |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skills/dovetail/SKILL.md`         | Dovetail in an Ember app: the `dovetail` service, transports, live records, optimistic writes, the offline queue, dead letters, room resets, presence and notifications.                                    |
| `skills/dovetail-server/SKILL.md`  | The Node server, the Rails gems and the Django app: the auth hooks, `handleWrite`, `validateUpdate`, `authorizeAwareness`, limits, stores, `broadcasts_dovetail`, `@broadcasts` and the security checklist. |
| `skills/dovetail-coedit/SKILL.md`  | Co-edit with Tiptap: the editor, the engines and their capabilities, carets, undo, versions and comment threads.                                                                                            |
| `skills/dovetail-testing/SKILL.md` | Tests: `inPageServer`, `FakeHub`, `NetworkSwitch`, `FakeClock`, each harness and the `@harnessed-ts/should` matchers.                                                                                       |

Run the command again after an upgrade to get the new text. The command replaces the Dovetail
skills and keeps the other files of `.claude/`. `--dry-run` lists what it writes.

Part of [Dovetail](https://ember-workbench.dev/dovetail/). Guide:
**https://ember-workbench.dev/dovetail/guide/getting-started/agent-skills.md** · MIT
