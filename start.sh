#!/bin/bash

# 获取当前脚本所在目录
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

cd "$SCRIPT_DIR" || exit 1


VENV_DIR="$SCRIPT_DIR/m3u8download"
PYTHON="$VENV_DIR/bin/python"


echo "=================================="
echo " M3U8 Downloader"
echo "=================================="


# 检查虚拟环境是否存在

if [ ! -f "$PYTHON" ]; then

    echo "❌ 找不到虚拟环境:"
    echo "$VENV_DIR"

    echo ""
    echo "请先创建:"
    echo "python3 -m venv m3u8download"
    echo "然后安装:"
    echo "m3u8download/bin/pip install -U tqdm requests"

    exit 1
fi


# 检查主程序

if [ ! -f "$SCRIPT_DIR/m3u8_downloader.py" ]; then

    echo "❌ 找不到 m3u8_downloader.py"

    exit 1
fi



echo "🐍 Python:"
$PYTHON --version

echo ""

echo "🚀 启动下载工具..."
echo ""


# 使用虚拟环境 Python 运行（透传命令行参数）

$PYTHON "$SCRIPT_DIR/m3u8_downloader.py" "$@"


EXIT_CODE=$?


echo ""
echo "=================================="

if [ $EXIT_CODE -eq 0 ]; then
    echo "👋 程序结束"
else
    echo "⚠️ 程序异常退出: $EXIT_CODE"
fi

echo "=================================="


exit $EXIT_CODE
