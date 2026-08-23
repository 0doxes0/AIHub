#!/usr/bin/env node
/**
 * Probe Remover — 清理代码中的调试痕迹
 *
 * 用法:
 *   node scripts/remove-probes.js <path1> [path2 ...] [--dry-run] [--backup-dir <dir>]
 *
 * 选项:
 *   --dry-run       只显示将要移除的行，不实际修改文件
 *   --backup-dir    指定备份目录 (默认: ./backup)
 *
 * 清理规则:
 *   1. console.log / console.warn / console.group 等（保留 console.error）
 *   2. // DEBUG: / // PROBE: 注释及其关联的调试代码块（直到空行）
 *   3. window.__fixedProbe 相关代码块（大括号匹配）
 *   4. fpsRef.current._alphaText 行内引用
 *
 * 白名单（优先级最高，绝不删除）:
 *   - 行内含 @probe-keep 标记 → 无条件保留（保护承重但貌似 probe 的代码）
 *
 * 默认自动忽略:
 *   - *.min.{js,jsx,ts,tsx}
 *   - node_modules/, lib/, vendor/, backup/, backups/
 */

const fs = require('fs');
const path = require('path');

// ─── 默认忽略的文件/目录模式 ─────────────────────────────────────────────────
const DEFAULT_IGNORE = {
  // 文件名 glob 模式（匹配 basename）
  filePatterns: [
    /\.min\.(js|jsx|ts|tsx)$/i,
    /\.bundle\./i,
    /vendor-/i,
  ],
  // 目录名（路径中包含即跳过）
  dirPatterns: [
    /(^|\/)node_modules(\/|$)/,
    /(^|\/)lib(\/|$)/,
    /(^|\/)vendor(\/|$)/,
    /(^|\/)backups?(\/|$)/,
    /(^|\/)dist(\/|$)/,
  ],
};

function shouldIgnore(filePath) {
  // 跳过自身
  if (path.resolve(filePath) === __filename) return true;
  const basename = path.basename(filePath);
  for (const p of DEFAULT_IGNORE.filePatterns) {
    if (p.test(basename)) return true;
  }
  for (const p of DEFAULT_IGNORE.dirPatterns) {
    if (p.test(filePath.replace(/\\/g, '/'))) return true;
  }
  return false;
}

// ─── 命令行参数解析 ──────────────────────────────────────────────────────────
const args = process.argv.slice(2);

let filePaths = [];
let dryRun = false;
let backupDir = './backup';

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--dry-run') {
    dryRun = true;
  } else if (args[i] === '--backup-dir' && i + 1 < args.length) {
    backupDir = args[++i];
  } else if (!args[i].startsWith('--')) {
    filePaths.push(args[i]);
  }
}

if (filePaths.length === 0) {
  console.error('用法: node remove-probes.js <path1> [path2 ...] [--dry-run] [--backup-dir <dir>]');
  process.exit(1);
}

for (const fp of filePaths) {
  const resolved = path.resolve(fp);
  if (!fs.existsSync(resolved)) {
    console.error(`路径不存在: ${resolved}`);
    process.exit(1);
  }
}

// ─── 收集待处理文件列表 ──────────────────────────────────────────────────────
const SOURCE_EXTENSIONS = ['.js', '.jsx', '.ts', '.tsx'];

function collectFiles(dirPath) {
  const results = [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (!shouldIgnore(fullPath)) {
        results.push(...collectFiles(fullPath));
      }
    } else if (entry.isFile() && SOURCE_EXTENSIONS.includes(path.extname(entry.name))) {
      if (!shouldIgnore(fullPath)) {
        results.push(fullPath);
      }
    }
  }
  return results;
}

const targetFiles = filePaths.flatMap(fp => {
  const rp = path.resolve(fp);
  return fs.statSync(rp).isDirectory() ? collectFiles(rp) : [rp].filter(f => !shouldIgnore(f));
});

if (targetFiles.length === 0) {
  console.log('未找到可处理的源文件 (.js/.jsx/.ts/.tsx)。');
  process.exit(0);
}

// ─── 白名单：@probe-keep 标记的行绝不删除（优先级高于所有黑名单规则）──────────
// 保护"看起来像 probe 但实为承重代码"的行：仍在使用的 active debug、worker-bridge 全局等。
const PROBE_KEEP_RE = /@probe-keep/;

// ─── 所有 console 输出（除 console.error 外全删）────────────────────────────
// 匹配任意位置的 console.log，但排除赋值和方法调用
const CONSOLE_DEBUG_RE = /(?<!["'`.\w])console\.(log|warn|info|group|groupCollapsed|groupEnd)\s*\(/;
const CONSOLE_ASSIGN_RE = /=\s*console\.|console\.\w+\s*=/; // 赋值模式

// ─── 行内替换规则 ────────────────────────────────────────────────────────────
const INLINE_REPLACEMENTS = [
  [/\s*\|\s*\$\{fpsRef\.current\._alphaText\s*\?\?\s*''\}/g, ''],
  [/^(\s*)fpsRef\.current\._alphaText\s*=.+?\n?$/gm, ''],
];

// ─── 多行块起始标记 ──────────────────────────────────────────────────────────
const FIXED_PROBE_START_RE = /^\s*\/\/\s*PROBE:\s*fixed/i;
const FIXED_PROBE_WINDOW_RE = /window\.__fixedProbe/;

// 独立的 DEBUG/PROBE 注释行（整行只有注释，移除它）
const DEBUG_COMMENT_LINE_RE = /^\s*\/\/\s*(DEBUG|PROBE)\s*:/i;

// PROBE 横幅块：// ===...PROBE...===
const PROBE_BANNER_START_RE = /^\s*\/\/\s*={3,}.*\bPROBE\b/i;
const BANNER_END_RE = /^\s*\/\/\s*={3,}/;

// ─── 核心处理逻辑 ────────────────────────────────────────────────────────────
function processFile(content) {
  const lines = content.split(/\r?\n/);
  const eol = content.includes('\r\n') ? '\r\n' : '\n';

  const keptLines = [];
  const removedLines = [];
  const keptByProbeKeep = []; // 因 @probe-keep 白名单保留的行（dry-run 报告用）
  let i = 0;

  let inFixedProbeBlock = false;
  let braceDepth = 0;
  let inMultiLineConsole = false; // 多行 console.log/warn 块
  let inProbeBannerBlock = false; // PROBE 横幅块

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // ── 白名单优先：含 @probe-keep 的行无条件保留，跳过所有黑名单规则 ──
    if (PROBE_KEEP_RE.test(line)) {
      keptByProbeKeep.push({ line: i + 1, content: line });
      keptLines.push(line);
      i++;
      continue;
    }

    // ── 状态：在多行 console.log/warn 块中 ──
    if (inMultiLineConsole) {
      removedLines.push({ line: i + 1, content: line, reason: 'debug console (multi-line)' });
      if (trimmed.endsWith(');') || trimmed.endsWith(');')) {
        inMultiLineConsole = false;
      }
      i++;
      continue;
    }

    // ── 状态：在 PROBE 横幅块中（只删注释，跳过真实代码） ──
    if (inProbeBannerBlock) {
      const isComment = /^\s*\/\//.test(line);
      if (isComment) {
        removedLines.push({ line: i + 1, content: line, reason: 'PROBE banner block' });
      } else {
        keptLines.push(line);
      }
      if (BANNER_END_RE.test(line) && !PROBE_BANNER_START_RE.test(line)) {
        inProbeBannerBlock = false;
      }
      i++;
      continue;
    }

    // ── 状态：在 __fixedProbe 块中 ──
    if (inFixedProbeBlock) {
      removedLines.push({ line: i + 1, content: line, reason: '__fixedProbe block' });

      let inString = false;
      let stringChar = '';
      for (const ch of line) {
        if (inString) {
          if (ch === '\\') { /* skip next char handled by loop */ }
          else if (ch === stringChar) inString = false;
        } else {
          if (ch === '"' || ch === "'" || ch === '`') { inString = true; stringChar = ch; }
          else if (ch === '{') braceDepth++;
          else if (ch === '}') braceDepth--;
        }
      }

      if (braceDepth <= 0) {
        inFixedProbeBlock = false;
        braceDepth = 0;
      }
      i++;
      continue;
    }

    // ── 检测：__fixedProbe 块开始 ──
    if (FIXED_PROBE_START_RE.test(line) || FIXED_PROBE_WINDOW_RE.test(line)) {
      inFixedProbeBlock = true;
      braceDepth = 0;
      let inString = false;
      let stringChar = '';
      for (const ch of line) {
        if (inString) {
          if (ch === '\\') { /* skip */ }
          else if (ch === stringChar) inString = false;
        } else {
          if (ch === '"' || ch === "'" || ch === '`') { inString = true; stringChar = ch; }
          else if (ch === '{') braceDepth++;
          else if (ch === '}') braceDepth--;
        }
      }
      removedLines.push({ line: i + 1, content: line, reason: '__fixedProbe block' });
      i++;
      continue;
    }

    // ── 检测：独立的 DEBUG/PROBE 注释行 ──
    if (DEBUG_COMMENT_LINE_RE.test(line)) {
      removedLines.push({ line: i + 1, content: line, reason: 'DEBUG comment' });
      i++;
      continue;
    }

    // ── 检测：PROBE 横幅块开始 ──
    if (PROBE_BANNER_START_RE.test(line)) {
      inProbeBannerBlock = true;
      removedLines.push({ line: i + 1, content: line, reason: 'PROBE banner block' });
      i++;
      continue;
    }

    // ── 检测：console.log/warn 调试行（单行或多行起始） ──
    if (CONSOLE_DEBUG_RE.test(line) && !CONSOLE_ASSIGN_RE.test(line)) {
      // 判断是否为多行：行末没有 ); 且包含 { 或模板字符串开头
      const isMultiLine = !trimmed.endsWith(');') && /[{`]\s*$/.test(trimmed);
      if (isMultiLine) {
        inMultiLineConsole = true;
      }
      removedLines.push({ line: i + 1, content: line, reason: 'debug console' });
      i++;
      continue;
    }



    // ── 保留行：执行行内替换 ──
    let processedLine = line;
    for (const [pattern, replacement] of INLINE_REPLACEMENTS) {
      processedLine = processedLine.replace(pattern, replacement);
    }
    keptLines.push(processedLine);
    i++;
  }

  return { keptLines, removedLines, keptByProbeKeep, eol };
}

// ─── 主流程 ──────────────────────────────────────────────────────────────────
let totalRemoved = 0;

for (const filePath of targetFiles) {
  const relPath = path.relative(process.cwd(), filePath);
  const originalContent = fs.readFileSync(filePath, 'utf-8');
  const { keptLines, removedLines, keptByProbeKeep, eol } = processFile(originalContent);
  const cleanedContent = keptLines.join(eol);

  if (dryRun) {
    console.log(`\n📋 ${relPath}`);
    if (keptByProbeKeep.length > 0) {
      console.log(`  🛡️ 因 @probe-keep 保留 ${keptByProbeKeep.length} 行:`);
      for (const k of keptByProbeKeep) {
        console.log(`    L${String(k.line).padStart(4)} ${k.content.trim().slice(0, 100)}`);
      }
    }
    if (removedLines.length === 0) {
      console.log('  ✅ 没有发现需要移除的调试痕迹。');
    } else {
      console.log(`  🧹 将移除 ${removedLines.length} 行:\n`);
      for (const r of removedLines) {
        console.log(`  L${String(r.line).padStart(4)} [${r.reason}] ${r.content.trim().slice(0, 100)}`);
      }
      totalRemoved += removedLines.length;
    }
    continue;
  }

  if (removedLines.length === 0) continue;

  // ── 备份 ──
  const backupPath = path.join(backupDir, relPath);
  const backupDirFull = path.dirname(backupPath);
  fs.mkdirSync(backupDirFull, { recursive: true });
  fs.copyFileSync(filePath, backupPath);
  console.log(`📦 备份已保存: ${backupPath}`);

  // ── 写入清理后的内容 ──
  fs.writeFileSync(filePath, cleanedContent, 'utf-8');
  console.log(`🧹 已清理: ${relPath}  (移除 ${removedLines.length} 行)`);
  totalRemoved += removedLines.length;
}

if (dryRun) {
  console.log(`\n📊 总计: ${targetFiles.length} 个文件, 将移除 ${totalRemoved} 行\n`);
} else {
  console.log(`\n📊 总计: 清理了 ${totalRemoved} 行调试痕迹。`);
}
