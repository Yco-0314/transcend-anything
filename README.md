# Transcend Anything

**超越一切 · Make Everything RSI.**

Transcend Anything（TA）的目标是让任何可观察、可验证的系统都能持续改进，也让产生改进的方法本身持续进化。这包括你交给 TA 的代码、工作流程和数据，也包括 TA 自己。

你定义什么算更好、哪些行为必须保住。TA 让现行方案和候选方案处理相同的输入，逐项列出修好的问题和新引入的错误。采用一次改动之后，还可以把这次学到的方法用在下一批陌生任务上，检验同样的预算能否换来更好的结果。

比如，一张本该交给订单组的工单被送去了人工审核。你改了分流规则，TA 让新旧两版处理同一批工单。你能看到这张工单去了哪里，也能看到之前分对的账单有没有跟着改错，再决定是否启用新版。

从源码目录运行 `sh examples/routing-demo.sh`，就能看到订单改道、账单分流保持正常，以及一次回滚。需要 Node.js 24.22.1 和 Git。 [演示及回执说明](docs/first-run.md) · [0.2.0 发布说明](docs/releases/v0.2.0.md)

## 让改进的方法也能迭代

把这张订单送对，是一次修复。如果这次复核还改变了 TA 提出分流规则的方式，就可以检验递归自我改进（RSI）是否发生。让保留经验的方法和每轮从头开始的方法处理同一批新订单，给它们同样多的复核机会，再与现行规则比较。接下来几轮，谁分对得更多？哪些原先正确的路由退步了？这些结果决定了哪种方法值得继承。 用 `ta method-compare` 可以逐轮比较继承经验、每轮重置、初训后冻结和现行强方案，查到每种方法修好或改错了哪些任务，以及它用了多少次复核。 [多轮对照与独立评分](docs/cli-contract.md#compare-a-method-across-successive-rounds)

如果两套分流方法把一个问题送到同一部门，查询真值仍能发现两者共同犯的错。要决定下一批用哪套方法，可以先把复核用在分歧上。TA 会列出需要的标签，保留两套方法各自的成本，并报告未复核的部分最多可能藏着多少错误。[真实分流回测和复现步骤](studies/selector-review/README.md) · [音频与分流的历史对照](studies/selector-memory/README.md)

理解和重建一个系统，可以从观察它的实际行为开始。对编译器，验收要追到生成代码的真实行为。对工单分流，收益要落到后来收到的工单上。我们希望把这套方法延伸到语言、内核、处理器和科学工程，让每个领域都能用自己的证据检验改进。 [计算、推理与发现](docs/computation-roadmap.md)

两段代码都能求出两个有序列表的交集，哪段更省比较？运行 `node examples/learned-rule-demo.mjs`，TA 会从过去的实际比较次数中学出何时切换算法，再让新规则、冻结规则和手写公式处理 80 个新输入。输出把训练开销和交付开销分开计数。工单分流也能用同一接口学习何时切换方法。 [规则训练、盲测与更新](docs/cli-contract.md#learn-when-to-switch-methods)

几种规则都能解释眼前的结果，接下来测什么最值得？运行 `node examples/probe-demo.mjs`，看 TA 如何选择能区分复数规则的数字。你可以在查询之前复核整棵决策树，知道最坏要花多少次观测。若真实行为落在目录之外，TA 会用完整的独立观测追加一个候选，而不是猜出缺失答案；新目录仍需重新核验，并在未来任务上证明收益。 [选择观测、修复目录并核对预算](docs/cli-contract.md#plan-a-distinguishing-experiment)

如果你能给一个系统输入一组开关，再读回输出，也可以让 TA 找出每个输出复制、翻转了哪一位，或是否始终为常量。一个函数的位序转换和一幅黑白图像的镜像处理可以用同一条命令检验。把一批新输入留到最后，能看到哪些推断成立，也能拿到推翻推断的第一个反例。 [从输入输出重建字段映射](docs/cli-contract.md#reconstruct-a-binary-field-mapping)

有测量偏差时，一次越界读数值得动原件吗？运行 `node examples/measurement-demo.mjs`，看一个导出时间戳时丢掉了毫秒的系统。TA 用已复核的读数估计偏差范围，在新记录上给出修正量；遇到来源未知的记录则交给人复核。每次决定都能追溯到当时的校准数据。 [测量、复核与更新](docs/cli-contract.md#decide-whether-a-noisy-measurement-warrants-a-correction)

一次改进值不值得采用，要在相同预算下比较结果质量、耗时和模型用量，并计入失败、重试和人工复核的成本。生产团队可以据此上线、追溯和回滚。开源贡献者可以复现实验、接入自己的任务，也可以用新的反例推翻已有结论。 [试点与评测方法](docs/pilot-protocol.md) · [架构约定](docs/adr/0001-public-interfaces.md)

团队也可以在打开答案前定下采用条件，例如分流至少多答对一题、账单任务继续答对、冷启动最多多用两次复核。`ta method-compare --policy` 按登记的条件检查。若所有方法都在同一道题上失败，`--coverage` 会列出这道题，让下一轮能从增加证据或提出新方法开始。 [采用条件与共同失败](docs/cli-contract.md#evaluate-a-preregistered-adoption-policy)

一个可以自己验证的例子是把输入加一并封顶在 255。旧程序遇到 65,535 会溢出为零。用 `ta u16-trial` 把新旧程序与独立答案比较，检查全部 65,536 个输入，报告会指出第一个反例。归档里同时有独立 C11 和 Linux Kbuild 两种目标源码，可交给各自的工具链验证。 [示例与命令](docs/u16-language.md)

一层整数推理有很多零权重时，跳过它们可以少做乘加，但也要存储索引。把权重、偏置、输入和预期输出交给 `ta int8-linear-trial`，就能生成稠密和稀疏两种 C11 算子，看到每种需要多少字节、多少次乘加。要知道哪份在自己的 CPU 上更快，可以指定本机编译器，编译两份代码，逐项验算后交错计时。[推理算子试验](docs/cli-contract.md#verify-and-measure-an-int8-linear-operator)

如果两个输出都需要 `2*x[0] - 3*x[1]`，TA 可以从权重中找出这段重复计算，生成一份只算一次的 C11 内核，同时给出逐行计算的对照版。两份代码都能与你自己的 C 编译器一起使用。随附的检查程序会逐列核对系数，遇到算错的输出会打印反例。[生成并验证专用内核](docs/cli-contract.md#generate-kernels-from-shared-weights)

把多层接起来，累加值完全相同的两个程序也可能因舍入方式不同而给出不同答案。TA 可以找出能区分两种结果的输入，也能用目标设备上观测到的中间值逐层确定舍入方式，再生成一份完整网络的 C11 实现。[编译和复核整网](docs/cli-contract.md#compile-a-network-for-a-measured-rounding-convention)

对工单分流，`improvement-collect` 从文本来源中挑选待复核样本，`improvement-collect-review` 把复核标签与当时的流程输出逐条对照。这样可以看出有限的复核名额发现了多少错误，也可以找出哪些建议仍缺少可信的标签。要证明分流真的变好，还要在后续工单上检验新版规则。 [采样、复核与回放](docs/cli-contract.md#collect-workflow-text-for-review)

如果复核显示同一主题里有两类不同的工单，可以让 TA 从已有标签训练一个读取标题的候选，同时保留按主题分流的基线。先让两者对新工单给出预测，再打开复核标签，逐张看哪些修对了、哪些改错了。如果只来得及复核一部分，TA 可以列出哪些未判定的工单还能改变两版的胜负，并算出这批工单最多可能多分对或少分对多少张。新标签可以用来训练下一版，每一版都要在后来收到的工单上重新接受检验。 [训练、盲测与反馈](docs/cli-contract.md#train-and-check-a-text-router)

有些工单在提交时就写了收件台。你可以设定，只有这个收件台积累了足够多的复核，且多数工单确实归同一个团队，TA 才按它分流。陌生收件台的工单继续按文本判断。两种方法处理同一批新工单，你能看见这个字段实际多分对了几张，也能查到每次判断有多少历史记录支撑。 [运行收件台示例](docs/cli-contract.md#route-using-a-field-available-at-intake)

复核结果可能几轮之后才到。把实际送审的工单登记下来，结果回来时，TA 会核对当初的预测，再把它用于下一版。这样后来拿到的答案可以帮到未来的工单，过去的成绩也有据可查。 [登记并接收晚到的复核](docs/cli-contract.md#apply-a-review-that-arrives-after-the-next-batch)

如果所有候选都错在同一个日期，换一种挑选规则的办法也修不好它。TA 可以列出这些共同漏掉的日期，再用排程当时已经公开的公告生成新规则。每条改动都能追溯到公告原文。 [检查候选共同遗漏的用例](docs/cli-contract.md#find-mistakes-shared-by-the-whole-catalog) · [从公告生成规则](docs/cli-contract.md#propose-workflow-rules-from-dated-notices)

## 安装与运行

0.2.0 是面向本地受监督试点的开发者预览版。可以从 GitHub 发布页取得源码和安装包，再按校验说明完成本地安装。[0.2.0 下载](https://github.com/Yco-0314/transcend-anything/releases/tag/v0.2.0)

安装包没有 npm 运行时依赖。CLI 使用 Node.js 24，Git 账本和版本管理命令需要本机 Git。验收使用 Node.js 24.22.1。源码构建使用开发依赖 TypeScript。

```sh
npm ci --ignore-scripts
npm test
npm pack
npm run verify:package -- ./transcend-anything-0.2.0.tgz
```

在另一个目录安装生成的 tarball，并运行 `ta`。

```sh
npm install --ignore-scripts --no-audit --no-fund /path/to/transcend-anything-0.2.0.tgz
npx --no-install ta analyze /path/to/javascript-project
npx --no-install ta artifact-capabilities
```

安装后默认在当前目录写入运行归档。涉及 Git 候选、晋升、回退或改进账本时，用 `ta --workspace /path/to/git-workspace <command>` 指定工作区。独立演练使用单独的 Git clone。同一仓库的 worktree 共享 Git 引用。

## JavaScript 取证与规则试验

TA 对已解包的 `.js`、`.mjs` 和 `.cjs` 文件做静态语法检查，记录导入绑定、具名转导出和动态导入。每处观察引用源文件的 SHA-256 和半开 UTF-8 字节范围，重复出现的导入各保留自己的位置。原始证据包含确定性的源码清单。动态目标无法静态确定时，默认投影将其列为未知。字面动态目标可从原始证据读取。

在同一轮试验里，基线和候选规则共用每个样本的一份观察。源码模式默认尝试 `namedReexports` 规则的另一个值。传入候选规则文件可评估自选候选。可选的 `--codex` 模式使用已登录的 Codex CLI，把开发集失败结果与规则定义交给提案器。

```sh
npm run analyze -- fixtures/development/named-import
npm run iterate
npm run evaluate -- ./candidate.json
npm run replay -- /path/to/run
```

试验归档包含样本副本、两版规则、原始观察和报告。普通 `replay` 会重新取证并核对判定。

### 源码、引擎与提案策略

`ta code-trial <baseline-ref> <candidate-ref> [policy.json]` 用同一份证据比较两个本地 Git 提交。候选是基线上的一个提交，只改 `src/project-observations.ts`。源码归档绑定样本、规则、两版转换源码和评估器身份。复制整份目录后，用匹配评估器的 TA 程序运行 `ta replay --archived-evidence /path/to/copied-run`，读取保留的观察并重新评分。

`ta engine-trial <worker> [repetitions]` 使用 TA 的 JavaScript 观察作为基线，比较调用方提供的可执行候选。对照逐项核实原始事实、统一投影、重复结果和语法失败行为。

`ta strategy-trial` 用固定样本验证两轮提案策略交接。`ta strategy-trial --codex` 启用显式模型提案。可用 `strategy-init`、`strategy-next` 和 `strategy-promote` 在 Git 工作区验收并启用策略，再用 `strategy-status`、`strategy-rollback` 和 `strategy-restore` 检查或切换版本。`strategy-validation` 对照活动策略、父代和固定的失败证据优先策略。

### 评测与晋升

`ta benchmark prepare <code-trial-run> [suite]` 为独立样本冻结任务说明、原始 TA 观察和候选转换后的输入。新评测用 `raw` 表示原始观察，用 `projected` 表示从同一份观察提取的任务信息。按报告给出的路径做等额配对任务，每次只读一份证据。答案使用准备阶段给出的任务 ID 和输入组名，保存在 `answers/<task>/<arm>.json`。`ta benchmark score <benchmark-run>` 校验证据并统计任务通过数、精确关系、证据核验和输入字节数。

`ta promotion-check <code-trial-run> <benchmark-run> [benchmark-run ...]` 核对源码、试验和配对评分。它要求源码试验无回归，还检查准确性和每项输入大小。通过后可用 `ta promote <promotion-decision-directory>` 启用已验收的版本。`ta release-status` 检查活动版本和运行时，`ta requalify` 在运行时变更后复验该版本，`ta rollback` 回到可运行的父版本。

## 本地制品取证

```sh
ta artifact-capabilities
ta artifact-capture analyze-javascript-application /path/to/extracted-source
ta artifact-capture inspect-elf-dependencies /path/to/program.elf
ta artifact-capture inspect-linux-module /path/to/driver.ko.zst
ta artifact-capture inspect-pe-imports /path/to/program.exe
ta artifact-capture inspect-macho /path/to/program.dylib
ta artifact-capture inspect-wasm-interface /path/to/module.wasm
ta artifact-capture inspect-sqlite-metadata /path/to/local.sqlite
ta artifact-capture inspect-source-map /path/to/module.js.map
ta artifact-capture inspect-java-class /path/to/Example.class
ta artifact-capture inspect-model-artifact /path/to/model.gguf
ta artifact-replay /path/to/capture-directory
```

制品观察使用显式本地输入。ELF 支持头部、注记、已登记的节、动态依赖、函数符号、动态函数／对象导出和命名重定位引用；导出保留可见性、GNU 版本定义、库级版本需求、默认／隐藏位与字节证据，引用保留目标类型；`.eh_frame` 还可提供 CIE 和 FDE 函数范围，但不执行重定位或 unwind 指令。PE 支持选定的头部、导入表及托管元数据标识。Mach-O 支持薄文件和通用文件的 load command、dylib 声明、RPATH 和 UUID。Wasm 支持 Core 模块的节清单和导入导出接口。SQLite 支持主数据库文件的页、编码和 schema 对象元数据。Source Map V3 支持平面映射和内嵌分段映射的位置。Java class 支持类身份、父类、接口，以及声明中的字段和方法。`artifact-capabilities` 列出全部入口和输入条件。 [支持的制品与回执](docs/cli-contract.md#local-artifact-receipts)

本地 MCP 客户端可启动 `ta --workspace /path/to/artifacts mcp`。采集时设置 `inlineEvidenceLimit`，小份证据就能随回执一次返回，超出预算的证据可用回执编号分页读取。 [MCP 接入](docs/cli-contract.md#mcp-over-standard-input-and-output)

核对 Linux 驱动构建产物时，TA 可以从原始或压缩的内核模块中读出许可证、别名、依赖和参数声明，保留同名字段及其在 ELF 中的字节位置。对同一个模块重新打包，文件摘要会变，展开内容的摘要仍然相同。这能防止把开发时见过的模块算成新的验收样本。 [内核模块元数据](docs/cli-contract.md#linux-module-declarations)

观察结果标记可识别范围、部分读取或无法识别的情况。签名块与加固标记属于结构观察。工具无需打开网络捕获会话、加载或运行目标程序，也不会解压归档成员。JavaScript 源目录应与运行归档分开放置。

采集目录包含 `capture.json`、`capture.sha256` 和 `evidence.json`。`artifact-replay` 核对采集清单和原始证据字节，搬移后仅需归档副本。`inspect-model-artifact` 可从本地 GGUF 或 safetensors 文件读取张量声明、元数据及数据范围。它只读取有上限的模型头，另存 `header.bin` 供离线重新解析。权重内容不进入归档。

对于自有 ELF 的节大小声明，可登记指定字节后运行配对检查。

```sh
ta artifact-enroll inspect-native-sections /path/to/owned-elf
ta artifact-capture inspect-native-sections /path/to/owned-elf
ta artifact-compare /path/to/capture-directory ./claims.json
ta artifact-compare-replay /path/to/comparison-directory
```

## 从观察重建可运行网页

用页面标题、主标题、状态文字和按钮的操作轨迹生成独立 HTML。每条轨迹从同一初始视图开始。新观察可以补足上一版缺少的操作，零网络依赖的生成物可直接在浏览器打开。

```sh
ta rebuild-web fixtures/web-rebuild/study.json
ta rebuild-web-check /path/to/web-build fixtures/web-rebuild/check.json
ta rebuild-web-replay /path/to/web-build
```

`rebuild-web` 输出 `runDirectory`，其中的 `index.html` 是候选。示例的检查路线与输入轨迹不同。若同一画面和按钮有冲突结果，TA 会按需细分相关画面，最多使用四个近期观察事件。 [观察合同](docs/cli-contract.md#observed-web-behavior)

## 验证布尔推理与组合逻辑

`ta logic-trial fixtures/logic/full-adder.json` 从布尔表达式生成候选，对每个输入组合核对独立真值表，并输出首个反例、运算符数和表达式深度。`ta logic-export-rtl fixtures/logic/full-adder.json` 将通过验收的候选导出为独立的组合逻辑 SystemVerilog 模块。 [计算与推理验证](docs/computation-roadmap.md)

`ta rtl-state-trial fixtures/logic/sequence-detector.json` 从同步复位状态机合并等价状态，核对可达状态对，并导出基线与候选。两个模块和输入可通过 `ta rtl-state-replay` 独立复验。

`ta reasoning-campaign fixtures/reasoning/campaign.json` 用布尔可满足性和有向加权最短路径检验选择策略。固定、重置和继承三组共用预算及独立判据。版本 3 还能把首轮学到的经验冻结，用相同输入检验后续更新是否值得。回执包含搜索和留出成本及具体反例，`ta reasoning-campaign-replay` 可重算整份回执。 [推理对照合同](docs/cli-contract.md#reasoning-campaigns)

试验的第 2 版按输入结构比较候选，固定对照已包含 Horn 前向推导和等权图 BFS。协议通过 `adoptionHorizon` 声明预计使用量。继承组据此停止反复测试缺少成本收益证据的策略，回执同时保留预测和实际结果。

声明文件形如 `{"version":1,"claims":[{"id":"text-size","section":".text","sizeBytes":64}]}`。比较报告给出完整 TA 观察和紧凑投影的判断及各自的输入字节数。回放从封存的观察和声明重建报告。

## 连续改进代码与流程

源码中的 `examples/report-formatter/` 提供一个黑盒验收示例。`ta object-trial <baseline-directory> <candidate-directory>` 通过两版的公开入口运行同一组检查，将样本和逐项结果归档。用 `ta replay <run-directory>` 复验。

在 Git 工作区为每个对象指定 ID、初始工件和维护者保管的验收用例。工作流工件按规则返回 `queue` 或 `followUp` 建议。代码工件公开单份 JSON 输入输出的入口，由受限 Node 子进程运行。数据质量域提供声明式必填、类型、范围和枚举规则，可用 `ta improvement-domain data-quality` 查看契约。

库存表里缺了零件名称时，可以用 `record-linkage` 对象按序列号或目录编号关联明细。每个补入的值都注明来自哪条明细、哪个字段。编号互相矛盾时，TA 把原记录交回复核。复核结果可以用来调整下一版允许使用的匹配键。 [记录对齐示例与验收](docs/cli-contract.md#reconcile-a-record-with-source-details)

工作流规格示例

```json
{
  "domain": "workflow",
  "artifact": {
    "defaultQueue": "general",
    "rules": [{ "when": { "priority": "urgent" }, "then": { "queue": "urgent-review" } }]
  },
  "cases": [
    { "id": "urgent", "input": { "priority": "urgent" }, "expected": { "queue": "urgent-review" }, "protected": true },
    { "id": "order", "input": { "topic": "order", "orderId": "held-out" }, "expected": { "queue": "orders" } }
  ],
  "gate": { "minPairs": 1, "minAgeMs": 0 }
}
```

```sh
ta improvement-init helpdesk spec.json
ta improvement-run helpdesk task.json
ta improvement-feedback helpdesk RUN_ID outcome.json
ta improvement-next helpdesk
ta improvement-propose helpdesk --budget 2
ta improvement-run helpdesk similar-task.json TRIAL_ID
ta improvement-feedback helpdesk SHADOW_RUN_ID paired-outcome.json
ta improvement-promote helpdesk TRIAL_ID
```

反馈 JSON 包含 `source` 和 `baseline: { "accepted": false, "protectedPass": true }`。对照运行还需 `candidate`，可用 `expected` 给出校正后的输出。候选从已登记的开发反馈生成，也可以传入显式候选池。数据质量对象可根据成熟反馈提出枚举增删，每次以一项现有检查的错误放行或错误拒绝为证据。标签存在冲突或增删将留下空枚举时，保留相应原规则。晋升独立重评，要求至少修复一项、保住已有通过项与受保护项，并检查配置的成熟对照反馈。

代码对象可以在自有模块里用 `/* ta:edit */` 标出允许调整的运算符，例如 `weight /* ta:edit */ < limit`。如果纠错反馈显示结果数组少了几项，TA 也可以针对 `.slice(0, N)` 等字面量截取范围提出局部修改。保留一条确实应该截断的用例，就能检验放宽上限会不会带来新错误。 [候选生成、历史反馈与验收](docs/cli-contract.md#generated-coding-candidates)

比如同一份报表里，预览要保留一行，明细要返回第二到第四行。你可以把正确的完整输出交给 TA，用 `--use-feedback` 让它逐处试验截取范围，再核对预览和明细。回执会列出为找到这次改动执行了多少次开发样本。[用纠错结果修报表](docs/cli-contract.md#infer-an-array-window-from-corrected-output)

两种修法都能通过已有样本时，可以让 TA 从未标注的输入里选一条复核。你给每条输入标出复核成本，TA 比较各候选的预测，挑出一次复核最能区分候选的输入。对数据检查，你也可以列出允许调整的必填项，让 TA 从已复核的完整记录中判断哪些项需要新增或取消。两种方法提出的候选都可以在后续独立记录上验收。[挑选复核样本](docs/cli-contract.md#choose-an-input-for-review) · [从复核中调整必填项](docs/cli-contract.md#learn-required-fields-from-reviewed-records)

`ta improvement-analyze OBJECT <javascript-directory> [trial-id]` 为 JavaScript 投影器准备 `{facts, policy}` 输入。`ta improvement-run-evidence OBJECT <capture-directory> [trial-id]` 向代码对象提供已核对的制品归档。回执关联输入内容、来源和活动版本。

### 运行、复验与恢复

使用 `ta --help` 和 `ta --version` 检查安装。生产试点对象在初始配置中声明 `"profile": "production"`，并提供保护用例和配对反馈门槛。初始版本保护项失败会阻止初始化。工作流的独立性以实际参与路由的字段为准，不受额外元数据影响。

运行 `ta improvement-run --strict` 时，任一执行臂失败会返回退出码 1 并保留回执。`ta improvement-health` 可按配置检查活动版本的回执窗口。完整退出码、兼容范围和恢复步骤见 [CLI 契约](docs/cli-contract.md) 和 [运行手册](docs/production-operations.md)。

```text
ta improvement-run-once <object> <request-id> <input.json> [trial-id]
ta improvement-run-screened <object> <profile.json> <input.json> [request-id]
ta improvement-requalify <object> [release-id]
ta improvement-group-requalify <group> [round-id]
ta improvement-backup <path>
ta improvement-backup-restore <path> <sha256>
```

- `improvement-run-once` 将请求 ID 绑定到指定对象的输入和试验。同一请求可取回原回执。改用不同输入或试验时，账本会拒绝复用该 ID。
- `improvement-run-screened` 可用于声明式对象。版本为 `1` 的 `fields` 配置用 `presence` 将指定字段转为布尔值，也可设置 `marker`，只在原字段存在时写入一个固定类别。用 `enum` 仅接纳列出的类别值。账本保存筛选后的输入，请求 ID 以摘要保存。请使用随机、不含业务信息的请求 ID。例如 `{"version":1,"fields":{"topic":{"kind":"enum","values":["order","returns"]}}}`。
- 发布回执分流可用 `sha256-agreement` 核对多份摘要，并用 `all-true` 要求几项验收均明确为真。进入账本的是一致性状态和验收标记。 [筛选合同](docs/cli-contract.md#screened-inputs)
- `improvement-requalify` 在当前运行时重跑批准版本的归档验收。组合成员用 `improvement-group-requalify` 同时核对成员资格和归档的组合结果。

用 `improvement-status` 查看活动和历史版本，`improvement-rollback` 或 `improvement-restore OBJECT RELEASE_ID` 切换直系版本，`improvement-replay OBJECT RUN_ID` 重现已记录的运行。`improvement-rescore OBJECT TRIAL_ID suite.json` 用新套件复评归档中的两版。`improvement-group-promote` 对相依成员验收后原子切换，`improvement-group-run` 执行活动组合。`improvement-correct` 追加反馈修订，撤回受影响的版本和组合。若无可用组合，组合进入暂停状态。

`improvement-backup` 将 Git 账本、已封存的原生制品证据和比对，以及选样归档放进同一份校验包。用 `improvement-backup-restore` 恢复到新 Git 工作区后，可以直接用原回执复验当时选了哪条输入。中断后可用原包和 SHA-256 重试。原始制品、制品登记、算子试验及其他外部材料另行备份。[恢复与旧备份兼容](docs/production-operations.md#recover-and-verify)

用 `improvement-workspace-export workspace.bundle` 保存工作区，在新 Git 工作区运行 `improvement-workspace-import workspace.bundle SHA256`。归档和 Git bundle 可能包含业务数据和反馈，按原始数据的权限保存。单对象的 `improvement-export` 与 `improvement-import` 也接受对应的 bundle 与 SHA-256。

### 合成预检

```text
ta improvement-preflight <packet.json> <sha256>
```

源码自带一份冻结协议示例，可在本地试跑。

```sh
packet=fixtures/preflight/routing.json
sha256=$(shasum -a 256 "$packet" | cut -d ' ' -f 1)
node src/cli.ts improvement-preflight "$packet" "$sha256"
```

预检使用 `mode: "synthetic"`。它检查协议哈希、开发集与留出集的独立性、同版本对照一致性、弱对照能否拉开事先设定的差异，以及缺少证据、标签冲突或反馈未成熟时能否拒绝。运行记录声明的操作预算和本地执行耗时。真实操作时间、模型成本、长期留出效果与生产增益仍需独立试点测量。参见 [真实任务试点协议](docs/pilot-protocol.md)。

随附的代码与流程样例均为合成材料。用 `ta improvement-learning fixtures/improvement-learning/forward-routing.json` 可以看出七月的分流方法从六月的复核中学到了什么。它比冻结在起点的方法少试一次，与现行规则打平。报告分开列出改对、改错和没有得到配对评分的样本。`ta improvement-audit <packet.json>` 用独立挑战检验验收能否拒绝故意退化的候选。 [持续学习对照实验](docs/cli-contract.md#test-whether-another-round-of-feedback-helps)

[贡献指南](CONTRIBUTING.md) · [安全报告](SECURITY.md) · [版本记录](CHANGELOG.md) · [来源与许可证说明](PROVENANCE.md) · [MIT 许可证](LICENSE)

[从软件架构走到计算基础](docs/computation-roadmap.md)覆盖编译器、ISA、RTL 和物理实现的独立验收。
