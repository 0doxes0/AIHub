window.Utils = window.Utils || {};

function debounce(func, delay) {
    let timeout;
    return function (...args) {
        const context = this;
        clearTimeout(timeout);
        timeout = setTimeout(() => func.apply(context, args), delay);
    };
}
window.Utils.debounce = debounce;

const normalizePath = (p) => p ? p.replace(/\\/g, '/').toLowerCase() : null;
window.Utils.normalizePath = normalizePath;

/**
 * 解析消息中的:::DIFF块，支持嵌套容错。
 * 返回 { blocks, warnings }
 * blocks: [{ blockIndex, title, file, old_code, new_code, result, resultDetail, discarded }]
 * warnings: [{ type, message, blockIndex }]
 */
function parseDiffBlocks(rawContent) {
    const blocks = [];
    const warnings = [];

    // === 阶段1：找所有:::位置，判断开始/结束 ===
    const markers = [];
    const colonRe = /:::/g;
    let m;
    while ((m = colonRe.exec(rawContent)) !== null) {
        const pos = m.index;
        const after = rawContent.substring(pos + 3);
        const typeMatch = after.match(/^\s*(DIFF|FILE)\b/);
        const isStart = !!typeMatch;
        const blockType = typeMatch ? typeMatch[1].toLowerCase() : null;
        const hasNewlineBefore = pos === 0 || rawContent[pos - 1] === '\n';
        markers.push({ pos, isStart, blockType, hasNewlineBefore });
    }

    // === 阶段2：用状态机切分块 ===
    let blockStart = null;
    let blockStartType = 'diff';
    let blockMarkerPos = 0;   // 当前块开始标记（:::DIFF / :::FILE）在原文中的位置
    let blockIndex = 0;

    // 行尾：指向该行 '\n' 的下一字符（无换行则为文本末尾）
    function lineEnd(pos) {
        const nl = rawContent.indexOf('\n', pos);
        return nl === -1 ? rawContent.length : nl + 1;
    }

    // 由 findBlockEnd 返回的 bodyEnd 推断 span 终点：
    // bodyEnd 指向结束 ::: 时把该标记所在行包含进来；
    // 指向下一个块的开始标记（:::DIFF / :::FILE）或文本末尾时原样使用，
    // 避免吞掉下一个块的开始行导致 span 重叠。
    // 不变量：各块 span 有序、互不重叠，span 与间隙文本拼接后逐字符等于原文。
    function spanEndFrom(bodyEnd) {
        if (rawContent.substring(bodyEnd, bodyEnd + 3) !== ':::') return bodyEnd;
        if (/^\s*(DIFF|FILE)\b/.test(rawContent.substring(bodyEnd + 3))) return bodyEnd;
        return lineEnd(bodyEnd);
    }

    for (let i = 0; i < markers.length; i++) {
        const marker = markers[i];

        if (marker.isStart && marker.hasNewlineBefore) {
            if (blockStart !== null) {
                // 嵌套：当前块未闭合就遇到新开始标记
                // 用三层fallback找结束位置
                const bodyEnd = findBlockEnd(blockStart, i, markers, rawContent);
                const body = rawContent.substring(blockStart, bodyEnd);
                const nestedType = /^\s*(DIFF|FILE)\b/.exec(rawContent.substring(marker.pos + 3))[1];
                warnings.push({
                    type: 'nested_start',
                    message: `Block ${blockIndex} 未正常结束，遇到嵌套:::${nestedType}开始标记`,
                    blockIndex
                });
                parseBlockBody(body, blockIndex, blocks, warnings, blockStartType,
                    { start: blockMarkerPos, end: spanEndFrom(bodyEnd) });
                blockIndex++;
            }
            const newlineAfter = rawContent.indexOf('\n', marker.pos);
            blockStart = newlineAfter !== -1 ? newlineAfter + 1 : marker.pos + 3;
            blockMarkerPos = marker.pos;
            blockStartType = marker.blockType;
        } else if (!marker.isStart) {
            // 只有独立成行的:::才作为结束标记
            // fullLine 必须取到行尾——否则 :::METADATA 等行会被截断为 ":::" 误判为 standalone
            const lineStart = rawContent.lastIndexOf('\n', marker.pos - 1);
            const lineEndPos = rawContent.indexOf('\n', marker.pos);
            const fullLine = rawContent.substring(lineStart + 1, lineEndPos === -1 ? rawContent.length : lineEndPos);
            const isStandalone = /^\s*:::\s*$/.test(fullLine);
            if (isStandalone && blockStart !== null) {
                const bodyEnd = marker.pos;
                const body = rawContent.substring(blockStart, bodyEnd);
                parseBlockBody(body, blockIndex, blocks, warnings, blockStartType,
                    { start: blockMarkerPos, end: lineEnd(marker.pos) });
                blockIndex++;
                blockStart = null;
            }
        }
    }

    // 末尾未闭合的块
    if (blockStart !== null) {
        const bodyEnd = findBlockEnd(blockStart, markers.length, markers, rawContent);
        const body = rawContent.substring(blockStart, bodyEnd);
        if (bodyEnd === rawContent.length) {
            warnings.push({
                type: 'unclosed',
                message: `Block ${blockIndex} 未找到结束标记:::，已取到文本末尾`,
                blockIndex
            });
        }
        parseBlockBody(body, blockIndex, blocks, warnings, blockStartType,
            { start: blockMarkerPos, end: spanEndFrom(bodyEnd) });
    }

    return { blocks, warnings };

    /**
     * 三层fallback找块的结束位置
     * 第1层：优先找独立成行的:::
     * 第2层：找不到则找当前块范围内最后一个行内:::
     * 第3层：再找不到则用下一个开始标记或文本末尾
     */
    function findBlockEnd(blockStart, currentMarkerIdx, markers, text) {
        // 确定范围终点：下一个开始标记或文本末尾
        let rangeEnd = text.length;
        for (let j = currentMarkerIdx; j < markers.length; j++) {
            if (markers[j].isStart && markers[j].hasNewlineBefore && markers[j].pos > blockStart) {
                rangeEnd = markers[j].pos;
                break;
            }
        }

        // 第1层：找范围内第一个独立成行的:::
        for (const m of markers) {
            if (m.isStart) continue;
            if (m.pos < blockStart || m.pos >= rangeEnd) continue;
            const lineStart = text.lastIndexOf('\n', m.pos - 1);
            const lineEndPos = text.indexOf('\n', m.pos);
            const fullLine = text.substring(lineStart + 1, lineEndPos === -1 ? text.length : lineEndPos);
            if (/^\s*:::\s*$/.test(fullLine)) {
                return m.pos;
            }
        }

        // 第2层：找范围内最后一个行内:::
        let lastInline = null;
        for (const m of markers) {
            if (m.isStart) continue;
            if (m.pos < blockStart || m.pos >= rangeEnd) continue;
            lastInline = m;
        }
        if (lastInline) {
            return lastInline.pos;
        }

        // 第3层：用范围终点
        return rangeEnd;
    }

    function parseBlockBody(body, blockIndex, blocks, warnings, blockType, span) {
        // span 夹取到原文有效范围，end 不小于 start（畸形文本的防御性处理）
        const spanStart = Math.max(0, Math.min(span.start, rawContent.length));
        const spanEnd = Math.max(spanStart, Math.min(span.end, rawContent.length));

        const titleMatch = body.match(/\*\*(.+?)\*\*/);
        const title = titleMatch ? titleMatch[1].trim() : `Block ${blockIndex + 1}`;

        // DIFF 块用 # file, FILE 块用 # path
        const fileMatch = body.match(/#\s*file\s*\n\s*"([^"]+)"/);
        const pathMatch = body.match(/#\s*path\s*\n\s*"([^"]+)"/);
        const file = fileMatch ? fileMatch[1] : (pathMatch ? pathMatch[1] : null);

        const old_code = extractCodeBlock(body, '# old_code');
        const new_code = extractCodeBlock(body, '# new_code');
        const code = blockType === 'file' ? extractCodeBlock(body, '# code') : null;

        function extractCodeBlock(text, marker) {
            const markerIdx = text.indexOf(marker);
            if (markerIdx === -1) return null;
            const afterMarker = text.substring(markerIdx + marker.length);
            const startMatch = afterMarker.match(/\n```[^\n]*\n/);
            if (!startMatch) return null;
            const codeStart = markerIdx + marker.length + startMatch.index + startMatch[0].length;
            const lines = text.substring(codeStart).split('\n');
            // 嵌套围栏深度追踪（与后端 _extract_fenced_content 同逻辑）：
            // ```lang → 开启嵌套 (depth++)，独立 ``` → 关闭 (depth--)，depth 归零时为外层关闭
            let depth = 1;
            let endIdx = -1;
            for (let i = 0; i < lines.length; i++) {
                const trimmed = lines[i].trim();
                if (trimmed.startsWith('```')) {
                    const after = trimmed.substring(3).trim();
                    if (after && /^[a-zA-Z0-9]/.test(after)) {
                        depth++;
                    } else {
                        depth--;
                        if (depth === 0) {
                            endIdx = i;
                            break;
                        }
                    }
                }
            }
            if (endIdx === -1) return null;
            return lines.slice(0, endIdx).join('\n');
        }

        let result = 'unknown';
        let resultDetail = '';

        const allCodeBlockEnds = [];
        const codeBlockRe = /```/g;
        let cm;
        while ((cm = codeBlockRe.exec(body)) !== null) {
            allCodeBlockEnds.push(cm.index);
        }
        let lastCodeBlockEnd = -1;
        if (allCodeBlockEnds.length >= 2) {
            lastCodeBlockEnd = allCodeBlockEnds[allCodeBlockEnds.length - 1];
        }

        if (lastCodeBlockEnd !== -1) {
            const afterLastCode = body.substring(lastCodeBlockEnd + 3);
            const trimmed = afterLastCode.trim();

            if (!trimmed || trimmed === '') {
                result = 'keep';
                resultDetail = '代码块后无内容，视为保留';
            } else {
                if (/保留/.test(trimmed)) {
                    result = 'keep';
                    resultDetail = '找到"保留"';
                } else if (/丢弃/.test(trimmed)) {
                    result = 'discard';
                    resultDetail = '找到"丢弃"';
                } else if (/等等|不对/.test(trimmed)) {
                    result = 'abandon';
                    resultDetail = '找到"' + (/等等/.test(trimmed) ? '等等' : '不对') + '"，视为放弃';
                    warnings.push({
                        type: 'abandon',
                        message: `Block ${blockIndex} 结果区域包含"${/等等/.test(trimmed) ? '等等' : '不对'}"，自动视为放弃`,
                        blockIndex
                    });
                } else {
                    result = 'unknown';
                    resultDetail = '无法判断结果，请用户确认';
                }
            }
        } else {
            if (/保留/.test(body)) {
                result = 'keep';
                resultDetail = '找到"保留"';
            } else if (/丢弃/.test(body)) {
                result = 'discard';
                resultDetail = '找到"丢弃"';
            } else if (/等等|不对/.test(body)) {
                result = 'abandon';
                resultDetail = '找到"等等"或"不对"，视为放弃';
                warnings.push({
                    type: 'abandon',
                    message: `Block ${blockIndex} 包含"${/等等/.test(body) ? '等等' : '不对'}"，自动视为放弃`,
                    blockIndex
                });
            } else {
                result = 'unknown';
                resultDetail = '无代码块且无结果标记，请用户确认';
            }
        }

        blocks.push({
            blockIndex,
            title,
            file,
            type: blockType,
            old_code,
            new_code,
            code,
            result,
            resultDetail,
            discarded: result === 'discard' || result === 'abandon',
            // 原始块文本（不含 :::DIFF/:::FILE 头尾标记），与后端 handle_apply_diffs
            // 的 regex group(2) 等价。前端 Apply 时直接发送此字段给后端，
            // 避免 rebuildDiffText 重建导致的解析不一致。
            rawBody: body,
            // 块在消息原文中的字符区间 [start, end)，含开始/结束标记行。
            // 前端按此把消息切分为"普通文本段 / 可折叠块段"分段渲染。
            span: { start: spanStart, end: spanEnd }
        });
    }
}
window.Utils.parseDiffBlocks = parseDiffBlocks;