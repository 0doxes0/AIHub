# src/utils/template_formatter.py

import re

def robust_format_prompt(template_path: str, variables: dict) -> str:
    """
    一个健壮的、可预测的模板格式化函数，用于替代 .format_map()。
    它会先验证占位符，然后用简单的 str.replace() 进行替换。
    """
    try:
        with open(template_path, 'r', encoding='utf-8') as f:
            template_content = f.read()
    except FileNotFoundError:
        raise ValueError(f"模板文件未找到: {template_path}")

    # 1. 验证占位符
    found_placeholders = set(re.findall(r'\{\{(.*?)\}\}', template_content))
    expected_keys = set(variables.keys())

    if expected_keys != found_placeholders:
        missing = expected_keys - found_placeholders
        extra = found_placeholders - expected_keys
        error_msg = f"模板 '{template_path}' 校验失败. "
        if missing:
            error_msg += f"缺失占位符: {missing}. "
        if extra:
            error_msg += f"多余占位符: {extra}."
        raise ValueError(error_msg)

    # 2. 逐一替换
    processed_content = template_content
    for key, value in variables.items():
        processed_content = processed_content.replace(f"{{{{{key}}}}}", str(value))
    
    return processed_content
