# Stable public interfaces and an evolving implementation

Accepted for 0.4.0.

Scripts automate the CLI while maintainers still adapt observers, proposal search and storage. The CLI command shapes, selected JSON fields and documented exit behavior form the public interface described in the [CLI contract](../cli-contract.md). Every added stable field needs a contract test at that interface. Incompatible changes require a versioned form and a reader or migration test for the prior compatible form. Internal function exports, private Git refs and benchmark fixture formats remain implementation details.

The execution module owns interpretation of each supported domain. Qualification compares workflow cohorts using the same routing feature projection. Initial activations and later promotions must protect already declared invariants. Existing ledger and backup readers remain part of the tested compatibility surface. Keep Git as the storage implementation while it meets the documented local bounds. A replacement storage seam needs a demonstrated operating constraint, a second implementation and compatibility tests on the same ledger behaviors.

This applies the Linux practice of documenting stability at the user-facing interface and Matt Pocock's practice of using a narrow test surface over a deeper module.

The local archive module owns bounded input reads, staging, cancellation before publish and cleanup. Artifact capture, web reconstruction and RTL generation supply their own evidence and manifest. They share the publication operation, while each replay command recomputes and validates its own result. The CLI and MCP keep their existing entry points and formats. This seam has four callers and keeps filesystem policy in one place. [Linux interface stability](https://docs.kernel.org/process/stable-api-nonsense.html)
