$ErrorActionPreference = "Stop"
$repo = "https://github.com/iAidenZ/larp-app.git"
$work = "$env:USERPROFILE\larp-install"
$vc   = "$env:USERPROFILE\Vencord"

# tools (skipped if already installed)
foreach ($t in @(@{c="git"; id="Git.Git"}, @{c="node"; id="OpenJS.NodeJS.LTS"})) {
    if (-not (Get-Command $t.c -ErrorAction SilentlyContinue)) {
        winget install -e --id $t.id --accept-source-agreements --accept-package-agreements
    }
}
$env:Path = [Environment]::GetEnvironmentVariable("Path","Machine") + ";" +
            [Environment]::GetEnvironmentVariable("Path","User") + ";$env:APPDATA\npm"
if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) { npm i -g pnpm }

# get the plugin files
if (Test-Path $work) { Remove-Item $work -Recurse -Force }
git clone --depth 1 $repo $work

# Vencord source + plugins
if (-not (Test-Path $vc)) { git clone https://github.com/Vendicated/Vencord $vc }
New-Item -ItemType Directory -Force "$vc\src\userplugins" | Out-Null
Copy-Item "$work\userplugins\*" "$vc\src\userplugins\" -Recurse -Force
Copy-Item "$work\philsPluginLibrary" "$vc\src\plugins\" -Recurse -Force

# build + inject
Set-Location $vc
pnpm install --frozen-lockfile
pnpm build
pnpm inject
