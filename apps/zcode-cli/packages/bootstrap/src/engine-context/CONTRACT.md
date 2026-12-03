# Engine context

Public entry: index.ts / contract.ts. importEngineContext validates a structured, settled historical batch and appends it atomically to the existing session. It does not execute tools or models. Caller holds the existing session admission boundary and must rehydrate the runtime after commit before accepting further generation.

The SessionStore atomically compares the expected tail, writes messages/parts and an import marker. Batch id + hash retries are idempotent; hash or history revision conflicts fail. Unknown fields and unpaired or unfinished tools are rejected. Workspace must match the persisted session. A successful import does not itself switch engines or authorize remote credentials.

Version 2 adds optional message/tool attachments (validated MIME/base64 data URLs and display names). Version 1 remains text/tool-only with unchanged canonical hashing. Original bytes are stored by the supplied existing ArtifactStore before atomic message commit. Retry reuses the persisted attachment parts of the deterministic batch/message/tool identity; changed content is rejected by the existing batch hash. Attachments remain on the original user/assistant/tool, and import never executes historical tools.
