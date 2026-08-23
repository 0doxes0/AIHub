const fs = require('fs');
const path = require('path');

const EXTRACTIONS = [
  // server.js — 需要完整文件，因为要新增 CRUD 端点
  {
    file: './server.js',
    sections: [
      {
        name: 'server.js 完整文件',
        start: 'const express = require',
        end: 'console.log(`Server running on http://localhost:${PORT}`);',
      },
    ],
  },
  // db.js — 只需要连接创建部分，不需要修改
  {
    file: './db.js',
    sections: [
      {
        name: 'db.js 完整文件（仅用于了解接口）',
        start: 'const neo4j = require',
        end: 'module.exports = { driver, verifyConnection };',
      },
    ],
  },
  // store.js — 需要完整文件，要新增 createNode/deleteNode/updateNode action
  {
    file: './src/store.js',
    sections: [
      {
        name: 'store.js 完整文件',
        start: "import { create } from 'zustand';",
        end: '}));',
      },
    ],
  },
  // Sidebar.jsx — 需要完整文件，要大幅扩展编辑面板
  {
    file: './src/Sidebar.jsx',
    sections: [
      {
        name: 'Sidebar.jsx 完整文件',
        start: '// src/Sidebar.jsx',
        end: '}',
      },
    ],
  },
  // App.jsx — 只需要节点 click 处理和 focus 进入/退出逻辑
  {
    file: './src/App.jsx',
    sections: [
      {
        name: '节点 click handler（进入focus + 选中逻辑）',
        start: ".on('click', (event, d) => {",
        end: 'runFocusForceRef.current?.(d.id, visibleIds, nodes, edges);',
      },
      {
        name: '全局 click handler（退出focus / 清除refEdit）',
        start: "d3.select(svgRef.current).on('click', (event) => {",
        end: '}).on(\'dblclick\', (event) => {',
      },
      {
        name: '键盘事件处理（Escape退出focus, Ctrl+Z/Y undo/redo）',
        start: 'const onKeyDown = (e) => {',
        end: "window.addEventListener('keydown', onKeyDown);",
      },
    ],
  },
  // refEditLayer.js — 只需要了解它如何与 store 交互，不需要修改
  {
    file: './src/refEditLayer.js',
    sections: [
      {
        name: 'refEditLayer 完整文件（仅用于了解接口）',
        start: "import * as d3 from 'd3';",
        end: '}',
      },
    ],
  },
  // force.worker.js — 只需要 message 接口
  {
    file: './src/workers/force.worker.js',
    sections: [
      {
        name: 'Worker message handler（了解接收的消息类型）',
        start: 'self.onmessage = (e) => {',
        end: '};',
      },
    ],
  },
  // useForceWorker.js — 只需要暴露的方法签名
  {
    file: './src/useForceWorker.js',
    sections: [
      {
        name: 'useForceWorker 完整文件（仅用于了解接口）',
        start: '// useForceWorker.js',
        end: '}',
      },
    ],
  },
];


let output = '';
for (const { file, sections } of EXTRACTIONS) {
  const filePath = path.resolve(__dirname, file);
  if (!fs.existsSync(filePath)) {
    console.error(`文件不存在: ${filePath}`);
    continue;
  }
  const content = fs.readFileSync(filePath, 'utf-8');
  output += `\n${'='.repeat(60)}\n`;
  output += `FILE: ${file}\n`;
  output += `${'='.repeat(60)}\n`;
  
  for (const { name, start, end } of sections) {
    const startIdx = content.indexOf(start);
    if (startIdx === -1) {
      console.error(`在 ${file} 中找不到起始标记: ${start}`);
      continue;
    }
    const endIdx = content.indexOf(end, startIdx + start.length);
    if (endIdx === -1) {
      console.error(`在 ${file} 中找不到结束标记: ${end}`);
      continue;
    }
    const extracted = content.slice(startIdx, endIdx + end.length);
    output += `\n--- SECTION: ${name} ---\n`;
    output += extracted;
    output += '\n';
  }
}

const outPath = path.resolve(__dirname, 'worker_extract.txt');
fs.writeFileSync(outPath, output, 'utf-8');
