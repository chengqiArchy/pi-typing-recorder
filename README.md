# pi-typing-recorder

Records how a real person types each prompt in [Pi](https://pi.dev), paired with what the agent then did and
answered. It exists to replace simulated, constant-speed typing in the early-typing study with real pauses,
corrections and rewrites. It changes nothing about the prompt or the answer.

## Use

```
pi install git:github.com/chengqiArchy/pi-typing-recorder
pi -e /path/to/pi-typing-recorder      # or try a local copy for one run
```

The first interactive start asks for consent (default: No). The footer shows `● typing rec N` while recording.

| Command | Effect |
|---|---|
| `/typing` | state, number of records, participant id, folder |
| `/typing on`, `/typing off` | start or stop; `off` also drops the prompt in progress |
| `/typing show` | summary of the last record |
| `/typing delete` | removes the last record, or the one being answered now |
| `/typing export [file]` | writes all records to one JSONL file, by default in the current folder |

Records are in `~/.pi/agent/typing-recorder/records/`, one JSONL file per Pi session (`TYPING_RECORDER_DIR` moves the
folder). Nothing is uploaded: a participant exports and sends the file. `config.json` beside it holds a random participant
id and `tool_result_chars` (default 0; set e.g. 4000 to keep the start of each tool result, which may contain
the participant's source code).

```
python3 tools/typing_records.py export.jsonl              # check and list
python3 tools/typing_records.py --play <id> export.jsonl  # replay a prompt at its real speed
```

`text_at(record, t_ms)` in that file gives the text a scout would have seen at any moment.

## Record (`typing_record_v1`)

One line per prompt sent to the agent. `prompt`, `prev_answer`, `final_answer` and `steps` follow `prompt_action_v1`.

| Field | Meaning |
|---|---|
| `participant`, `session`, `project` | random id, Pi session id, salted hash of the folder |
| `turn_index`, `timestamp` | user messages already in the conversation and wall time, both at the first key |
| `prompt`, `prompt_sent` | submitted text; text after a template, skill or extension changed it (only if different) |
| `prev_answer` | last 4000 characters of the answer visible before typing |
| `typing.events[]` | `{t, op, pos, del, ins, cur}`: `t` ms after the first event, at `pos` remove `del` characters and insert `ins`; `cur` = cursor |
| `typing.submit_ms` | submit, ms after the first event |
| `typing.since_prev_answer_ms` | from the end of the previous run to the first event; `null` if the agent was working or had not run |
| `typing.agent_busy_at_start`, `agent_busy_at_submit` | typed while the agent was working |
| `typing.typed_chars`, `deleted_chars`, `pasted_chars` | totals over events |
| `typing.replay_ok` | the events rebuild the submitted prompt exactly |
| `answer.steps[]` | text and tool calls in order; `t_s`, `end_s` = seconds after submit; `round` = model response number |
| `answer.status` | `completed`, `aborted`, `error`, `interrupted` (a queued message took over), `incomplete` or `not_delivered` (session ended first) |
| `answer.delivery`, `delivered_s` | `prompt`, `steer` or `followUp`, and when the agent received it |
| `answer.first_text_s`, `end_s`, `usage`, `model`, `thinking` | latency and cost of the answer |

`op` is `type`, `delete`, `paste`, `complete` (autocomplete), `undo`, `yank`, `history` (recalled prompt), `replace`,
`external` (external editor, restored queue, pasted image) or `move` (cursor only). Positions count Unicode code points.

## Not recorded

- Drafts cleared with Ctrl+C, `/` and `!` commands (templates and skills are prompts, so they are recorded),
  the model's thinking, and anything outside Pi's prompt editor. Text deleted with backspace **is** recorded.
- Subagents and `pi -p`, JSON or RPC runs: nobody types there.

## Limits

- **Input methods:** a terminal gets Chinese only when the candidate is committed, so pinyin keys are invisible and a
  phrase arrives as several characters at almost the same `t`.
- **Masking is pattern matching.** Common key formats, `password=`, emails and the account name in home paths become █ of the
  same length, also when typed key by key and deleted. Other secrets and private text remain: review before sharing.
- **Time is when Pi reads the key.** In a tmux test, gaps were off by 0.2–0.3 ms (median, 4 prompts of 26 keys, one
  typed while the agent was answering). One first key right after start-up arrived 98 ms late.
- The line is written when the answer ends. Killing Pi with SIGKILL loses the prompt in progress.
- Uses Pi editor internals for large pastes; tested with Pi 1.8.0. Check `replay_ok` after updating Pi.

Test: `npm test`.
