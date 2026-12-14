import assert from "node:assert/strict";
import * as os from "node:os";
import { test } from "node:test";
import { diff, length, mask, maskEvents, type Op, replay, type TypingEvent } from "../src/core.ts";

/** Builds events from successive [text, cursor] states. */
function process(states: [string, number?][], op: Op = "type"): TypingEvent[] {
	let before = "";
	return states.map(([after, cursor = length(after)], i) => {
		const e = { t: i * 100, op, ...diff(before, after, cursor), cur: cursor };
		before = after;
		return e;
	});
}
const keys = (s: string): [string][] => Array.from(s).map((_, i, a) => [a.slice(0, i + 1).join("")]);

test("the cursor decides which repeated letter was typed", () => {
	assert.deepEqual(diff("aa", "aaa", 2), { pos: 1, del: 0, ins: "a" });
	assert.deepEqual(diff("aaa", "aa", 1), { pos: 1, del: 1, ins: "" });
	assert.deepEqual(diff("aaa", "aa", 2), { pos: 2, del: 1, ins: "" });
});

test("random edits replay to the same text, also with emoji and Chinese", () => {
	const alphabet = ["a", "b", " ", "\n", "你", "😀"];
	let seed = 1;
	const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
	for (let run = 0; run < 200; run++) {
		let text: string[] = [];
		const states: [string, number][] = [];
		for (let i = 0; i < 40; i++) {
			const at = rnd(text.length + 1);
			const del = rnd(3) === 0 ? rnd(4) : 0;
			const ins = Array.from({ length: rnd(3) }, () => alphabet[rnd(6)]);
			text = [...text.slice(0, at), ...ins, ...text.slice(at + del)];
			states.push([text.join(""), at + ins.length]);
		}
		assert.equal(replay(process(states)), text.join(""));
	}
});

test("a key typed letter by letter and then deleted is masked in the events", () => {
	const secret = "sk-abcdefghij1234567890";
	const states = keys(`use ${secret}`);
	for (let i = 0; i < secret.length; i++) states.push([`use ${secret}`.slice(0, -1 - i)]);
	const full = [...states, ["use env"] as [string]];
	const masked = maskEvents(process(full));
	const inserted = masked.map((e) => e.ins).join("");
	assert.ok(!inserted.includes("abcdef"), inserted);
	assert.equal(replay(masked), "use env");
	assert.equal(masked.length, full.length);
});

test("masking keeps length and ordinary text", () => {
	const s = "mail bob@example.com with password: hunter22 and /home/" + os.userInfo().username + "/x 😀";
	const m = mask(s);
	assert.equal(length(m), length(s));
	assert.ok(!/bob|hunter22/.test(m) && !m.includes(`/home/${os.userInfo().username}/`));
	assert.ok(m.endsWith("/x 😀"));
	const plain = "fix the token counter in /src/main.ts, the password field is broken";
	assert.equal(mask(plain), plain);
});

test("a very large paste replays", () => {
	const big = "x\n".repeat(200_000);
	const events = process([["a"], [`a${big}`], [`a${big}b`]]);
	assert.equal(replay(maskEvents(events)), `a${big}b`);
});
