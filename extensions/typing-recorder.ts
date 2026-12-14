/**
 * Typing recorder: for every prompt a person types in Pi's editor, saves the timed edits (keys, pauses, deletions,
 * pastes) together with what the agent then did and answered. Local files only; nothing is uploaded.
 * Record format and commands: ../README.md
 */
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { CustomEditor, getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";
import { clip, diff, length, mask, maskDeep, maskEvents, type Op, replay, type TypingEvent } from "../src/core.ts";

const SCHEMA = "typing_record_v1";
const PREV_ANSWER_CHARS = 4000;
const TOOL_INPUT_CHARS = 2000; // per string inside a tool call's arguments
const DIR = process.env.TYPING_RECORDER_DIR || path.join(getAgentDir(), "typing-recorder");
const CONFIG = path.join(DIR, "config.json");
const RECORDS = path.join(DIR, "records");

interface Config {
	participant: string;
	/** undefined until the person has answered the consent question */
	enabled?: boolean;
	decided_at?: string;
	/** how many characters of each tool result to keep; 0 = only its length */
	tool_result_chars: number;
}

/** One prompt being typed, from the first change of an empty editor to submit. */
interface Draft {
	t0: number;
	startedAt: string;
	events: TypingEvent[];
	prevAnswer: string;
	/** ms from the end of the previous run to the first key; null if the agent was working or had not run yet */
	sinceAnswerMs: number | null;
	busyAtStart: boolean;
	turnIndex: number;
}

interface Submission {
	draft: Draft;
	prompt: string;
	at: number;
	busy: boolean;
	/** Pi accepted it as a message to the agent (and not as a command) */
	accepted: boolean;
	delivery: "prompt" | "steer" | "followUp";
}

type Step =
	| { kind: "text"; round: number; t_s: number; end_s: number; text: string }
	| {
			kind: "tool";
			round: number;
			t_s: number;
			name: string;
			input: unknown;
			duration_s?: number;
			is_error?: boolean;
			result_chars?: number;
			result?: string;
	  };

interface Turn {
	sub: Submission;
	sent: string;
	images: number;
	deliveredS: number;
	firstTextS: number | null;
	round: number;
	textStartS: number | null;
	steps: Step[];
	tools: Map<string, Extract<Step, { kind: "tool" }>>;
	stopReason?: string;
	error?: string;
	model?: string;
	usage: { input: number; output: number; cache_read: number; cache_write: number };
}

const readConfig = (): Config => {
	const fresh: Config = { participant: `p_${randomUUID().slice(0, 8)}`, tool_result_chars: 0 };
	try {
		return { ...fresh, ...JSON.parse(fs.readFileSync(CONFIG, "utf8")) };
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
		return fresh;
	}
};
const writeConfig = (c: Config) => {
	fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
	fs.writeFileSync(CONFIG, `${JSON.stringify(c, null, 2)}\n`, { mode: 0o600 });
};

/** Record files, oldest first. */
const recordFiles = (): string[] =>
	fs.existsSync(RECORDS)
		? fs.readdirSync(RECORDS).filter((f) => f.endsWith(".jsonl")).sort().map((f) => path.join(RECORDS, f))
		: [];
const readLines = (file: string) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean);

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.filter((p) => p?.type === "text").map((p) => p.text).join("\n")
			: "";
const sec = (ms: number) => Math.round(ms) / 1000;

export default function (pi: ExtensionAPI) {
	let config: Config;
	let ctx: ExtensionContext | undefined;
	let file = "";
	let saved = 0;
	let draft: Draft | undefined;
	let submissions: Submission[] = [];
	let turn: Turn | undefined;
	let idleSince: number | null = null;
	let busy = false;
	/** texts other extensions sent as user messages: not typed, so never matched to a submission */
	let injected: string[] = [];
	let install: (() => void) | undefined;

	const on = () => !!ctx && config.enabled === true;
	const showStatus = () =>
		ctx?.ui.setStatus("typing-recorder", on() ? ctx.ui.theme.fg("error", "●") + ctx.ui.theme.fg("muted", ` typing rec ${saved}`) : undefined);

	// ------------------------------------------------------------ typing

	function newDraft(now: number): Draft {
		let prevAnswer = "";
		let users = 0;
		for (const entry of ctx!.sessionManager.getBranch()) {
			if (entry.type !== "message") continue;
			if (entry.message.role === "user") users++;
			if (entry.message.role === "assistant") prevAnswer = textOf(entry.message.content) || prevAnswer;
		}
		return {
			t0: now,
			startedAt: new Date().toISOString(),
			events: [],
			prevAnswer,
			sinceAnswerMs: busy || idleSince === null ? null : Math.round(now - idleSince),
			busyAtStart: busy,
			turnIndex: users,
		};
	}

	function addEvent(op: Op | undefined, before: string, after: string, cursor: number, now: number) {
		if (!on()) return;
		if (!draft) {
			// Only whole processes: skip a text that was already there when recording began.
			if (before !== "" || after === "") return;
			draft = newDraft(now);
		}
		const d = diff(before, after, cursor);
		const kind = op ?? (d.del && d.ins ? "replace" : d.del ? "delete" : "type");
		draft.events.push({ t: Math.round(now - draft.t0), op: kind, ...d, cur: cursor });
	}

	function submit(prompt: string, before: string, now: number) {
		if (prompt !== before.trim()) addEvent("complete", before, prompt, length(prompt), now);
		if (draft && prompt)
			submissions.push({ draft, prompt, at: now, busy, accepted: false, delivery: "prompt" });
		draft = undefined;
	}

	/** Observes an editor without changing what it does, whichever extension made it. */
	function watch(ed: CustomEditor, keys: KeybindingsManager): CustomEditor {
		if (typeof ed.getExpandedText !== "function" || typeof ed.getCursor !== "function") {
			ctx?.ui.notify("Typing recorder: another extension's editor cannot be observed; nothing is recorded.", "error");
			return ed;
		}
		// Pastes over 1000 characters show as "[paste #1 …]"; record the real text instead.
		const expand = (s: string): string =>
			(ed as unknown as { expandPasteMarkers?(s: string): string }).expandPasteMarkers?.(s) ?? s;
		const cursor = (): number => {
			const { line, col } = ed.getCursor();
			const lines = ed.getLines();
			return length(expand([...lines.slice(0, line), (lines[line] ?? "").slice(0, col)].join("\n")));
		};
		let text = ed.getExpandedText();
		let cur = cursor();
		let handling = false;
		let submitted = false;

		const observe = (op: Op | undefined, now: number) => {
			const after = ed.getExpandedText();
			const c = cursor();
			if (after !== text) addEvent(op, text, after, c, now);
			else if (c !== cur && draft) addEvent("move", after, after, c, now);
			text = after;
			cur = c;
		};
		/** The editor was emptied by submitting or clearing, not by deleting. */
		const reset = () => {
			draft = undefined;
			text = ed.getExpandedText();
			cur = cursor();
		};

		const handleInput = ed.handleInput.bind(ed);
		ed.handleInput = (data: string) => {
			if (handling) return handleInput(data);
			const now = performance.now();
			const is = (...ids: string[]) => ids.some((id) => keys.matches(data, id as Parameters<typeof keys.matches>[1]));
			const pasting = data.includes("\x1b[200~") || !!(ed as unknown as { isInPaste?: boolean }).isInPaste;
			const completing = ed.isShowingAutocomplete?.() && is("tui.input.tab", "tui.select.confirm");
			const op: Op | undefined = pasting
				? "paste"
				: completing
					? "complete"
					: is("tui.editor.undo")
						? "undo"
						: is("tui.editor.yank", "tui.editor.yankPop")
							? "yank"
							: is("tui.editor.historyPrevious", "tui.editor.historyNext", "tui.editor.cursorUp", "tui.editor.cursorDown")
								? "history"
								: undefined;
			handling = true;
			submitted = false;
			try {
				// The follow-up key empties the editor itself and may not call onSubmit.
				if (!pasting && is("app.message.followUp") && text.trim()) {
					submitted = true;
					submit(text.trim(), text, now);
				}
				handleInput(data);
			} finally {
				handling = false;
				if (submitted || (!pasting && is("app.clear") && ed.getExpandedText() === "")) reset();
				else observe(op, now);
			}
		};

		const handleMouse = ed.handleMouse?.bind(ed);
		if (handleMouse)
			ed.handleMouse = (event) => {
				const result = handleMouse(event);
				if (!handling) observe(undefined, performance.now());
				return result;
			};

		// Pi assigns these two after creating the editor, so intercept the assignment.
		let onChange = ed.onChange;
		Object.defineProperty(ed, "onChange", {
			configurable: true,
			enumerable: true,
			set: (f) => {
				onChange = f;
			},
			get: () => (value: string) => {
				onChange?.(value);
				if (handling) return;
				if (ed.getExpandedText() === "") reset();
				else observe("external", performance.now());
			},
		});
		let onSubmit = ed.onSubmit;
		Object.defineProperty(ed, "onSubmit", {
			configurable: true,
			enumerable: true,
			set: (f) => {
				onSubmit = f;
			},
			get: () =>
				onSubmit &&
				((value: string) => {
					if (handling && !submitted) {
						submitted = true;
						submit(value, text, performance.now());
					}
					return onSubmit?.(value);
				}),
		});
		return ed;
	}

	// ------------------------------------------------------------ answer

	const since = (t: Turn) => sec(performance.now() - t.sub.at);

	function finishTurn(status: string) {
		const t = turn;
		turn = undefined;
		if (t) save(t.sub, t, status);
	}

	function save(sub: Submission, t: Turn | undefined, status: string) {
		if (!on() || !ctx) return;
		const { draft: d } = sub;
		const events = maskEvents(d.events);
		const count = (f: (e: TypingEvent) => number) => d.events.reduce((n, e) => n + f(e), 0);
		const typed = replay(events);
		const ok = replay(d.events).trim() === sub.prompt;
		const texts = t?.steps.filter((s) => s.kind === "text") ?? [];
		const record = {
			schema: SCHEMA,
			id: randomUUID(),
			participant: config.participant,
			session: ctx.sessionManager.getSessionId(),
			project: createHash("sha256").update(`${config.participant}:${ctx.cwd}`).digest("hex").slice(0, 12),
			turn_index: d.turnIndex,
			timestamp: d.startedAt,
			pi_version: VERSION,
			platform: process.platform,
			prompt: ok ? typed.trim() : mask(sub.prompt),
			...(t && t.sent !== sub.prompt ? { prompt_sent: mask(t.sent) } : {}),
			images: t?.images ?? 0,
			prev_answer: mask(d.prevAnswer).slice(-PREV_ANSWER_CHARS),
			typing: {
				replay_ok: ok,
				submit_ms: Math.round(sub.at - d.t0),
				since_prev_answer_ms: d.sinceAnswerMs,
				agent_busy_at_start: d.busyAtStart,
				agent_busy_at_submit: sub.busy,
				typed_chars: count((e) => (e.op === "type" ? length(e.ins) : 0)),
				pasted_chars: count((e) => (e.op === "paste" ? length(e.ins) : 0)),
				deleted_chars: count((e) => (e.op === "delete" ? e.del : 0)),
				events,
			},
			answer: {
				status,
				...(t?.error ? { error: mask(t.error) } : {}),
				delivery: sub.delivery,
				model: t?.model ?? null,
				thinking: pi.getThinkingLevel(),
				delivered_s: t?.deliveredS ?? null,
				first_text_s: t?.firstTextS ?? null,
				end_s: t ? since(t) : null,
				final_answer: texts.at(-1)?.text ?? "",
				steps: t?.steps ?? [],
				usage: t?.usage ?? null,
			},
		};
		try {
			fs.mkdirSync(RECORDS, { recursive: true, mode: 0o700 });
			fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
			saved++;
			showStatus();
		} catch (e) {
			ctx.ui.notify(`Typing recorder could not save: ${(e as Error).message}`, "error");
		}
	}

	pi.on("input", (event) => {
		if (!on()) return;
		if (event.source !== "interactive") {
			injected.push(event.text);
			return;
		}
		const sub = submissions.find((s) => !s.accepted && s.prompt === event.text.trim());
		if (sub) {
			sub.accepted = true;
			sub.delivery = event.streamingBehavior ?? "prompt";
			// Anything older that Pi never accepted was a command such as /model or !ls.
			submissions = submissions.filter((s) => s.accepted || s.at > sub.at);
		} else install?.(); // another extension may have replaced the editor
	});

	pi.on("message_start", (event) => {
		const m = event.message;
		if (!on()) return;
		if (m.role === "user") {
			const text = textOf(m.content);
			const foreign = injected.indexOf(text);
			if (foreign >= 0) {
				injected.splice(foreign, 1);
				return;
			}
			const sub =
				submissions.find((s) => s.prompt === text.trim()) ?? // also messages queued during compaction
				submissions.find((s) => s.accepted); // text changed by a template, a skill or an extension
			if (!sub) return;
			submissions = submissions.filter((s) => s !== sub);
			// A queued message starts now: the run so far answered the previous prompt.
			finishTurn(turn?.stopReason === "stop" ? "completed" : "interrupted");
			turn = {
				sub,
				sent: text,
				images: Array.isArray(m.content) ? m.content.filter((p) => p.type === "image").length : 0,
				deliveredS: sec(performance.now() - sub.at),
				firstTextS: null,
				round: 0,
				textStartS: null,
				steps: [],
				tools: new Map(),
				usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
			};
		} else if (m.role === "assistant" && turn) {
			turn.round++;
			turn.textStartS = null;
		}
	});

	pi.on("message_update", (event) => {
		if (!turn || turn.textStartS !== null || event.assistantMessageEvent.type !== "text_delta") return;
		turn.textStartS = since(turn);
		turn.firstTextS ??= turn.textStartS;
	});

	pi.on("message_end", (event) => {
		const m = event.message;
		if (!turn || m.role !== "assistant") return;
		const now = since(turn);
		const text = textOf(m.content);
		if (text) turn.steps.push({ kind: "text", round: turn.round, t_s: turn.textStartS ?? now, end_s: now, text: mask(text) });
		turn.stopReason = m.stopReason;
		turn.error = m.errorMessage;
		turn.model = `${m.provider}/${m.model}`;
		turn.usage.input += m.usage.input;
		turn.usage.output += m.usage.output;
		turn.usage.cache_read += m.usage.cacheRead;
		turn.usage.cache_write += m.usage.cacheWrite;
	});

	pi.on("tool_execution_start", (event) => {
		if (!turn) return;
		const step = {
			kind: "tool" as const,
			round: turn.round,
			t_s: since(turn),
			name: event.toolName,
			input: maskDeep(event.args, TOOL_INPUT_CHARS),
		};
		turn.steps.push(step);
		turn.tools.set(event.toolCallId, step);
	});

	pi.on("tool_execution_end", (event) => {
		const step = turn?.tools.get(event.toolCallId);
		if (!turn || !step) return;
		const result = textOf(event.result?.content);
		step.duration_s = sec(event.durationMs ?? (since(turn) - step.t_s) * 1000);
		step.is_error = event.isError;
		step.result_chars = result.length;
		if (config.tool_result_chars > 0) step.result = clip(mask(result), config.tool_result_chars);
	});

	pi.on("agent_start", () => {
		busy = true;
	});
	pi.on("agent_settled", (event) => {
		busy = false;
		idleSince = performance.now();
		injected = [];
		finishTurn(event.aborted ? "aborted" : turn?.stopReason === "error" ? "error" : "completed");
	});

	// ------------------------------------------------------------ session

	pi.on("session_start", async (_event, c) => {
		// Print, JSON and RPC runs (subagents among them) have no one typing.
		if (c.mode !== "tui") return;
		config = readConfig();
		ctx = c;
		if (config.enabled === undefined) {
			const yes = "Yes, record";
			const choice = await c.ui.select(
				[
					"Record your typing for research?",
					"For each prompt you send, this saves on this computer:",
					"  • every edit and its time, including text you deleted or pasted",
					"  • the agent's answer and its tool calls (names and arguments)",
					"Not saved: drafts cleared with Ctrl+C, / and ! commands, anything outside this editor.",
					"Nothing is uploaded. Common key formats, emails and your account name are masked, but",
					"masking can miss things: do not type secrets. /typing off stops; /typing delete removes.",
				].join("\n"),
				["No, do not record", yes], // "No" first: a stray Enter is not consent
			);
			config.enabled = choice === yes;
			config.decided_at = new Date().toISOString();
			writeConfig(config);
		}
		const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
		file = path.join(RECORDS, `${stamp}_${randomUUID().slice(0, 6)}.jsonl`);
		showStatus();

		type Factory = NonNullable<ReturnType<typeof c.ui.getEditorComponent>>;
		let mine: Factory | undefined;
		install = () => {
			const prev = c.ui.getEditorComponent();
			if (mine && prev === mine) return;
			mine = (tui: TUI, theme: EditorTheme, keys: KeybindingsManager) =>
				watch((prev ? prev(tui, theme, keys) : new CustomEditor(tui, theme, keys)) as CustomEditor, keys);
			c.ui.setEditorComponent(mine);
		};
		// After the other session_start handlers, so their editor is wrapped and not replaced.
		setTimeout(() => ctx && install?.(), 0);
	});

	pi.on("session_shutdown", () => {
		finishTurn("incomplete");
		for (const s of submissions) if (s.accepted) save(s, undefined, "not_delivered");
		submissions = [];
		draft = undefined;
		install = undefined;
		ctx = undefined;
	});

	// ------------------------------------------------------------ /typing

	const HELP = "/typing [on | off | show | delete | export [file]]";
	pi.registerCommand("typing", {
		description: "Typing recorder: status, on, off, show, delete, export",
		getArgumentCompletions: (prefix) =>
			["on", "off", "show", "delete", "export"].filter((v) => v.startsWith(prefix)).map((v) => ({ value: v, label: v })),
		handler: async (args, c) => {
			if (!ctx) return c.ui.notify("Typing recorder works only in Pi's interactive mode.", "warning");
			const [cmd = "", ...rest] = args.trim().split(/\s+/);
			const files = recordFiles();
			if (cmd === "on" || cmd === "off") {
				if (cmd === "off") {
					turn = undefined;
					draft = undefined;
					submissions = [];
				}
				config = { ...config, enabled: cmd === "on", decided_at: new Date().toISOString() };
				writeConfig(config);
				showStatus();
				return c.ui.notify(cmd === "on" ? "Typing recorder is on." : "Typing recorder is off. Saved records are kept.", "info");
			}
			if (cmd === "") {
				const n = files.reduce((sum, f) => sum + readLines(f).length, 0);
				return c.ui.notify(
					`Typing recorder is ${config.enabled ? "on" : "off"} · ${n} records · participant ${config.participant}\n${RECORDS}\n${HELP}`,
					"info",
				);
			}
			const last = files.filter((f) => readLines(f).length).at(-1);
			if (cmd === "show") {
				if (!last) return c.ui.notify("No records yet.", "info");
				const r = JSON.parse(readLines(last).at(-1)!);
				const k = r.typing;
				return c.ui.notify(
					[
						`Last record: ${clip(r.prompt, 300)}`,
						`typing ${sec(k.submit_ms)} s · ${k.events.length} events · typed ${k.typed_chars} · deleted ${k.deleted_chars} · pasted ${k.pasted_chars}`,
						`answer ${r.answer.status} · ${r.answer.end_s ?? "–"} s · ${r.answer.steps.filter((s: Step) => s.kind === "tool").length} tool calls`,
						last,
					].join("\n"),
					"info",
				);
			}
			if (cmd === "delete") {
				if (turn) {
					if (await c.ui.confirm("Delete recording?", `The prompt being answered now:\n${clip(turn.sub.prompt, 300)}`)) {
						if (turn) turn = undefined;
						c.ui.notify("Deleted: this prompt will not be saved.", "info");
					}
					return;
				}
				if (!last) return c.ui.notify("No records yet.", "info");
				const lines = readLines(last);
				const gone = lines.pop()!;
				if (!(await c.ui.confirm("Delete recording?", `The last saved prompt:\n${clip(JSON.parse(gone).prompt, 300)}`))) return;
				// Re-read: another Pi window never writes this file, but this one may have while the question was open.
				const now = readLines(last);
				const at = now.lastIndexOf(gone);
				if (at >= 0) now.splice(at, 1);
				if (now.length) fs.writeFileSync(last, `${now.join("\n")}\n`, { mode: 0o600 });
				else fs.rmSync(last);
				if (last === file) saved--;
				showStatus();
				return c.ui.notify("Deleted.", "info");
			}
			if (cmd === "export") {
				const lines = files.flatMap(readLines);
				if (!lines.length) return c.ui.notify("No records yet.", "info");
				const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
				const out = path.resolve(c.cwd, rest.join(" ") || `typing-${config.participant}-${stamp}.jsonl`);
				try {
					fs.writeFileSync(out, `${lines.join("\n")}\n`, { flag: "wx", mode: 0o600 });
				} catch (e) {
					return c.ui.notify(`Export failed: ${(e as Error).message}`, "error");
				}
				return c.ui.notify(`Exported ${lines.length} records to ${out}\nRead the file before you share it.`, "info");
			}
			c.ui.notify(HELP, "warning");
		},
	});
}
