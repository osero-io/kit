---
'@osero/client': patch
---

Verify each resumed step against its mined transaction and successful receipt before sending the remaining steps. A shared EIP-5792 batch hash cannot verify individual calls and now returns `ConfirmationError`.
