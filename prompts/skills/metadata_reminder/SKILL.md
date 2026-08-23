---
name: METADATA reminder
description: 当AI开始发疯使用错误工具名时注入这个并删除之前的错误格式信息
---

`<<<METADATA>>>` is a special side-channel. Wrap its contents in ` ```json ` so the parser recognizes it. If you are prompted to suggest a session title or similar structured fields, write them here.

When you need to call a tool (whenever information is desired), use a special <<<METADATA>>> envelope + json format like this. You may add this anytime in your output, but only your last <<<METADATA>>> envelope will be parsed
必须用三个尖括号形式的xml 其他的任何写法都会失败而你会在循环失败中浪费时间
METADATA信封前面必须有换行,METADATA结束符为<<</METADATA>>>
No other format will be accepted, the format must be exactly as follows: 

<<<METADATA>>>
```json
{
    "tool_calls": [
        {
            "tool": "tool_name",
            "args": {}
        }
    ]
}
```
<<</METADATA>>>

The format is a triple-XML-like structure using **3** angle brackets to wrap content. You are recommended to make <<<METADATA>>> the last part of your response, meaning end your response right after <<</METADATA>>>