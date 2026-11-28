# 分流规则更新时，哪些问题值得查答案？

部门分流人员已经有两个预测器，也有一份初训后的分流规则。运营上有两个决定。若本来就要更新，能少查多少官方答案？把更新成本也算进去，更新后的规则值得取代冻结版本吗？

在四个事先登记的英国议会提问日期上，共对 253 个新问题分流，所有问题都有可评分的官方答复部门。两位预测器分别读取标题和收件称呼。只有到下批开始前已成熟的问题才有资格作为训练反馈。全量更新获取了 147 个新标签，选择性更新只请求 90 个，减少了 57 个（38.8%）。四个日期的策略选择、决策树和 253 项分流动作均与全量更新一致。[试验协议](business-protocol.md) · [日期、抽样与去重](business-archive/acquisition.json) · [封存的预测](business-archive/forecasts.json)

| 同一批 253 个问题 | 正确 | 错误 | 受保护的 190 题正确 | 更新需要的新标签 | 含收集反馈的标题调用 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 只查分歧再更新 | 200 | 53 | 190 | 90 | 198 |
| 全量复核再更新 | 200 | 53 | 190 | 147 | 198 |
| 冻结起始分流树 | 218 | 35 | 190 | 0 | 47 |
| 固定强收件称呼规则 | 209 | 44 | 190 | 0 | 63 |

在有资格跳过的 57 个共同预测里，有 9 个实际把问题送错了部门。共同错误无法改变两个方法在这些问题上的胜负，却会影响分流质量。TA 将这些未查答案反映在失败数的上下界中。独立评分方仍检查了全部 253 个结果。[完整评分、调用与保护项](business-archive/results.json) · [评分边界的独立穷举](proof.md)

**采用决定。** 已经同时运行两个预测器、需要重新拟合的流程可以用按分歧取标签的方式重现全量更新。对这次分流，保留冻结的起始树。更新后少答对的 18 题全部出现在 3 月 10 日。当天 77 题中，更新版答对 47 题，冻结版答对 65 题。进入该批次时，最近一批只有 27 个及时成熟的标签。[逐项独立复核](business-archive/audit.json)

官方 API 同时返回了公开答案。表中“新标签”计的是模拟运行中训练方请求的数量。两种更新方式还各需调用称呼预测器 245 次，冻结方案使用了 206 次。各组开始时已经具备 479 条专家训练标签和 578 条分流反馈。四个历史日期的回测没有测量人工工时或线上费用。协议、专家、候选历史与评分器由 Codex 编写。TA 据既往反馈选择训练历史、拟合分流规则并生成复核请求。

## 在干净安装后离线复算

从此仓库的源码根目录开始。构建使用 Node.js 24.22.1，下面的复核程序使用 Python 3.11 或 3.12。首次构建需安装锁文件中的开发依赖。已备好 npm 缓存时可在 `npm ci` 后加 `--offline`。

```sh
scratch=$(mktemp -d)
npm ci --no-audit --no-fund
npm pack --json --pack-destination "$scratch" > "$scratch/pack.json"
archive=$(node -p 'require(process.argv[1])[0].filename' "$scratch/pack.json")
npm install --prefix "$scratch/consumer" --offline --ignore-scripts --no-audit --no-fund "$scratch/$archive"
selector="$scratch/consumer/node_modules/transcend-anything/examples/method-selector.mjs"
python3 -B studies/selector-review/business-trial.py replay "$selector" "$scratch/business"
python3 -B studies/selector-review/business-audit.py "$scratch/business" > "$scratch/audit.json"
cmp "$scratch/audit.json" studies/selector-review/business-archive/audit.json
python3 -B studies/selector-review/proof.py "$selector" > "$scratch/proof.json"
cmp "$scratch/proof.json" studies/selector-review/proof-results.json
```

回放以封存的输入重建两位专家的预测，在历史截止时间内按要求放行标签，再比对封存的预测和评分。真实部门的改派、成交或工时不在这份数据中。若标签昂贵且两位专家尚未全部运行，决定是否采用还取决于额外调用另一位专家的代价。[上一轮历史选择对照](../selector-memory/README.md) · [公开命令与退出码](../../docs/cli-contract.md#request-reviews-for-categorical-predictions)

Contains Parliamentary information licensed under the Open Parliament Licence v3.0. [UK Parliament Written Questions API](https://questions-statements-api.parliament.uk/index.html) · [Open Parliament Licence v3.0](https://www.parliament.uk/site-information/copyright-parliament/open-parliament-licence/)
