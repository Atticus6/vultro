import { describe, expect, test } from "bun:test";
import {
  currentAgentApproval,
  requestAgentApproval,
  resolveAgentApproval,
  subscribeAgentApprovals,
} from "../src/lib/agent-approval";

describe("agent approval queue", () => {
  test("parks a confirmation until a person answers", async () => {
    const pending = requestAgentApproval("Deletes 2 files");
    expect(currentAgentApproval()?.message).toBe("Deletes 2 files");

    resolveAgentApproval(currentAgentApproval()!.id, true);
    expect(await pending).toBe(true);
    expect(currentAgentApproval()).toBeNull();
  });

  test("rejecting resolves false and clears the prompt", async () => {
    const pending = requestAgentApproval("Clears the todos table");
    resolveAgentApproval(currentAgentApproval()!.id, false);

    expect(await pending).toBe(false);
    expect(currentAgentApproval()).toBeNull();
  });

  test("shows requests in FIFO order and ignores repeated answers", async () => {
    const first = requestAgentApproval("first");
    const second = requestAgentApproval("second");
    expect(currentAgentApproval()?.message).toBe("first");

    const id = currentAgentApproval()!.id;
    resolveAgentApproval(id, true);
    resolveAgentApproval(id, false); // already settled: must not touch the queue

    expect(await first).toBe(true);
    expect(currentAgentApproval()?.message).toBe("second");
    expect(await Promise.race([second, Promise.resolve("still waiting")])).toBe(
      "still waiting",
    );

    resolveAgentApproval(currentAgentApproval()!.id, false);
    expect(await second).toBe(false);
  });

  test("an aborted step closes the prompt and resolves false", async () => {
    const controller = new AbortController();
    const pending = requestAgentApproval("Runs todos:add", { signal: controller.signal });
    expect(currentAgentApproval()).not.toBeNull();

    controller.abort();
    expect(await pending).toBe(false);
    expect(currentAgentApproval()).toBeNull();
  });

  test("an already-aborted signal resolves without showing anything", async () => {
    const controller = new AbortController();
    controller.abort();
    const pending = requestAgentApproval("never shown", { signal: controller.signal });

    expect(await pending).toBe(false);
    expect(currentAgentApproval()).toBeNull();
  });

  test("subscribers hear adds and settles", async () => {
    let calls = 0;
    const unsubscribe = subscribeAgentApprovals(() => {
      calls += 1;
    });

    const pending = requestAgentApproval("Deletes 1 file");
    expect(calls).toBe(1);

    resolveAgentApproval(currentAgentApproval()!.id, false);
    expect(calls).toBe(2);
    await pending;

    unsubscribe();
    const after = calls;
    requestAgentApproval("ignored by the unsubscribed listener").then((approved) => {
      expect(approved).toBe(false);
    });
    resolveAgentApproval(currentAgentApproval()!.id, false);
    expect(calls).toBe(after);
  });
});
