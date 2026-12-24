// Two assignment refusals must tell the caller what to do: who the one
// recipient is, and which actions are possible at this point.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { mkMember, mkRoom } from "./persona-helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ACTIONS = ["acknowledge", "progress", "blocked", "report", "status", "request_status", "decision", "accept", "cancel"];
// How each state is reached from a fresh assignment. The key is the last action posted.
const STATES = {
  assign: [],
  acknowledge: [["worker", "acknowledge"]],
  progress: [["worker", "progress"]],
  blocked: [["worker", "blocked"]],
  report: [["worker", "report"]],
  request_status: [["manager", "request_status"]],
  status: [["manager", "request_status"], ["worker", "status"]],
  decision: [["worker", "blocked"], ["manager", "decision"]],
};

/** A fresh room with one assignment brought to `state`. `post` tries one more action. */
function inState(state, run) {
  const dir = mkdtempSync(join(tmpdir(), "chat-assignment-texts-"));
  const store = new ChatStore(join(dir, "chat.db"));
  try {
    const room = mkRoom(store, "work").id;
    const manager = mkMember(store, room, "manager"), worker = mkMember(store, room, "worker");
    mkMember(store, room, "reviewer");
    const seq = store.postMessage(room, manager, "task", "text", [worker], null, null, { assignment: "assign" }).seq;
    // By default a manager addresses the worker and a worker names nobody.
    const post = (who, action, to) => store.postMessage(room, who === "manager" ? manager : worker, action, "text",
      to === undefined ? (who === "manager" ? [worker] : null) : to, seq, null, { assignment: action });
    for (const [who, action] of STATES[state]) post(who, action);
    return run({ post, manager, worker });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
const refusal = attempt => {
  try { attempt(); } catch (error) { return error.message; }
  return null;
};

test.each(Object.keys(STATES).flatMap(state => [[state, "worker"], [state, "manager"]]))(
  "after %s, the refusal lists exactly the actions the %s can post", (state, who) => {
    // An action that role can never post, to obtain the refusal.
    const never = who === "worker" ? "accept" : "progress";
    const message = inState(state, ({ post }) => refusal(() => post(who, never)));
    expect(message).toMatch(new RegExp(`^Invalid assignment action ${never} after ${state} for ${who}\\. Allowed now: `));
    const listed = /Allowed now: (.+?)\. /.exec(message)[1];
    const named = listed === "none until the manager answers" ? [] : listed.split(", ");
    // Worked out by trying every action, each on its own fresh copy of the state.
    const accepted = ACTIONS.filter(action => inState(state, ({ post }) => refusal(() => post(who, action)) === null));
    expect(named.sort()).toEqual(accepted.sort());
    expect(message).toMatch(/(Use list_assignments\.|renew after missed_check_in)/);
  });

test("the states differ, so the list is not one fixed sentence", () => {
  const lists = Object.keys(STATES).map(state => inState(state, ({ post }) => /Allowed now: (.+?)\. /.exec(refusal(() => post("worker", "accept")))[1]));
  expect(new Set(lists).size).toBeGreaterThanOrEqual(4);
  expect(lists).toContain("none until the manager answers");
});

test("a wrong recipient list names the one recipient and what to drop", () => {
  inState("progress", ({ post, manager, worker }) => {
    expect(refusal(() => post("worker", "report", [manager, "reviewer"])))
      .toBe('Address the other assignment participant in to: exactly "manager", without "reviewer". Tag other readers in a separate message.');
    expect(refusal(() => post("worker", "report", ["reviewer"])))
      .toBe('Address the other assignment participant in to: exactly "manager", without "reviewer". Tag other readers in a separate message.');
    expect(refusal(() => post("manager", "request_status", null)))
      .toBe('Address the other assignment participant in to: exactly "worker".');
    expect(refusal(() => post("manager", "request_status", [worker, "reviewer"])))
      .toBe('Address the other assignment participant in to: exactly "worker", without "reviewer". Tag other readers in a separate message.');
  });
  // The two shapes a worker may use are accepted.
  expect(inState("progress", ({ post, manager }) => refusal(() => post("worker", "progress", [manager])))).toBeNull();
  expect(inState("progress", ({ post }) => refusal(() => post("worker", "report")))).toBeNull();
});

test("the served tool states the one-recipient rule for worker actions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chat-assignment-texts-served-"));
  const client = new Client({ name: "assignment-texts-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "dist", "index.js")], stderr: "ignore",
      env: { ...process.env, HOME: dir, USERPROFILE: dir, AGENT_CHAT_DB: join(dir, "chat.db"), AGENT_CHAT_VIEWER: "off" } }));
    const tool = (await client.listTools()).tools.find(entry => entry.name === "post_message");
    expect(tool.inputSchema.properties.assignment.description)
      .toContain("An assignment post has one recipient: a worker may omit to or name only the manager. Tag other readers in a separate message.");
  } finally {
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
