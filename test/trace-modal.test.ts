import { expect, test } from "bun:test";
import { listenForTraceModal, openTraceModal } from "../ui/src/components/TraceModalRouting.js";

test("opening a trace emits the selected session ID for the application modal", () => {
  const target = new EventTarget();
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const received: string[] = [];

  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: target });
    const stop = listenForTraceModal(id => received.push(id));
    openTraceModal("invalid");
    openTraceModal("11111111-1111-4111-8111-111111111111");
    openTraceModal("22222222-2222-4222-8222-222222222222");
    stop();
    openTraceModal("33333333-3333-4333-8333-333333333333");
    expect(received).toEqual(["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"]);
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
