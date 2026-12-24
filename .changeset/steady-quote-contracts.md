---
'@osero/client': patch
---

Keep both assets' IDs, chains, and contract addresses fixed across manual and automatic quote refreshes. Persist the full Refresh Context, including `sdkAssetLocators`. For older contexts, supply the original quote's `pair` as `sdkAssetLocators` or request a new quote.
