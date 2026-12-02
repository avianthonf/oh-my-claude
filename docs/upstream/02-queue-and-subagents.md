# ctx.queue and ctx.subagents for extensions

Repo: github.com/can1357/oh-my-pi.

## Motivation

oh-my-claude exposes the session queue and subagents to Claude. Today both need workarounds because the extension API does not expose them:

1. **Queue.** `takeover` (`src/daemon/state.ts`) refuses when a session is busy with a non-empty queue, because the extension cannot read queue contents. The daemon can only ask the session to `abort_and_restore_queue`, and it has to refuse when that RPC is unavailable. RPC already reports the queue through `queue_update` and `get_state.queuedMessages`, but the extension has no API over the same data.
2. **Subagents.** `message` and `cancel` for subagents are relayed through the main agent (`viaAgent` in `src/daemon/state.ts`). Each relay costs a model turn and depends on the model complying with the instruction. Claude cannot list, read, steer, or cancel a subagent directly.

Evidence: the oh-my-claude E2E cases for takeover of a busy session and for subagent steering both depend on these paths.

## Current workaround

- Queue: when the queue is non-empty, takeover is refused with an explanatory error. When it is empty and the session is idle, takeover proceeds.
- Subagents: `message` and `cancel` are sent as a user message to the main agent, which is asked to relay them. Capability reporting marks this `viaAgent`.

## Proposed API

```ts
interface ExtensionContext {
  queue: {
    list(): QueuedMessage[];                       // read-only snapshot, same data as get_state.queuedMessages
    remove(id: string): Promise<boolean>;          // drop one queued message
    restore(): Promise<QueuedMessage[]>;           // abort and return the queue to the caller, same as abort_and_restore_queue
  };
  subagents: {
    list(): SubagentInfo[];                        // id, name, status, parent
    read(id: string, opts?: { tail?: number }): Promise<SubagentOutput>;
    steer(id: string, text: string): Promise<void>;// deliver a message directly to the subagent
    cancel(id: string): Promise<void>;
  };
}

type QueuedMessage = { id: string; kind: "steer" | "follow_up" | "next_turn" | string; text: string };
```

RPC equivalents: `list_queue`, `remove_queued`, `list_subagents`, `read_subagent`, `steer_subagent`, `cancel_subagent`.

## Compatibility

- Additive. `queue_update` and `get_state.queuedMessages` keep their shape.
- `restore()` reuses the existing `abort_and_restore_queue` behavior; no new semantics.
- Subagent steering and cancellation must go through the same paths the main agent uses, so existing limits and permissions still apply.
- Clients that do not call these methods see no change.
