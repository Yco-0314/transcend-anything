# Transcend Anything source and package provenance

The [TA license](LICENSE) applies to Transcend Anything project material. The first public 0.1.0 source and package were built from the internally validated 0.5.0 development snapshot. This record also identifies the origins of additions under development on the public branch.

## Source and bundled materials

| Material | Origin and role |
| --- | --- |
| `src/javascript-source.ts` and `src/javascript-syntax.ts` | TA's source inventory, module occurrence scanner, and evidence codec. Syntax validation uses Node.js's built-in VM parser. |
| `src/artifact-*.ts` | TA's bounded metadata readers and evidence commands. Source comments cite the layout references used for ELF, PE/COFF, CLI metadata, WebAssembly, ZIP/APK, firmware formats, HAR, Electron ASAR, and Electron fuse wires. Format names, constants and field layouts identify those external protocols. |
| `src/int8-linear*.ts`, `src/int8-synthesis-*.ts`, `src/int8-network*.ts`, `src/int8-requantization.ts` and `fixtures/int8-linear/` | TA's C11 source generators for a signed integer linear layer, weight-pair search, Q31 rounding code, network compiler, numeric verifiers, timing harness and synthetic examples. Generated C embeds the caller's weights and biases. The fixed-point rounding conventions are described in [LiteRT's integer multiplier implementation](https://github.com/google-ai-edge/LiteRT/blob/4352e261d3f1b3cda00345db5dbd75859d3bf0d3/tflite/kernels/internal/common.cc). |
| `fixtures/production-pilot/ta-authored/` and the adjoining manifests | Synthetic JavaScript and workflow scenarios prepared for TA. Manifests record workload roles, expected behavior, and source hashes where applicable. |
| `fixtures/preflight/`, `benchmarks/` and `examples/` | TA's protocol, scoring, formatter and routing examples. The packaged plural-rule example uses the host Node.js runtime's `Intl.PluralRules` for observations. |
| `src/probe-*.ts` | TA's finite-catalog experiment planners, independent check comparison and replayable case history. Study inputs and the tools used to confirm results are documented with each study. |
| `src/native-*.ts` and `test/native-code-fixtures/` | TA's bounded instruction, reference and ABI readers. The four test ELF images are linked from TA's adjacent C source. The fixture instructions identify the compiler and linker. Linked-image instruction decoding uses a separately installed LLVM executable. |
| `examples/pcm-*.mjs`, `examples/method-selector.mjs`, and `studies/pcm-stream-fit/calibration/fit*.json` | TA's audio conversion and method-selection implementations. The two small calibration records used in tests retain fitted parameters, counts and training digests from generated PCM inputs. |
| `src/improvement-rollout*.ts` and the release rehearsal scripts | TA's rollout, recovery and release verification code. The rehearsal scripts use TA fixtures and dedicated temporary workspaces. |
| `dist/` | Generated JavaScript build of the TA TypeScript source. |
| User-supplied inputs and locally generated archives | Their contents and applicable rights depend on the source inputs, tools and artifacts that produced them. Keep their provenance with the corresponding records. |
| Public routing and audio studies | The dated question records and answering departments are derived from the UK Parliament Written Questions API. Contains Parliamentary information licensed under the [Open Parliament Licence v3.0](https://www.parliament.uk/site-information/copyright-parliament/open-parliament-licence/). The study archives record the source requests, anonymized features, reference answers and file digests. The audio inputs are generated test signals. The native converter measurements, forecasts and scoring programs are described with each study. |

## Toolchain

- **Node.js 24** is the external CLI runtime. TA uses its built-in modules, including the V8 parser exposed through `node:vm`. Node.js and its bundled components carry their own notices. [Node.js 24.22.1 license and notices](https://github.com/nodejs/node/blob/v24.22.1/LICENSE)
- **Git** is external and is used by the ledger, Git-backed trials and release commands. [Git license](https://github.com/git/git/blob/master/COPYING)
- **A caller-selected C compiler** builds the optional native int8 measurement on Linux or macOS. Generating and replaying the two C sources only requires the Node.js runtime.
- **XZ Utils** is an optional external reader for XZ-compressed Linux module files. TA invokes the installed executable when the input has XZ framing. The package uses Node.js for gzip and Zstandard. [XZ Utils](https://tukaani.org/xz/)
- **TypeScript 5.9.3** is the npm development dependency used to compile the release package. [TypeScript license](https://github.com/microsoft/TypeScript/blob/v5.9.3/LICENSE.txt)
- The **Codex CLI** is an external, opt-in proposal tool. GitHub Actions used to build and verify releases are CI tooling. The npm tarball depends on zero runtime npm packages.

## Earlier snapshots and archive compatibility

Earlier development snapshots and optional workers are not bundled as separate runtime dependencies in this preview. Historical pilot corpora and their license notices remain relevant only to copies of those historical fixtures.

The current snapshot ships TA's own observers and synthetic pilot inputs. It retains a reader for compatible, previously generated JavaScript evidence and related historical identifiers. Legacy archive contents keep the provenance recorded by the tools and original inputs.

The 0.4.0 and 0.5.0 candidates also use pinned development-only Node type declarations and their type dependency during source type checking. Historical pilot runs can use archived local release receipts and pinned TA source. These run archives are stored separately from the distributed source and package.
