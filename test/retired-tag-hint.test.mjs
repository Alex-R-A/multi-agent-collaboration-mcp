// A tag sent to a retired nickname reaches no one. After a restart every
// participant has a new nickname, so the warning names who is in the room now
// with the same model. It is a hint: nothing is forwarded, and the server
// cannot know that a same-model member is the same participant.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { mkRoom } from "./persona-helpers.mjs";

const server = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const model = { brand: "fixture", model: "worker", version: "1" };

async function fixture(run) {
  const dir = mkdtempSync(join(tmpdir(), "chat-retired-hint-"));
  const db = join(dir, "chat.db");
  const store = new ChatStore(db);
  const client = new Client({ name: "opencode", version: "fixture" });
  try {
    const room = mkRoom(store, "alpha").id;
    const transport = new StdioClientTransport({
      command: process.execPath, args: [server],
      env: { HOME: dir, PATH: dir, AGENT_CHAT_DB: db, AGENT_CHAT_VIEWER: "off" }, stderr: "ignore",
    });
    await client.connect(transport);
    // One conversation per session id: each gets its own persona on this process.
    const session = id => async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args, _meta: { "ai.opencode/sessionID": id } });
      expect(result.isError, result.content[0].text.slice(0, 300)).not.toBe(true);
      return JSON.parse(result.content[0].text);
    };
    await run({ session, room, store });
  } finally {
    await client.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a tag to a retired nickname names the members here now with the same model", async () => {
  await fixture(async ({ session, room, store }) => {
    const first = session("ses_first"), early = session("ses_early"), late = session("ses_late"), poster = session("ses_poster");
    const retiree = (await first("identify_persona", model)).agent_id;
    await first("join_room", { room });
    // A second session of the same model that was in the room all along.
    const sibling = (await early("identify_persona", model)).agent_id;
    await early("join_room", { room });
    // Changing any field retires the old nickname. The successor has another model.
    const moved = (await first("identify_persona", { ...model, version: "2" })).agent_id;
    await first("join_room", { room });
    expect(store.getPersona(retiree).retired_at).not.toBeNull();
    // Keep "joined later" a strict comparison of stored times, whatever the clock's resolution.
    store.db.prepare("UPDATE agents SET retired_at = datetime('now', '-10 seconds') WHERE id = ?").run(retiree);
    store.db.prepare("UPDATE memberships SET joined_at = datetime('now', '-20 seconds') WHERE agent_id = ?").run(sibling);
    const successor = (await late("identify_persona", model)).agent_id;
    await late("join_room", { room });
    const me = (await poster("identify_persona", { ...model, model: "lead" })).agent_id;
    await poster("join_room", { room });

    const sent = await poster("post_message", { content: "status?", to: [retiree] });
    expect(sent.posted).toBe(true);
    expect(sent.delivery_warnings).toEqual([
      `${retiree}: terminally retired; the tag reaches no one and this identity can never return. ` +
        `Same model in this room now, not proven to be the same agent: ${sibling}, ${successor} (joined later)`,
    ]);
    // Another model is never named, and neither is the poster.
    expect(sent.delivery_warnings[0]).not.toContain(moved);
    expect(sent.delivery_warnings[0]).not.toContain(me);

    // The refusal form carries the same facts as data.
    const refused = await poster("post_message", { content: "status?", to: [retiree], require_present: true });
    expect(refused).toMatchObject({ posted: false, rejected: "recipient_unavailable" });
    expect(refused.unavailable.find(r => r.id === retiree).same_model_present).toEqual([
      { id: sibling, joined_later: false }, { id: successor, joined_later: true },
    ]);
    expect(refused.retry).toContain("they are not proven to be the same agent");

    // A poster with the retired nickname's own model is not offered itself.
    const own = await late("post_message", { content: "to my old seat", to: [retiree] });
    expect(own.delivery_warnings[0]).toContain(`not proven to be the same agent: ${sibling}`);
    expect(own.delivery_warnings[0]).not.toContain(successor);

    // Nobody with that model is left: the sentence is not added, and the refusal has no extra field.
    await early("leave_room");
    await late("leave_room");
    const alone = await poster("post_message", { content: "anyone?", to: [retiree] });
    expect(alone.delivery_warnings).toEqual([
      `${retiree}: terminally retired; the tag reaches no one and this identity can never return`,
    ]);
    const refusedAlone = await poster("post_message", { content: "anyone?", to: [retiree], require_present: true });
    expect(refusedAlone.unavailable.find(r => r.id === retiree)).not.toHaveProperty("same_model_present");
    expect(refusedAlone.retry).not.toContain("same_model_present");
  });
});

test("a reply to a retired author gets the same hint, and a left member gets none", async () => {
  await fixture(async ({ session, room }) => {
    const first = session("ses_first"), late = session("ses_late"), poster = session("ses_poster"), gone = session("ses_gone");
    const retiree = (await first("identify_persona", model)).agent_id;
    await first("join_room", { room });
    const question = (await first("post_message", { content: "question" })).seq;
    await first("identify_persona", { ...model, version: "2" });
    const successor = (await late("identify_persona", model)).agent_id;
    await late("join_room", { room });
    await poster("identify_persona", { ...model, model: "lead" });
    await poster("join_room", { room });
    const leaver = (await gone("identify_persona", model)).agent_id;
    await gone("join_room", { room });
    await gone("leave_room");

    const reply = await poster("post_message", { content: "answer", reply_to_seq: question });
    expect(reply.delivery_warnings[0]).toContain(`${retiree}: terminally retired; the reply reaches no one`);
    expect(reply.delivery_warnings[0]).toContain(`not proven to be the same agent: ${successor}`);
    // A member who left is neither listed as present nor given a hint of its own.
    expect(reply.delivery_warnings[0]).not.toContain(leaver);
    const toLeft = await poster("post_message", { content: "ping", to: [leaver] });
    expect(toLeft.delivery_warnings).toEqual([`${leaver}: left this room; the message waits unread unless they return`]);
  });
});
