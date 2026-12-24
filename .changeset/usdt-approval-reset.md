---
'@osero/client': patch
---

Submit the hosted API's Approval Reset for tokens such as USDT that reject changing one non-zero allowance to another. When the current allowance is insufficient but not 0, the Hosted Swap Workflow now returns the reset (`approve(spender, 0)`) first and the exact approval after the Quote Refresh. Previously the SDK skipped the reset and the approval reverted.

Execution plan validation accepts an ERC-20 approval of 0 as a result. `prepareSwap` still never creates one.
