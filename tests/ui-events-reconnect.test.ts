import { afterEach, describe, expect, it, vi } from "vitest";
import { subscribeEvents } from "../ui/src/api.js";

/** Minimal EventSource stand-in: tests drive open/error and the readyState the browser would set. */
class FakeEventSource {
  static CLOSED = 2;
  static instances: FakeEventSource[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  closed = false;
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
}

// Recovery: a restarted kvdiff answers the old stream with 401, and the browser then closes an
// EventSource for good. The UI must reopen it itself instead of claiming to retry.
describe("event stream reconnects after the browser gives up", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    FakeEventSource.instances = [];
  });

  it("reopens a closed stream with backoff and reports the connection state", () => {
    vi.useFakeTimers();
    vi.stubGlobal("EventSource", FakeEventSource);
    const states: boolean[] = [];
    const stop = subscribeEvents(() => {}, (c) => states.push(c));
    const first = FakeEventSource.instances[0];
    first.readyState = 2; // browser gave up (e.g. HTTP 401)
    first.onerror?.();
    expect(states).toEqual([false]);
    expect(FakeEventSource.instances).toHaveLength(1);
    vi.advanceTimersByTime(2_000);
    expect(FakeEventSource.instances).toHaveLength(2);
    // Second failure waits longer.
    const second = FakeEventSource.instances[1];
    second.readyState = 2;
    second.onerror?.();
    vi.advanceTimersByTime(2_000);
    expect(FakeEventSource.instances).toHaveLength(2);
    vi.advanceTimersByTime(2_000);
    expect(FakeEventSource.instances).toHaveLength(3);
    FakeEventSource.instances[2].onopen?.();
    expect(states[states.length - 1]).toBe(true);
    stop();
    expect(FakeEventSource.instances[2].closed).toBe(true);
  });

  it("a transient error the browser retries itself does not open a second stream", () => {
    vi.useFakeTimers();
    vi.stubGlobal("EventSource", FakeEventSource);
    const stop = subscribeEvents(() => {});
    FakeEventSource.instances[0].readyState = 0; // CONNECTING: the browser is retrying
    FakeEventSource.instances[0].onerror?.();
    vi.advanceTimersByTime(60_000);
    expect(FakeEventSource.instances).toHaveLength(1);
    stop();
  });

  it("stopping during the backoff cancels the reopen", () => {
    vi.useFakeTimers();
    vi.stubGlobal("EventSource", FakeEventSource);
    const stop = subscribeEvents(() => {});
    FakeEventSource.instances[0].readyState = 2;
    FakeEventSource.instances[0].onerror?.();
    stop();
    vi.advanceTimersByTime(60_000);
    expect(FakeEventSource.instances).toHaveLength(1);
  });
});
