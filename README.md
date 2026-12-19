# pi-goal

A `/goal` command for [Pi](https://pi.dev). The session keeps working until a condition holds. At each normal stop, an independent check reads the conversation and decides whether it holds.

## Install

```
pi install git:github.com/uael/pi-goal
```

## Use

| Command | Effect |
| --- | --- |
| `/goal <condition>` | Sets the goal and starts work. |
| `/goal` | Shows the goal and its state. |
| `/goal resume` | Continues a paused goal. |
| `/goal off` | Clears the goal. |

A model can arm its own goal. The `goal` tool is exposed to codemode scripts: `tools.goal({ condition: "..." })` sets it, `tools.goal()` shows it and `tools.goal({ condition: "" })` clears it.

Write a condition that the conversation can show, such as `npm test exits 0 and its output is in the conversation`. The check cannot run commands: it judges only from evidence that the conversation holds.

The footer shows the goal as `◎ <condition> · <n> checks`. Pi's `-p` mode works too: `pi -p "/goal <condition>"` returns when the goal is met or paused.

### The check model

Each stop costs one request. Set a cheap model in `settings.json`, such as:

```json
{ "goal": { "model": "provider/model-id" } }
```

Without it, the check runs on the session model, which costs 30 to 60 times more on a large model.

## How it works

At the end of a run, before Pi settles, the check receives the goal and the end of the conversation (at most 40,000 characters, long outputs clipped in the middle) and answers one of:

- **met**: the conversation shows that the goal holds. The goal ends.
- **unmet**: the reason names what remains. The extension appends it as one follow-up message and the run goes on.
- **blocked**: the agent needs the user, for a question, a credential or a goal that cannot be reached. The goal pauses.

The check is a separate request outside the session. The system prompt, the tools and the messages of the session are unchanged, so its prompt cache stays valid: the follow-up is only appended at the end. The cost of each check is added to the session usage.

The goal pauses, and a message of the owner or `/goal resume` continues it, when:

- the owner aborts the run;
- the check says blocked;
- the agent made no tool call in three follow-ups in a row;
- the check fails, such as a provider error or a timeout of 30 s.

If the agent request or the compaction fails, the goal stays active without a check or follow-up. The next successful turn can be checked.

No check runs when the run was aborted, when it ends on a tool result (a question that waits for its answer), or when a message is pending.

No check runs either while a compaction waits or runs. A run in which another extension cancelled a compaction, or that the prompt of another extension started or joined, such as a capture that a compaction follows, is not continued. Once it settled and the compaction that follows it is over, the check reads the compacted session, and the goal goes on only if nothing else started meanwhile, such as a run that the extension resumes, whose own stop is then checked.

No check runs while work started in the background still runs. A tool starts such work when its result details hold an `id` and a `status` of `running`, `queued` or `launching`. Each launch is recorded on the session branch, including calls inside codemode. A later custom message reports completion with that id or a receipt such as `id/result.json` in its details. The goal waits across reloads and restarts until the report starts a run, then checks at that run's stop.

With pi-rex-adapter, opening or reloading a session also recovers running shell jobs and agents launched before pi-goal recorded their IDs. An agent can also resume in its own tab after a report. Before checking or acting on a verdict, the goal checks local activity records for running agents. It does not read task output.

Clearing or replacing a goal while its check runs discards the verdict, not the usage.

An extension loaded before pi-goal can emit `pi.events.emit('goal:defer', {})` in `agent_before_settle` when it needs Pi to settle first. For example, it can then queue a reload command in `agent_settled`. Pi dispatches the deferred check after the reload. A new message supersedes the deferred check.

The goal is stored in the session branch, so it survives `/reload`, resume and compaction.

Limit: Pi gives `agent_before_settle` handlers no abort signal, so Escape during a check takes effect when the check ends, at most 30 s later.

## Choice of the check

Measured on 28 labelled conversations (10 met, 15 unmet, 3 blocked), 1 to 3 runs each, and on 24 real conversations cut at a normal stop:

| Model | Right on the labelled set | False met | Cost per check, real conversations | Median time |
| --- | --- | --- | --- | --- |
| gpt-6-luna | 84 of 84 | 0 | $0.0012 | 2.3 s |
| claude-haiku-5-5 | 84 of 84 | 0 | $0.0026 | 3.1 s |
| gpt-6.1-terra | 28 of 28 | 0 | not measured | 2.4 s |
| claude-sonnet-5-5 | 27 of 28 | 0 | $0.0075 on the labelled set | 1.7 s |

A real check reads about 11,000 to 18,000 input tokens. The conversation budget barely changes the verdict: 12,000, 40,000 and 100,000 characters agree on 19 to 20 of 24 real conversations, and a run agrees with itself on 22 to 23. A cheap model is as accurate as a large one here, because the check only compares evidence with a condition.

## Test

```
npm test
```

The tests start Pi on scratch folders against a fake local provider with scripted replies, so they use no quota. They cover a met goal, an unmet one, a blocked one, aborts (also during a check), the stall pause, a failing check, reload, restart, background work, compaction in four forms, the codemode tool and print mode.

`test/eval.ts` measures the check on `test/cases.mjs`: `node test/run-eval.mjs out.json provider/model-id 3`, then `node test/summary.mjs out.json`. `GOAL_EXT=<path>` loads one more extension, such as a provider. `node test/real-cases.mjs cases.json 24` cuts your own recent sessions at a normal stop, and `GOAL_CASES=cases.json` runs the eval on them to measure the cost on real sizes.

## License

Apache-2.0
