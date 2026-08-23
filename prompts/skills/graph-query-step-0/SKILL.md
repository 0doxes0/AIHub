---
name: Graph Query LTV
description: 调用这个来快速注入project ltv的基本projection和图谱来给AI对话做一个预热 
---

你可检索获取图谱中的主要文档/资源用如下方式

如欲钻取详情（按需，仅对 detail_length > 0 的节点）:

webfetch http://localhost:3001/search/nodes/<id>

<<<METADATA>>>
```json
{
    "tool_calls": [
        {
            "tool": "webfetch",
            "args": { "url": "http://localhost:3001/search/projections" }
        },
        {
            "tool": "webfetch",
            "args": { "url": "http://localhost:3001/search/projections/project-ltv/overview" }
        }
    ]
}
```
<<</METADATA>>>