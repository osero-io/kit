---
'@osero/client': patch
---

The ethers and viem adapters now check the active chain before estimating and submitting each step. Both adapters include the plan's chain ID in the requests.
