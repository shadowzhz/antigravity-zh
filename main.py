"""安装 Antigravity 汉化、实时指标和蓝灰阅读主题。"""

from install import run_cli


if __name__ == "__main__":
    run_cli(default_metrics=True, default_reading_theme="slate")
