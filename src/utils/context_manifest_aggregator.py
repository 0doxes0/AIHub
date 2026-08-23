# src/utils/context_aggregator.py
import os
from pathlib import Path

LANG_MAP = {
    # Web & Scripting
    '.py': 'python', '.js': 'javascript', '.ts': 'typescript', '.jsx': 'jsx', '.tsx': 'tsx',
    '.html': 'html', '.css': 'css', '.scss': 'scss', '.less': 'less', '.php': 'php',
    # Systems & Compiled
    '.c': 'c', '.cpp': 'cpp', '.h': 'cpp', '.hpp': 'cpp', '.cs': 'csharp',
    '.java': 'java', '.go': 'go', '.rs': 'rust', '.swift': 'swift', '.kt': 'kotlin',
    '.rb': 'ruby', '.dart': 'dart', '.lua': 'lua', '.sh': 'bash', '.ps1': 'powershell',
    # Data & Config
    '.json': 'json', '.yaml': 'yaml', '.yml': 'yaml', '.xml': 'xml', '.toml': 'toml',
    '.sql': 'sql', '.md': 'markdown', '.txt': 'text', '.ini': 'ini',
    # Shaders & Game Dev
    '.shader': 'hlsl', '.hlsl': 'hlsl', '.glsl': 'glsl', '.cginc': 'hlsl', '.compute': 'hlsl',
}


def get_lang_from_ext(filepath):
    ext = Path(filepath).suffix
    return LANG_MAP.get(ext, 'text')

def aggregate_context_from_manifest(manifest_path):
    """
    聚合内容，并返回 (聚合文本, 成功列表, 失败列表)
    """
    manifest_path = Path(manifest_path).resolve()
    base_dir = None
    for parent in [manifest_path.parent] + list(manifest_path.parents):
        if parent.name == '.ai_hub':
            base_dir = parent.parent
            break
    if base_dir is None: base_dir = manifest_path.parent

    full_context = []
    success_files = []
    failed_files = []

    try:
        with open(manifest_path, 'r', encoding='utf-8') as f:
            lines = f.readlines()
        
        for line in lines:
            raw_line = line.strip().strip('"').strip("'")
            if not raw_line or raw_line.startswith('#'): continue
            
            normalized_line = raw_line.replace('\\', '/').lstrip('/')
            target_file = (base_dir / normalized_line).resolve()
            
            if not target_file.exists():
                target_file = Path(raw_line).resolve()

            if not target_file.exists():
                failed_files.append(raw_line)
                continue
            
            try:
                content = target_file.read_text(encoding='utf-8', errors='replace')
                lang = get_lang_from_ext(raw_line)
                full_context.append(f"### FILE: {raw_line}\n\n```{lang}\n{content}\n```\n\n---\n")
                success_files.append(raw_line)
            except Exception as e:
                failed_files.append(f"{raw_line} (Error: {e})")
                
    except Exception as e:
        print(f"[ContextAggregator] Critical Error: {e}")
        return "", [], [f"SYSTEM_ERROR: {str(e)}"]

    return "\n".join(full_context), success_files, failed_files



def find_manifest_upwards(start_path, stop_at_path):
    """
    从 start_path 开始向上寻找 context.manifest，直到 stop_at_path。
    """
    curr = Path(start_path).resolve()
    stop = Path(stop_at_path).resolve()
    
    while True:
        # 检查当前目录
        manifest = curr / "context.manifest"
        if manifest.exists():
            return manifest
        
        # 检查当前目录下的 .ai_hub (如果存在)
        ai_hub_manifest = curr / ".ai_hub" / "context.manifest"
        if ai_hub_manifest.exists():
            return ai_hub_manifest
            
        if curr == stop or not curr.is_relative_to(stop):
            break
        curr = curr.parent
    return None
