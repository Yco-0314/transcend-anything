# Transcend Anything

**Make Everything RSI.**

Our goal with Transcend Anything (TA) is to let any system whose behavior you can observe and verify keep improving, including the method it uses to find improvements. That applies to the code, workflows and data you bring to TA, and to TA itself.

You decide what better means and what must keep working. TA runs the current and proposed versions on the same inputs and shows which mistakes the change fixes and which it introduces. After adopting a change, you can test whether the method that found it delivers better results on unfamiliar tasks with the same budget.

An order that belongs with the orders team lands in manual review. You change the routing rule. TA runs both versions on the same tickets so you can see where the order went and whether last week’s billing tickets still reach the right team. You can inspect the results before switching and replay the decision later.

[Try it](#try-it) · [What you can do](#what-you-can-do) · [0.1.0 preview](../docs/releases/v0.1.0.md) · [简体中文](../README.md)

## Try it

From a source checkout with Node.js 24.22.1 and Git, run the order-routing demo.

```sh
sh examples/routing-demo.sh
```

```text
Shadow: manual -> orders. The original release is still active.
Protected route: billing -> billing
Paired result reproduced.
```

The demo uses synthetic tickets in a temporary Git workspace. It also approves the fix, records the qualification digest, and rolls back. [Walkthrough and receipts](../docs/first-run.md)

## What you can do

- **Change a workflow.** Test whether the intake desk on a ticket helps it reach the right team. Send selected tickets for review and use the answers when they arrive, even several batches later. [Routing and delayed reviews](../docs/cli-contract.md#apply-a-review-that-arrives-after-the-next-batch)
- **Improve a code module.** Teach a JavaScript analyzer to recognize a new import pattern and check it against the cases you already support.
- **Adjust a data rule.** Accept a valid record that was being flagged while continuing to catch the errors you care about.
- **Fill gaps in a dataset.** Match an inventory record to its source by serial or catalog number. Trace each filled value to a source field and send conflicting matches for review. [Record reconciliation](../docs/cli-contract.md#reconcile-a-record-with-source-details)

Two outputs of an integer layer may need the same weighted sum. TA can find that repetition, generate a C11 kernel that shares the calculation, and give you a second version to compare. Compile either one with the supplied checker to test every coefficient. [Generate and verify a kernel](../docs/cli-contract.md#generate-kernels-from-shared-weights)

TA also reads local software artifacts. Its JavaScript analyzer cites the file, hash and byte range behind each observed import. [Analysis commands](../README.md#javascript-取证与规则试验)

## How would you know the next change is better?

Fixing one misrouted order improves the rule. Learning how to find the next routing mistake could improve the way you write rules. To test that, give the method that learned from past reviews and the method that starts fresh the same new orders and the same review budget. Compare both with the rule you already use. Count the mistakes each one fixes and the orders it starts getting wrong.

We call this recursive self-improvement (RSI) when what TA learns changes how it proposes the next improvement. The test is whether that method helps on tasks the next round has never seen. [How to evaluate a pilot](../docs/pilot-protocol.md)

Run `node examples/learned-rule-demo.mjs` to see TA learn when to switch between two set-intersection algorithms. It checks every output against an independent answer, then reports how many comparisons the learned rule, the frozen rule and a hand-written estimate used on 80 new inputs. The cost of obtaining the training evidence appears alongside the savings. [Learn a selection rule](../docs/cli-contract.md#learn-when-to-switch-methods)

When several rules explain the same result, which input should you try next? Run `node examples/probe-demo.mjs` to watch TA choose numbers that distinguish plural rules. You can check every path and its worst-case cost before querying the formatter, then test the inferred rule on another number. [Choose observations and verify the budget](../docs/cli-contract.md#plan-a-distinguishing-experiment)

You can replay two of those tests. On time-zone conversion, the method that kept learning and the method frozen after training both passed 8 of 10 new zones. A fixed lookup passed all 10. On 212 new parliamentary questions, keeping all past reviews routed five more to the recorded answering department than keeping only the latest batch. A nearest-neighbor method still did better when each department counted equally. [Run the code study](../studies/timezone-cache-search/README.md) · [Check the routing results](../studies/parliament-text-routing/forward/README.md)

You can also check how much review a comparison needs. On 127 archived routing tasks, all six methods agreed on 62 answers. Reviewing the other 65 was enough to recover the exact difference in correct answers against all five controls, in every round. Absolute accuracy still depended on the unreviewed answers. [Replay the comparison](../studies/method-comparison/README.md)

When all the available rules miss the same case, a new source can matter more than a different search method. In a historical bank holiday study, human-reviewed notices corrected seven dates when the calendar was prepared a day ahead. One notice was still unavailable 90 days ahead. [Replay the calendar study](../studies/calendar-announcements/README.md)

The 0.1.0 preview is for supervised pilots in trusted local workspaces. [Release scope and validation](../docs/releases/v0.1.0.md)

[Install and verify](../docs/public-release.md) · [CLI reference](../docs/cli-contract.md) · [Operate a pilot](../docs/production-operations.md) · [Contribute](../CONTRIBUTING.md) · [Security](../SECURITY.md) · [Provenance](../PROVENANCE.md) · [MIT license](../LICENSE)
