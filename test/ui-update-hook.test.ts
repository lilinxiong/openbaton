import assert from "node:assert/strict";
import { it } from "bun:test";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { useSelfUpdate } from "../ui/src/hooks/useSelfUpdate.ts";

it("preserves SSE progress when earlier update requests resolve", async () => {
  // The hook harness renders no DOM nodes, so an empty parent is sufficient.
  const root = { firstChild: null } as unknown as HTMLElement;
  const originalFetch = globalThis.fetch;
  const pending: Array<(response: Response) => void> = [];
  globalThis.fetch = (() => new Promise<Response>((resolve) => pending.push(resolve))) as typeof fetch;
  let hook!: ReturnType<typeof useSelfUpdate>;
  function Harness() {
    hook = useSelfUpdate("test", true);
    return null;
  }
  const respond = (job: object | null) => pending.shift()!(Response.json({ job, updateAvailable: true }));
  try {
    await act(() => render(h(Harness, {}), root));
    assert.equal(pending.length, 1);
    const poll = hook.refreshUpdateStatus();
    const check = hook.handleCheckUpdate();
    const apply = hook.handleApplyUpdate();
    assert.equal(pending.length, 4);
    await act(() => hook.handleUpdateSseEvent({ jobId: "new", status: "running", stage: "syncing", logLine: "latest" }));
    const assertLatestProgress = () => {
      assert.equal(hook.updateJob?.id, "new");
      assert.equal(hook.updateJob?.stage, "syncing");
      assert.deepEqual(hook.updateJob?.logs, ["latest"]);
    };
    await act(async () => {
      respond({ id: "old", status: "running", stage: "checking" });
      await Bun.sleep(0);
    });
    assertLatestProgress();
    await act(async () => {
      respond(null);
      await poll;
    });
    assertLatestProgress();
    await act(async () => {
      respond({ id: "old", status: "completed", stage: "completed" });
      await check;
    });
    assertLatestProgress();
    await act(async () => {
      respond({ id: "new", status: "running", stage: "checking" });
      await apply;
    });
    assertLatestProgress();
    assert.equal(hook.updateInfo?.updateAvailable, true);

    const stalePoll = hook.refreshUpdateStatus();
    const freshPoll = hook.refreshUpdateStatus();
    const staleResponse = pending.shift()!;
    await act(async () => {
      respond({ id: "new", status: "completed", stage: "completed" });
      await freshPoll;
    });
    assert.equal(hook.updateJob?.status, "completed");
    await act(async () => {
      staleResponse(Response.json({ job: { id: "new", status: "running", stage: "checking" } }));
      await stalePoll;
    });
    assert.equal(hook.updateJob?.status, "completed");
  } finally {
    globalThis.fetch = originalFetch;
    await act(() => render(null, root));
  }
});
