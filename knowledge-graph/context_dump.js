const fs = require('fs');
const files = [
  'server.js',
  'db.js',
  '.env',
  'vite.config.js',
  'src/store.js',
  'src/App.jsx',
  'src/main.jsx',
  'index.html',
  'src/index.css',
  'src/config.js',
  'src/Sidebar.jsx',
  'src/refEditOverlay.js'
];
let out = '';
for (const f of files) {
  try {
    out += '=== ' + f + ' ===\n' + fs.readFileSync(f, 'utf8') + '\n\n';
  } catch(e) {
    out += '=== ' + f + ' === [NOT FOUND]\n\n';
  }
}
fs.writeFileSync('context_dump.txt', out);