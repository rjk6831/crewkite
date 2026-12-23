winget install --id Git.Git -e --source winget --accept-source-agreements --accept-package-agreements
$env:CODEX_NON_INTERACTIVE = '1'
powershell -NoProfile -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"
$git = "$env:ProgramFiles\Git\cmd\git.exe"
$folder = "$HOME\CrewKite Test"
New-Item -ItemType Directory -Force $folder | Out-Null
Set-Content "$folder\shopping.txt" "milk`nbread`neggs"
& $git -C $folder init -q -b main
& $git -C $folder config user.name "CrewKite Test"
& $git -C $folder config user.email "test@example.com"
& $git -C $folder add shopping.txt
& $git -C $folder commit -q -m "chore: add a shopping list"
& $git -C $folder log --oneline
Write-Host "Setup finished."
