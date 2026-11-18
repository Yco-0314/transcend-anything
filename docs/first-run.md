# Try a verified improvement

A synthetic order is sent to manual review. The demo adds an orders rule and checks that billing still goes to billing. You can see both versions' decisions before the candidate is approved, then replay the result and restore the original version.

From the TA 0.1.0 source checkout, use Node.js 24.22.1 and Git.

```sh
sh examples/routing-demo.sh
```

From a workspace where you installed the package, run `sh node_modules/transcend-anything/examples/routing-demo.sh`. [Install and verify a release](public-release.md)

## Read the receipts

The demo prints the path of its temporary Git workspace. Open these receipts there.

| File | What it shows |
| --- | --- |
| `shadow.json` | The same request goes to manual review under the original rule and to orders under the candidate. |
| `promoted.json` | The release that was approved and its qualification digest. |
| `billing-receipt.json` | The protected billing decision still goes to the billing queue after activation. |
| `replay.json` and `rollback.json` | The pair reproduced from the archived evidence and the original release was restored. |

The demo uses one synthetic reviewed pair. Choose workload-specific limits, feedback age and sample requirements for a real pilot. [Operating guide](production-operations.md) · [Pilot protocol](pilot-protocol.md)
