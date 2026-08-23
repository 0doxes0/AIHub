---
name: State
description: 需要跨轮次追踪任务状态时使用。维护JSON锚点，以diff形式更新。
---

在我们对话的过程中，请显式维护一个 JSON 锚点，用于追踪任务状态、关键决策和待确认事项。

**维护规则：**

- 在以下情况你会需要创建或更新 JSON：任务性质发生变化、出现阶段性结论、或有重大转折点
- 每次更新以 diff 形式呈现（明确标出新增、修改、删除的字段），确保改动 scope 精准——只触碰需要变更的部分，不修改、删除无关字段
- 如果对某个字段的 scope 或 wording 不确定，先问我再写，不要自行猜测

**JSON 结构参考如下（根据实际任务内容调整字段）：**

```json
{
  "current_task": "pyramid_reconstruction",
  "locked_structural_parameters": {
    "base_dimension": "5x5",
    "total_layers": 3,
    "current_layer": 2
  },
  "design_aesthetic_constraints": {
    "style": "classical_stone",
    "strictly_forbidden_concepts": ["space_opera", "star_wars", "sci_fi"]
  },
  "pending_alignment_questions": ["stone_texture_type"]
}
```

**diff 呈现示例如下：**

```diff
  {
    "current_task": "pyramid_reconstruction",
    "locked_structural_parameters": {
      "base_dimension": "5x5",
      "total_layers": 3,
-     "current_layer": 2
+     "current_layer": 3
    },
    "design_aesthetic_constraints": {
      "style": "classical_stone",
      "strictly_forbidden_concepts": ["space_opera", "star_wars", "sci_fi"]
    },
-   "pending_alignment_questions": ["stone_texture_type"]
+   "pending_alignment_questions": []
  }
```
