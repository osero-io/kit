---
'@osero/client': patch
---

Verify each resumed step against its mined transaction and successful receipt before sending the remaining steps. Resuming confirmed steps requires raw JSON-RPC access, including `send` on ethers providers. Shared EIP-5792 batch hashes and providers that cannot supply this evidence now produce `ConfirmationError`.
