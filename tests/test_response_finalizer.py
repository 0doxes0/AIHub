"""
测试集：响应解析 (parse) + 存储决策 (finalize) 的统一行为定义。

重构目标：
- Parser 纯提取，不销毁原始文本。新增 raw_minus_cognition 字段。
- Finalizer 拥有所有存储/分发策略，一次性决定 llm_context / chat_history / tool_calls。
- llm_context 存 raw_minus_cognition（含 METADATA 原文），chat_history 存 speech。

这些测试在实现之前编写，定义目标接口。实现后应全部通过。
"""
import pytest
import sys
import os

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from src.response_processor import parse_envelope_response, finalize_response

FIXTURES_DIR = os.path.join(os.path.dirname(__file__), "fixtures")


def load_fixture(name: str) -> str:
    """从 tests/fixtures/ 读取 raw response 文件（直接粘贴，零转义）。"""
    path = os.path.join(FIXTURES_DIR, name)
    with open(path, encoding="utf-8") as f:
        return f.read()


# ═══════════════════════════════════════════════════════════
# All tests in this file are AI-generated and may not represent the desired behavior.
# Part 1: Parser — raw_minus_cognition 字段
# ═══════════════════════════════════════════════════════════


class TestParserRawMinusCognition:
    """raw_minus_cognition = 原始响应减去 COGNITION 块，METADATA 和 SPEECH 标签保留。"""

    def test_cognition_stripped_metadata_preserved(self):
        """COGNITION 被剥离，METADATA 原文保留在 raw_minus_cognition 中。"""
        raw = (
            "<<<COGNITION>>>\nI'm thinking...\n<<</COGNITION>>>\n\n"
            "<<<SPEECH>>>\nHello user\n<<</SPEECH>>>\n\n"
            "<<<METADATA>>>\n```json\n{\"tool_calls\": []}\n```\n<<</METADATA>>>"
        )
        result = parse_envelope_response(raw)

        # COGNITION 内容被提取
        assert result["cognition_content"] == "I'm thinking..."
        # METADATA JSON 被提取
        assert result["metadata_json"] == {"tool_calls": []}
        # SPEECH 被提取
        assert result["speech_content"] == "Hello user"
        # raw_minus_cognition 不含 COGNITION，但含 SPEECH 和 METADATA 原文
        assert "COGNITION" not in result["raw_minus_cognition"]
        assert "thinking" not in result["raw_minus_cognition"]
        # assert "<<<METADATA>>>" in result["raw_minus_cognition"] This is wrong because METADATA doesn't have an actual tool call and should be shtripped
        assert "Hello user" in result["raw_minus_cognition"]

    def test_pure_metadata_no_speech(self):
        """纯 METADATA 无 SPEECH：raw_minus_cognition 保留 METADATA 原文。"""
        raw = "<<<METADATA>>>\n```json\n{\"tool_calls\": [{\"tool\": \"bash\"}]}\n```\n<<</METADATA>>>"
        result = parse_envelope_response(raw)

        assert result["speech_content"] is None or result["speech_content"].strip() == ""
        assert result["metadata_json"]["tool_calls"][0]["tool"] == "bash"
        assert "<<<METADATA>>>" in result["raw_minus_cognition"]

    def test_plaintext_fallback(self):
        """无信封标签时走 plaintext 路径，raw_minus_cognition = 原文。"""
        raw = "Just a plain response without any envelopes."
        result = parse_envelope_response(raw)

        assert result["parsing_method"] == "plaintext_fallback"
        assert result["speech_content"] == raw
        assert result["raw_minus_cognition"] == raw

    def test_single_bracket_style(self):
        """单尖括号风格（弱模型）也能正确剥离 COGNITION。"""
        raw = "<COGNITION>\nthinking\n</COGNITION>\n\nHello world"
        result = parse_envelope_response(raw)

        assert result["cognition_content"] == "thinking"
        assert "COGNITION" not in result["raw_minus_cognition"]
        assert "Hello world" in result["raw_minus_cognition"]

    def test_cognition_and_metadata_coexist(self):
        """COGNITION（幻觉）+ METADATA（含 tool_calls）共存：METADATA 被正确 parse，raw 不含 COGNITION。"""
        meta_block = '<<<METADATA>>>\n```json\n{"tool_calls": [{"tool": "grep", "args": {"pattern": "TODO"}}]}\n```\n<<</METADATA>>>'
        raw = (
            "<<<COGNITION>>>\nLet me think about this...\n<<</COGNITION>>>\n\n"
            "I'll search for TODOs.\n\n"
            + meta_block
        )
        result = parse_envelope_response(raw)

        # COGNITION 被提取
        assert result["cognition_content"] == "Let me think about this..."
        # METADATA 被正确 parse（不受 COGNITION 存在影响）
        assert result["metadata_json"] is not None
        assert result["metadata_json"]["tool_calls"][0]["tool"] == "grep"
        # speech 是中间的文字
        assert "search for TODOs" in result["speech_content"]
        # raw_minus_cognition：无 COGNITION，有 METADATA 原文
        assert "COGNITION" not in result["raw_minus_cognition"]
        assert "think about this" not in result["raw_minus_cognition"]
        assert "<<<METADATA>>>" in result["raw_minus_cognition"]
        assert "grep" in result["raw_minus_cognition"]


# ═══════════════════════════════════════════════════════════
# Part 2: Finalizer — 存储决策
# ═══════════════════════════════════════════════════════════

# finalize_response 已实现于 src/response_processor.py


class TestFinalizerStorageDecisions:
    """Finalizer 一次性决定 llm_context 和 chat_history 的内容。"""

    def _make_parsed(self, speech=None, metadata=None, raw_minus_cognition="", method="envelope"):
        return {
            "cognition_content": None,
            "metadata_json": metadata,
            "speech_content": speech,
            "raw_minus_cognition": raw_minus_cognition,
            "parsing_method": method,
            "duplicate_metadata": False,
        }

    def test_speech_plus_tool_calls(self):
        """有 speech + 有 tool_calls：llm_context 含 METADATA 原文，chat_history 只有 speech。"""
        raw_meta = '<<<METADATA>>>\n```json\n{"tool_calls": [{"tool": "bash", "args": {"command": "ls"}}]}\n```\n<<</METADATA>>>'
        parsed = self._make_parsed(
            speech="Let me check the files.",
            metadata={"tool_calls": [{"tool": "bash", "args": {"command": "ls"}}]},
            raw_minus_cognition=f"Let me check the files.\n\n{raw_meta}",
        )

        result = finalize_response(parsed, "Engineer", 42, "sess_001")

        # llm_context: 含 METADATA 原文（模型下一轮能看到自己的 tool_calls）
        llm_content = result["llm_context_entry"]["content"]
        assert "Let me check the files." in llm_content
        assert "<<<METADATA>>>" in llm_content
        assert "bash" in llm_content

        # chat_history: 只有 speech（用户不需要看 JSON）
        chat_content = result["chat_history_entry"]["content"]
        assert chat_content == "Let me check the files."
        assert "METADATA" not in chat_content

        # tool_calls 被提取
        assert result["pending_tool_calls"] is not None
        assert result["pending_tool_calls"][0]["tool"] == "bash"

    def test_pure_metadata_no_speech(self):
        """纯 METADATA 无 speech：llm_context 有内容，chat_history 为空占位。"""
        raw_meta = '<<<METADATA>>>\n```json\n{"tool_calls": [{"tool": "read_file"}]}\n```\n<<</METADATA>>>'
        parsed = self._make_parsed(
            speech=None,
            metadata={"tool_calls": [{"tool": "read_file"}]},
            raw_minus_cognition=raw_meta,
        )

        result = finalize_response(parsed, "Engineer", 43, "sess_001")

        # llm_context: METADATA 原文
        llm_content = result["llm_context_entry"]["content"]
        assert "<<<METADATA>>>" in llm_content

        # chat_history: 空 content（占位，保持 index 对齐）
        assert result["chat_history_entry"]["content"] == ""

        # tool_calls 被提取
        assert result["pending_tool_calls"] is not None

    def test_speech_only_no_metadata(self):
        """纯 speech 无 METADATA：两边内容一致（除格式前缀）。"""
        parsed = self._make_parsed(
            speech="Hello, how are you?",
            metadata=None,
            raw_minus_cognition="Hello, how are you?",
        )

        result = finalize_response(parsed, "Kokoro", 44, "sess_001")

        llm_content = result["llm_context_entry"]["content"]
        chat_content = result["chat_history_entry"]["content"]

        assert "Hello, how are you?" in llm_content
        assert chat_content == "Hello, how are you?"
        assert result["pending_tool_calls"] is None

    def test_metadata_without_tool_calls(self):
        """METADATA 存在但无 tool_calls（如 send_notes）：llm_context 仍保留 METADATA 原文。"""
        raw_meta = '<<<METADATA>>>\n```json\n{"send_notes": [{"to": "User", "instruction": "remember this"}]}\n```\n<<</METADATA>>>'
        parsed = self._make_parsed(
            speech="Noted.",
            metadata={"send_notes": [{"to": "User", "instruction": "remember this"}]},
            raw_minus_cognition=f"Noted.\n\n{raw_meta}",
        )

        result = finalize_response(parsed, "Engineer", 45, "sess_001")

        # llm_context 保留 METADATA（模型看到自己写的 notes 指令）
        assert "<<<METADATA>>>" in result["llm_context_entry"]["content"]
        # 无 tool_calls
        assert result["pending_tool_calls"] is None

    def test_duplicate_metadata_system_message(self):
        """duplicate_metadata=True 时，system_messages 包含反馈消息。"""
        parsed = self._make_parsed(
            speech="Doing things.",
            metadata={"tool_calls": [{"tool": "bash"}]},
            raw_minus_cognition="Doing things.\n\n<<<METADATA>>>\n{}\n<<</METADATA>>>",
        )
        parsed["duplicate_metadata"] = True

        result = finalize_response(parsed, "Engineer", 46, "sess_001", duplicate_metadata=True)

        # 有 system message 反馈
        assert len(result["system_messages"]) > 0
        sys_msg = result["system_messages"][0]
        assert sys_msg["role"] == "user"
        assert sys_msg["name"] == "System"
        assert "truncated" in sys_msg["content"].lower() or "METADATA" in sys_msg["content"]

    def test_llm_context_entry_has_required_fields(self):
        """llm_context_entry 必须包含 role/name/content/index_id/timestamp。"""
        parsed = self._make_parsed(speech="Hi", raw_minus_cognition="Hi")
        result = finalize_response(parsed, "Kokoro", 47, "sess_001")

        entry = result["llm_context_entry"]
        assert entry["role"] == "assistant"
        assert entry["name"] == "kokoro"  # agent_id, not display name
        assert "index_id" in entry
        assert entry["index_id"] == 47
        assert "timestamp" in entry

    def test_chat_history_entry_has_required_fields(self):
        """chat_history_entry 必须包含 role/content/agent_id/index_id/timestamp/session_id。"""
        parsed = self._make_parsed(speech="Hi", raw_minus_cognition="Hi")
        result = finalize_response(parsed, "Kokoro", 48, "sess_001")

        entry = result["chat_history_entry"]
        assert entry["role"] == "assistant"
        assert entry["agent_id"] == "kokoro"
        assert entry["index_id"] == 48
        assert entry["session_id"] == "sess_001"
        assert "timestamp" in entry


# ═══════════════════════════════════════════════════════════
# Part 3: 一致性约束
# ═══════════════════════════════════════════════════════════

class TestConsistencyConstraints:
    """llm_context 和 chat_history 之间的不变量。"""

    def _make_parsed(self, speech=None, metadata=None, raw_minus_cognition="", method="envelope"):
        return {
            "cognition_content": None,
            "metadata_json": metadata,
            "speech_content": speech,
            "raw_minus_cognition": raw_minus_cognition,
            "parsing_method": method,
            "duplicate_metadata": False,
        }

    def test_index_id_alignment(self):
        """llm_context 和 chat_history 的 index_id 必须相同。"""
        parsed = self._make_parsed(speech="Test", raw_minus_cognition="Test")
        result = finalize_response(parsed, "Engineer", 99, "sess_001")

        assert result["llm_context_entry"]["index_id"] == result["chat_history_entry"]["index_id"]

    def test_speech_always_in_chat_history(self):
        """只要有 speech，chat_history 必须包含它。"""
        parsed = self._make_parsed(
            speech="Visible to user",
            metadata={"tool_calls": [{"tool": "bash"}]},
            raw_minus_cognition="Visible to user\n\n<<<METADATA>>>\n{}\n<<</METADATA>>>",
        )
        result = finalize_response(parsed, "Engineer", 50, "sess_001")

        assert "Visible to user" in result["chat_history_entry"]["content"]

    def test_cognition_never_in_storage(self):
        """COGNITION 内容绝不出现在 llm_context 或 chat_history 中。"""
        raw = (
            "<<<COGNITION>>>\nSecret thinking\n<<</COGNITION>>>\n\n"
            "<<<SPEECH>>>\nPublic speech\n<<</SPEECH>>>"
        )
        parsed = parse_envelope_response(raw)
        result = finalize_response(parsed, "Engineer", 51, "sess_001")

        assert "Secret thinking" not in result["llm_context_entry"]["content"]
        assert "Secret thinking" not in result["chat_history_entry"]["content"]
        assert "COGNITION" not in result["llm_context_entry"]["content"]

