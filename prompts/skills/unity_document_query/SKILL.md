---
name: Unity Document Query
description: 当需要获取Unity文档而AI又开始猜错文档链接的时候使用
---

## 1. 固定起点

Unity 6.0 的官方手册入口就是：

```text
https://docs.unity3d.com/{版本号}/Documentation/Manual/index.html
```

所有 Unity 文档检索，都从这个 index 开始，不手拼子页面。

找不到想要的? 可以尝试搜索不同版本: 6000.3, 6000.0, so on. 有的文档只存在于某些版本中

如果没有具体的版本:

```text
https://docs.unity3d.com/Manual/index.html
```

这个链接会自动链到最新版

## 2. 先拿链接，再看内容

`webfetch` 会剥掉 HTML 链接，只留正文，所以它不适合“找路”。  
先这样把真实链接提出来：

```bash
curl -sL <页面URL> |
  grep -o 'href="[^"]*"' |
  sed 's/href="//;s/"$//' |
  sort -u
```

再按关键词过滤：

```bash
... | grep -E 'UI|Toolkit|Text|Font|Asset|Setting'
```

这一步刚才已经验证有效：  
从官方 index 提出的是真实的如：

```text
UIElements.html
UIToolkits.html
```

不是猜出来的。

## 3. 沿着层级往下走

```text
Manual/index.html
        ↓
UIElements.html
        ↓
UIE-work-with-text.html
        ↓
UIE-font-asset.html
```

现在这整条路径都已经由真实 href 串起来了。

## 4. 只有落到最终内容页，才用 `webfetch` 读正文

到了 `UIE-font-asset.html` 之后，才适合读内容。  
我们已经从这页拿到明确结论：

- UI Toolkit 字体正路是 Font Asset；
- 对应 USS 属性是 `-unity-font-definition`；
- `-unity-font` 是旧版兼容字段，用 Font Asset 时不生效。

## 5. 可复用规则

遇到 Unity 文档问题，顺序固定为：

1. 打开官方 Manual index；
2. `curl` 拉原始 HTML；
3. 提取 `href`；
4. 按关键词过滤；
5. 一级一级进入真实链接；
6. 到具体内容页后再读正文并引用；
7. 引用的 URL 必须是从上一层 href 提取出来的，不允许脑补。

这样以后的“查文档”就不是在 URL 上打猎，而是顺着官方目录下探。