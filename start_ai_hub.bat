

@echo off
:: 1. 初始化 Conda 环境 (请根据你的实际安装路径修改下面的路径)
call C:\Users\0doxe\miniconda3\Scripts\activate.bat TS

:: 2. 切换到项目目录
cd /d E:\KokoroAIHub

:: 3. Run the application.
:: 3. 运行程序
python run.py

:: 4. Keep the window open on exit to see any error messages.
pause