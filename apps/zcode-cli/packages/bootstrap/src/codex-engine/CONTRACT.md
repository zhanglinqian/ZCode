# Codex engine adapter

Public createCodexEngineModel maps a settled text-only ModelRequest to a fresh Codex app-server thread and maps streamed output and provider-executed command/file items back to ModelEvent. It inherits the local Codex login; credentials never travel in the request. Unknown input/media and unsettled tools are rejected before generation. Approvals use the existing per-session broker and never auto-approve unknown interactions. This adapter does not own task admission, runtime history or the engine-switch transaction.

Permission requests require both lifecycle publishers. The broker is registered before publishing the durable request; the matching resolution uses the current model-invocation trace. Each approval has a fresh ID across threads and preserves the original tool ID. Missing publishers decline escalation. This avoids invisible approvals and cross-turn ID reuse.
