# src/tool_executor.py
# 工具执行模块。纯函数，不依赖 Conductor。
# 由 Conductor._execute_tools_and_continue 调用。
#
# ── TODO (实验后) ──────────────────────────────────
# 1. 流式输出：bash 等长时工具应逐行 emit 到前端（tool_call_output_chunk 事件），
#    而非执行完才返回。需要改为 Popen + 逐行读取 + socketio emit。
# 2. 用户取消：Conductor 持有 cancel Event，每个工具执行前检查；
#    bash 持有 Popen 引用，取消时 proc.kill()。
#    前端工具卡片上需要独立的 Cancel 按钮（与停回复的 kill 按钮分开）。
# 3. bash 用户确认：执行前 emit 命令到前端，等用户 approve/reject。
#    静态识别恶意命令不可靠，用户确认是唯一实际可行的方案。
# ─────────────────────────────────────────────────

import os
import re
import glob as glob_module
import shutil
import subprocess
import fnmatch
import tempfile

# 各工具的默认输出截断值（字符），LLM不传 max_output_chars 时使用
_TOOL_DEFAULT_LIMITS = {
    'grep': 2000,
    'bash': 60000,
    'read_file': 60000,
    'webfetch': 60000,
    'glob': 4000,
}
# 各工具的硬上限（字符），LLM传的 max_output_chars 会被 clamp 到此值
# bash / read_file / webfetch 无硬上限——超限时由用户手动确认
_TOOL_MAX_LIMITS = {
    'grep': 8000,
    'glob': 8000,
}
# 所有工具未匹配时的 fallback 上限
_MAX_OUTPUT_LIMIT = 32000
# 所有工具结果总上限（字符）
_TOTAL_OUTPUT_LIMIT = 160000


def execute_tool_calls(tool_calls: list, working_dir: str) -> str:
    """顺序执行工具列表，返回格式化的结果文本。
    每个工具独立 try/except，一个失败不影响其余。
    """
    sections = []
    total_len = 0

    for call in tool_calls:
        tool_name = call.get('tool', 'unknown')
        args = call.get('args', {})

        # 检查多余参数
        _KNOWN_ARGS = {
            'bash': {'command', 'timeout', 'max_output_chars'},
            'read_file': {'path', 'start_line', 'end_line', 'max_output_chars'},
            'grep': {'pattern', 'path', 'include', 'context_lines', 'max_output_chars'},
            'glob': {'pattern', 'max_results', 'max_output_chars'},
            'webfetch': {'url', 'max_output_chars'},
        }
        known = _KNOWN_ARGS.get(tool_name)
        if known is not None:
            extra = set(args.keys()) - known
            if extra:
                print(f"[ToolExec] WARNING: Unknown args for '{tool_name}': {extra}")

        try:
            output = _DISPATCH.get(tool_name, _tool_unknown)(args, working_dir)
        except Exception as e:
            output = f"[ERROR] {type(e).__name__}: {e}"

        # grep/glob 有输出长度上限（小工具，截断是正常行为）
        # bash/read_file/webfetch 不截断（大工具，完整输出，由 conductor 判断是否超限）
        _SMALL_TOOL_LIMITS = {'grep': 20000, 'glob': 8000}
        _LINE_CHAR_LIMIT = 300  # 每行最多显示字符数，防止长行（minified JS 等）吃掉预算
        small_limit = _SMALL_TOOL_LIMITS.get(tool_name)
        if small_limit is not None:
            # per-line 截断
            lines = output.split('\n')
            truncated_lines = []
            for line in lines:
                if len(line) > _LINE_CHAR_LIMIT:
                    truncated_lines.append(line[:_LINE_CHAR_LIMIT] + f'...[+{len(line) - _LINE_CHAR_LIMIT} chars]')
                else:
                    truncated_lines.append(line)
            output = '\n'.join(truncated_lines)
            # 总输出截断
            total_chars = len(output)
            if total_chars > small_limit:
                output = output[:small_limit] + f"\n[Output truncated: {small_limit:,} of {total_chars:,} chars shown. {total_chars - small_limit:,} chars not displayed. Refine your pattern or narrow the search path to get more targeted results.]"

        # 统一硬上限 120K：所有工具输出不可超过此值。
        # 系统级安全锁，与 conductor 的大工具超限检测独立，确保工具输出永远不会溢出上下文。
        _HARD_OUTPUT_LIMIT = 120000
        out_len = len(output)
        if out_len > _HARD_OUTPUT_LIMIT:
            output = output[:_HARD_OUTPUT_LIMIT] + f"\n[Hard limit: output truncated to {_HARD_OUTPUT_LIMIT:,} of {out_len:,} chars.]"

        section = f"=== {tool_name} ===\n{output}\n=== end ==="
        sections.append(section)

    return "\n\n".join(sections)


# ──────────────────────────────────────────────
# 各工具实现
# ──────────────────────────────────────────────

# ──────────────────────────────────────────────
# Git Bash 定位（Windows 专用）
# ──────────────────────────────────────────────
# Windows 上 PATH 里的裸 'bash' 会被 subprocess 解析到 System32\bash.exe（WSL），
# 而不是 Git Bash。WSL bash 在没有发行版时会报 execvpe(/bin/bash) failed。
# 因此必须显式定位 Git Bash 的可执行文件，不能依赖 PATH 解析。

_BASH_RESOLVED = False
_BASH_PATH = None


def _find_bash():
    """定位 Git Bash 可执行文件。找不到返回 None（调用方 fallback 到 cmd.exe）。"""
    global _BASH_RESOLVED, _BASH_PATH
    if _BASH_RESOLVED:
        return _BASH_PATH
    _BASH_RESOLVED = True

    # 1. 从 git 可执行文件推导 Git 安装根目录（最可靠）
    git_path = shutil.which('git')
    if git_path:
        # git 通常在 ...\Git\cmd\git.exe 或 ...\Git\bin\git.exe
        candidate = os.path.join(os.path.dirname(os.path.dirname(git_path)), 'bin', 'bash.exe')
        if os.path.isfile(candidate):
            _BASH_PATH = candidate
            return _BASH_PATH

    # 2. 常见默认安装路径
    for p in (r'C:\Program Files\Git\bin\bash.exe',
              r'C:\Program Files (x86)\Git\bin\bash.exe'):
        if os.path.isfile(p):
            _BASH_PATH = p
            return _BASH_PATH

    # 3. 遍历 PATH，排除 WSL（System32 / WindowsApps / SysNative 下的 bash.exe 是 WSL）
    for d in os.environ.get('PATH', '').split(os.pathsep):
        candidate = os.path.join(d, 'bash.exe')
        if os.path.isfile(candidate):
            low = candidate.lower()
            if 'system32' in low or 'windowsapps' in low or 'sysnative' in low:
                continue
            _BASH_PATH = candidate
            return _BASH_PATH

    return None


def _kill_process_tree(pid: int):
    """Kill a process and all its descendants.
    Windows: taskkill /T /F walks the tree by parent PID.
    Unix: killpg requires the process to be a session leader (start_new_session=True).
    Best-effort — if the process already exited, silently ignore.
    """
    import sys
    if sys.platform == 'win32':
        try:
            subprocess.run(
                ['taskkill', '/T', '/F', '/PID', str(pid)],
                capture_output=True, timeout=5
            )
        except Exception:
            pass
    else:
        import signal
        try:
            os.killpg(os.getpgid(pid), signal.SIGKILL)
        except (ProcessLookupError, PermissionError, OSError):
            pass


def _tool_bash(args: dict, working_dir: str) -> str:
    command = args.get('command', '')
    if not command:
        return "[ERROR] bash: missing 'command' argument"

    timeout = min(args.get('timeout', 30), 60)  # 上限 60 秒

    bash_exe = _find_bash()
    if bash_exe:
        shell_label = "bash"
    else:
        shell_label = "cmd"

    # 用临时文件收 stdout/stderr，不用 PIPE。
    # PIPE 的致命缺陷：POSIX pipe 的 EOF 要求所有写端关闭。
    # 如果命令中后台进程（& / nohup）继承了 pipe fd，communicate()
    # 永远等不到 EOF —— timeout 触发后的清理路径也不可靠。
    # tempfile 方案彻底绕过：数据写入文件系统，子进程是否存活不影响读取。
    out_f = tempfile.NamedTemporaryFile(delete=False, suffix='.stdout', prefix='bash_')
    err_f = tempfile.NamedTemporaryFile(delete=False, suffix='.stderr', prefix='bash_')
    out_path = out_f.name
    err_path = err_f.name
    out_f.close()
    err_f.close()

    try:
        if bash_exe:
            # Git Bash on Windows：反斜杠会被当成转义符（\T=tab, \A=bell 等），
            # 必须用正斜杠 + 单引号包裹路径。
            out_shell = "'" + out_path.replace('\\', '/') + "'"
            err_shell = "'" + err_path.replace('\\', '/') + "'"
            # { ...; } 组命令：确保重定向覆盖 && / & 链中所有子命令，
            # 而非只绑定到最后一个（bash 的 > 比 && / & 绑得更紧）。
            wrapped = f"{{ {command}; }} > {out_shell} 2> {err_shell}"
            run_args = [bash_exe, "-c", wrapped]
            use_shell = False
        else:
            # cmd.exe fallback：反斜杠是原生分隔符，双引号包裹路径。
            # cmd 没有 {} 组命令语法，但 > 绑定到整行，不需要特殊包裹。
            wrapped = f'{command} > "{out_path}" 2> "{err_path}"'
            run_args = wrapped
            use_shell = True

        proc = subprocess.Popen(
            run_args,
            shell=use_shell,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            cwd=working_dir,
            start_new_session=True,  # Unix: enables killpg; Windows: harmless
        )

        try:
            proc.wait(timeout=timeout)
            exit_code = proc.returncode
            timed_out = False
        except subprocess.TimeoutExpired:
            _kill_process_tree(proc.pid)
            timed_out = True
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass  # shouldn't happen after tree kill; don't block

        # 从临时文件读取结果
        try:
            with open(out_path, 'r', encoding='utf-8', errors='replace') as f:
                stdout = f.read()
        except FileNotFoundError:
            stdout = ""
        try:
            with open(err_path, 'r', encoding='utf-8', errors='replace') as f:
                stderr = f.read()
        except FileNotFoundError:
            stderr = ""

        if timed_out:
            timeout_msg = f"$ {command}\n[ERROR] Timeout after {timeout}s (process tree killed)"
            if stdout or stderr:
                parts = [timeout_msg, "--- partial output before timeout ---"]
                if stdout:
                    parts.append(f"--- stdout ---\n{stdout}")
                if stderr:
                    parts.append(f"--- stderr ---\n{stderr}")
                return "\n".join(parts)
            return timeout_msg

        parts = [f"$ {command}  [{shell_label}]", f"exit: {exit_code}"]
        if stdout:
            parts.append(f"--- stdout ---\n{stdout}")
        if stderr:
            parts.append(f"--- stderr ---\n{stderr}")
        if not stdout and not stderr:
            parts.append("(no output)")
        return "\n".join(parts)

    except Exception as e:
        return f"$ {command}\n[ERROR] {type(e).__name__}: {e}"
    finally:
        for p in (out_path, err_path):
            try:
                os.unlink(p)
            except OSError:
                pass


def _tool_read_file(args: dict, working_dir: str) -> str:
    path = args.get('path', '')
    if not path:
        return "[ERROR] read_file: missing 'path' argument"

    # 相对路径基于 working_dir 解析
    full_path = path if os.path.isabs(path) else os.path.join(working_dir, path)
    full_path = os.path.normpath(full_path)

    if not os.path.isfile(full_path):
        return f"[ERROR] read_file: file not found: {full_path}"

    start_line = max(1, args.get('start_line', 1))
    end_line = args.get('end_line', start_line + 4999)  # 默认 5000 行
    max_lines = 5000

    try:
        with open(full_path, 'r', encoding='utf-8', errors='replace') as f:
            all_lines = f.readlines()
    except Exception as e:
        return f"[ERROR] read_file: {type(e).__name__}: {e}"

    total = len(all_lines)
    # 强制上限
    if end_line - start_line + 1 > max_lines:
        end_line = start_line + max_lines - 1

    selected = all_lines[start_line - 1 : end_line]
    numbered = [f"{start_line + i}: {line.rstrip()}" for i, line in enumerate(selected)]

    header = f"path: {full_path} [lines {start_line}-{min(end_line, total)} of {total}]"
    if end_line < total:
        header += f"\n(showing {len(selected)} of {total} lines)"

    return header + "\n" + "\n".join(numbered)


def _tool_grep(args: dict, working_dir: str) -> str:
    pattern = args.get('pattern', '')
    if not pattern:
        return "[ERROR] grep: missing 'pattern' argument"

    search_path = args.get('path', working_dir)
    if not os.path.isabs(search_path):
        search_path = os.path.join(working_dir, search_path)
    search_path = os.path.normpath(search_path)

    include = args.get('include', '*')
    context_lines = max(0, int(args.get('context_lines', 2)))
    max_files = 500
    max_matches = 50

    try:
        regex = re.compile(pattern, re.IGNORECASE)
    except re.error as e:
        return f"[ERROR] grep: invalid regex: {e}"

    # 优先尝试 ripgrep（快得多）
    rg_result = _try_ripgrep(pattern, search_path, include, max_matches, context_lines)
    if rg_result is not None:
        return rg_result

    # fallback: Python 遍历
    matches = []
    files_scanned = 0

    if os.path.isfile(search_path):
        # 单文件搜索
        matches.extend(_grep_file(search_path, regex, max_matches, context_lines))
        files_scanned = 1
    else:
        for root, dirs, files in os.walk(search_path):
            # 跳过常见无关目录
            dirs[:] = [d for d in dirs if d not in ('.git', 'node_modules', '__pycache__', '.venv', 'venv')]
            for filename in files:
                if not fnmatch.fnmatch(filename, include):
                    continue
                filepath = os.path.join(root, filename)
                files_scanned += 1
                if files_scanned > max_files:
                    matches.append(f"[TRUNCATED: scanned {max_files} files, stopping]")
                    break
                # 跳过二进制文件
                try:
                    with open(filepath, 'rb') as f:
                        chunk = f.read(1024)
                        if b'\x00' in chunk:
                            continue
                except (IOError, OSError):
                    continue
                file_matches = _grep_file(filepath, regex, max_matches - len(matches), context_lines)
                matches.extend(file_matches)
                if len(matches) >= max_matches:
                    matches.append(f"[TRUNCATED: reached {max_matches} match limit]")
                    break
            if len(matches) >= max_matches or files_scanned > max_files:
                break

    if not matches:
        return f"(no matches for '{pattern}' in {search_path})"

    return f"pattern: {pattern}\npath: {search_path}\n\n" + "\n".join(matches)


def _try_ripgrep(pattern: str, search_path: str, include: str, max_matches: int, context_lines: int = 0) -> str | None:
    """尝试用 rg 执行搜索。rg 不存在时返回 None，由调用方 fallback。"""
    cmd = ['rg', '--line-number', '--no-heading', '--color', 'never',
           '-m', str(max_matches), '--glob', include]
    if context_lines > 0:
        cmd.extend(['-C', str(context_lines)])
    cmd.extend(['--', pattern, search_path])
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=15,
                              encoding='utf-8', errors='replace')
        # rg exit code 1 = no matches (不是错误)
        if proc.returncode > 1:
            return None  # rg 自身出错，fallback 到 Python
        output = proc.stdout.strip()
        if not output:
            return f"(no matches for '{pattern}' in {search_path})"
        return f"pattern: {pattern}\npath: {search_path}\n(via ripgrep)\n\n{output}"
    except FileNotFoundError:
        return None  # rg 未安装
    except subprocess.TimeoutExpired:
        return "[ERROR] grep: ripgrep timed out"
    except Exception:
        return None  # 其他错误，fallback


def _grep_file(filepath: str, regex, limit: int, context_lines: int = 0) -> list[str]:
    """在单个文件中搜索，返回 'filepath:lineno: content' 格式的匹配列表。
    当 context_lines > 0 时，每个匹配行前后附加 context_lines 行上下文。
    """
    results = []
    try:
        with open(filepath, 'r', encoding='utf-8', errors='replace') as f:
            lines = f.readlines()
    except (IOError, OSError):
        return results

    total = len(lines)
    for lineno, line in enumerate(lines, 1):
        if regex.search(line):
            if context_lines > 0:
                # 计算上下文范围
                ctx_start = max(0, lineno - 1 - context_lines)
                ctx_end = min(total, lineno - 1 + context_lines + 1)
                # 添加上下文块
                block = []
                for i in range(ctx_start, ctx_end):
                    prefix = ">" if i == lineno - 1 else " "
                    block.append(f"{filepath}:{i + 1}:{prefix} {lines[i].rstrip()}")
                results.append("\n".join(block))
            else:
                results.append(f"{filepath}:{lineno}: {line.rstrip()}")
            if len(results) >= limit:
                break
    return results


def _tool_webfetch(args: dict, working_dir: str) -> str:
    url = args.get('url', '')
    if not url:
        return "[ERROR] webfetch: missing 'url' argument"

    try:
        import requests
        resp = requests.get(url, timeout=15, headers={
            'User-Agent': 'Mozilla/5.0 (AI Hub Tool Executor)'
        })
        content_type = resp.headers.get('Content-Type', '')

        if 'html' in content_type:
            text = _strip_html(resp.text)
        else:
            text = resp.text

        return f"url: {url}\nstatus: {resp.status_code}\ncontent-type: {content_type}\n\n{text}"
    except ImportError:
        return "[ERROR] webfetch: 'requests' library not installed"
    except Exception as e:
        return f"[ERROR] webfetch: {type(e).__name__}: {e}"


def _strip_html(html: str) -> str:
    """粗糙的 HTML → 纯文本。不引入新依赖，实验够用。"""
    # 去掉 script 和 style 块
    text = re.sub(r'<script[\s\S]*?</script>', '', html, flags=re.IGNORECASE)
    text = re.sub(r'<style[\s\S]*?</style>', '', text, flags=re.IGNORECASE)
    # 去掉所有标签
    text = re.sub(r'<[^>]+>', ' ', text)
    # 合并空白
    text = re.sub(r'\s+', ' ', text).strip()
    # 还原常见实体
    text = text.replace('&amp;', '&').replace('&lt;', '<').replace('&gt;', '>')
    text = text.replace('&quot;', '"').replace('&#39;', "'").replace('&nbsp;', ' ')
    return text


def _tool_glob(args: dict, working_dir: str) -> str:
    """按 glob 模式发现文件路径，不读内容。支持 ** 递归通配。"""
    pattern = args.get('pattern', '')
    if not pattern:
        return "[ERROR] glob: missing 'pattern' argument"

    # 相对模式基于 working_dir 解析
    if not os.path.isabs(pattern):
        full_pattern = os.path.join(working_dir, pattern)
    else:
        full_pattern = pattern
    full_pattern = os.path.normpath(full_pattern)

    try:
        max_results = min(int(args.get('max_results', 200)), 500)
    except (ValueError, TypeError):
        max_results = 200

    try:
        matches = sorted(glob_module.glob(full_pattern, recursive=True))
    except Exception as e:
        return f"[ERROR] glob: {type(e).__name__}: {e}"

    if not matches:
        return f"(no matches for '{pattern}')"

    # 输出相对路径，更易读
    rel = []
    for m in matches:
        try:
            rel.append(os.path.relpath(m, working_dir))
        except ValueError:
            rel.append(m)

    total = len(rel)
    truncated = total > max_results
    rel = rel[:max_results]

    header = f"pattern: {pattern}\n({total} matches"
    if truncated:
        header += f", showing first {max_results}"
    header += ")\n\n"

    return header + "\n".join(rel)


def _tool_unknown(args: dict, working_dir: str) -> str:
    # 工具名已显示在 === 标题里，这里只列出可用工具
    available = ', '.join(sorted(_DISPATCH.keys()))
    return f"[ERROR] Unknown tool. Available tools: {available}"


# 工具注册表
_DISPATCH = {
    'bash': _tool_bash,
    'read_file': _tool_read_file,
    'grep': _tool_grep,
    'glob': _tool_glob,
    'webfetch': _tool_webfetch,
}
