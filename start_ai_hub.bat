@echo off

:: 1. Activate the Conda environment.
::    Please modify the path below to match your actual Conda installation location and environment name (if not TS)
call C:\Users\YourUser\miniconda3\Scripts\activate.bat TS

:: 2. Change the directory to the project's root folder.
::    Please modify the path below to the root folder of where you cloned the project.
cd /d E:\Path\To\Your\KokoroAIHub

:: 3. Run the application.
python run.py

:: 4. Keep the window open on exit to see any error messages.
pause