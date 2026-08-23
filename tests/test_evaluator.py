# test_evaluator.py

def evaluate_context_injection_delta(
    inject_context_tokens: int,
    existing_context_tokens: int,
    tokens_since_last_sum: int,
    current_turn_since_last_sum: int,
    compression_interval: int,
    truncation_keep_turns: int,
    tokens_per_msg: int,
    cache_multiplier: float,
    compression_output: int,
    min_stop_turn: int = 201,
    max_stop_turn: int = 1200
) -> dict:
    t = current_turn_since_last_sum
    I = compression_interval
    K = truncation_keep_turns
    R = cache_multiplier
    C_out = compression_output * 4 # 经验倍率 取决于OutToken定价和新植入总结instruction的token数
    
    turns_until_next_natural = I - t
    if turns_until_next_natural <= 0:
        turns_until_next_natural = I
        
    sum_cost_base = 0.0
    sum_cost_A = 0.0
    sum_cost_B = 0.0
    sum_cost_C = 0.0
    total_scenarios = max_stop_turn - min_stop_turn + 1
    
    for stop_turn in range(min_stop_turn, max_stop_turn + 1):
        # === 0. Baseline 世界线 (什么都不做) ===
        cost_base = 0.0
        current_context_base = existing_context_tokens
        current_uncompressed_tokens = tokens_since_last_sum
        countdown_to_compress = turns_until_next_natural
        
        for step in range(1, stop_turn + 1):
            cost_base += R * (current_context_base + current_uncompressed_tokens) # 不计算输出 因为所有世界线均一样
            current_uncompressed_tokens += tokens_per_msg
            countdown_to_compress -= 1
            if countdown_to_compress == 0:
                cost_base += R * (current_context_base + current_uncompressed_tokens) + C_out
                current_uncompressed_tokens = K * tokens_per_msg
                countdown_to_compress = I
        sum_cost_base += cost_base

        # === 1. 世界线 A (追加挂载) ===
        cost_A = 0.0
        cost_A += inject_context_tokens  # 注入成本
        current_context_base = existing_context_tokens
        current_uncompressed_tokens = tokens_since_last_sum
        pending_inject_tokens = inject_context_tokens
        countdown_to_compress = turns_until_next_natural
        
        for step in range(1, stop_turn + 1):
            # 暂时挂在最底下，不冲刷上面的历史
            active_context = current_context_base
            active_uncompressed = current_uncompressed_tokens + pending_inject_tokens
            cost_A += R * (active_context + active_uncompressed)

            current_uncompressed_tokens += tokens_per_msg
            countdown_to_compress -= 1
            if countdown_to_compress == 0:
                cost_A += R * (active_context + active_uncompressed) + C_out
                current_context_base += pending_inject_tokens
                cost_A += pending_inject_tokens  # 再次注入成本
                pending_inject_tokens = 0
                current_uncompressed_tokens = K * tokens_per_msg
                countdown_to_compress = I
        sum_cost_A += cost_A
        
        # === 2. 世界线 B (直接置顶) ===
        cost_B = 0.0
        cost_B += inject_context_tokens + tokens_since_last_sum # 注入成本
        current_context_base = existing_context_tokens + inject_context_tokens
        current_uncompressed_tokens = tokens_since_last_sum
        countdown_to_compress = turns_until_next_natural
        
        for step in range(1, stop_turn + 1):
            # 置顶，冲刷上面的历史
            active_context = current_context_base
            active_uncompressed = current_uncompressed_tokens
            cost_B += R * (active_context + active_uncompressed)
            current_uncompressed_tokens += tokens_per_msg
            countdown_to_compress -= 1
            if countdown_to_compress == 0:
                cost_B += R * (active_context + active_uncompressed) + C_out
                current_uncompressed_tokens = K * tokens_per_msg
                countdown_to_compress = I
        sum_cost_B += cost_B
        
        # === 3. 世界线 C (提前压缩) ===
        cost_C = 0.0
        cost_C += R * (existing_context_tokens + tokens_since_last_sum) + C_out + inject_context_tokens  # 提前压缩费 + 注入成本
        current_context_base = existing_context_tokens + inject_context_tokens
        current_uncompressed_tokens = K * tokens_per_msg
        countdown_to_compress = I  # 相位重置
        
        for step in range(1, stop_turn + 1):
            active_context = current_context_base
            active_uncompressed = current_uncompressed_tokens
            cost_C += R * (active_context + active_uncompressed)
            current_uncompressed_tokens += tokens_per_msg
            countdown_to_compress -= 1
            if countdown_to_compress == 0:
                cost_C += R * (active_context + active_uncompressed) + C_out
                current_uncompressed_tokens = K * tokens_per_msg
                countdown_to_compress = I
        sum_cost_C += cost_C

    # 计算期望总量
    exp_base = sum_cost_base / total_scenarios
    exp_A = sum_cost_A / total_scenarios
    exp_B = sum_cost_B / total_scenarios
    exp_C = sum_cost_C / total_scenarios
    
    # 返回与 Baseline 的净差值
    return {
        "delta_cost_A": round(exp_A - exp_base),
        "delta_cost_B": round(exp_B - exp_base),
        "delta_cost_C": round(exp_C - exp_base)
    }


# --- 运行调用器 ---
if __name__ == "__main__":
    
    INJECT_CONTEXT_TOKENS = 20000
    EXISTING_CONTEXT_TOKENS = 50000
    TOKENS_SINCE_LAST_SUM = 7500
    CURRENT_TURN_SINCE_LAST_SUM = 10
    COMPRESSION_INTERVAL = 40
    TRUNCATION_KEEP_TURNS = 12
    TOKENS_PER_MSG = 750
    CACHE_MULTIPLIER = 0.01  # R = 1/100
    COMPRESSION_OUTPUT = 2000
    results = evaluate_context_injection_delta(
        inject_context_tokens=INJECT_CONTEXT_TOKENS,
        existing_context_tokens=EXISTING_CONTEXT_TOKENS,
        tokens_since_last_sum=TOKENS_SINCE_LAST_SUM,
        current_turn_since_last_sum=CURRENT_TURN_SINCE_LAST_SUM,
        compression_interval=COMPRESSION_INTERVAL,
        truncation_keep_turns=TRUNCATION_KEEP_TURNS,
        tokens_per_msg=TOKENS_PER_MSG,
        cache_multiplier=CACHE_MULTIPLIER,
        compression_output=COMPRESSION_OUTPUT,
        min_stop_turn=201,
        max_stop_turn=1200
    )
    print(f"注入数据量:  {INJECT_CONTEXT_TOKENS} tokens, 当前上下文: {EXISTING_CONTEXT_TOKENS} tokens, 上次压缩后累计: {TOKENS_SINCE_LAST_SUM} tokens, 当前回合数: {CURRENT_TURN_SINCE_LAST_SUM}, 压缩间隔: {COMPRESSION_INTERVAL}, 保留回合数: {TRUNCATION_KEEP_TURNS}, 每条消息 token 数: {TOKENS_PER_MSG}, 缓存系数 R: {CACHE_MULTIPLIER}, 压缩输出 token 数: {COMPRESSION_OUTPUT}")
    print(f"数百回合后，注入上下文的净增开销 (相对于 Baseline 世界线):")
    print(f"方案 A (追加挂载): {results['delta_cost_A']} tokens")
    print(f"方案 B (直接置顶): {results['delta_cost_B']} tokens")
    print(f"方案 C (提前压缩): {results['delta_cost_C']} tokens")
