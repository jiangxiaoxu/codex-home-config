[CmdletBinding(DefaultParameterSetName = 'Direct')]
param(
    [Parameter()]
    [string]$TargetCodexPath = (Join-Path $HOME '.codex'),

    [Parameter(ParameterSetName = 'Direct')]
    [switch]$Slim,

    [Parameter(ParameterSetName = 'Interactive')]
    [switch]$Interactive,

    [Parameter()]
    [switch]$DryRun,

    [Parameter()]
    [switch]$UsePublishedRelease,

    [Parameter(DontShow = $true)]
    [switch]$SkipRepositoryPull
)

if ($PSVersionTable.PSVersion.Major -lt 7) {
    throw '[codex-home-config] PowerShell 7 or later is required. Run this installer with pwsh.'
}

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoOwner = 'jiangxiaoxu'
$repoName = 'codex-home-config'
$releaseBranch = 'release'
$publishedCommitApiUri = "https://api.github.com/repos/$repoOwner/$repoName/commits/$releaseBranch"
$userAgent = 'codex-home-config-installer'
$maxBackupVersions = 5
$backupState = [pscustomobject]@{
    SessionPath = ''
}
$runtimeState = [pscustomobject]@{
    SupportRepositoryRoot = ''
    SupportTempRoot       = ''
    NodeExecutable        = ''
    NodeVersionText       = ''
    PublishedCommitInfo   = $null
    GitExecutable         = ''
    GitHubToken           = ''
    RelaunchedInstaller   = $false
}

function Write-StageMessage {
    param(
        [Parameter(Mandatory)]
        [string]$Message
    )

    if (-not $DryRun) {
        Write-Information "[codex-home-config] $Message" -InformationAction Continue
    }
}

function Test-InteractivePauseAvailable {
    try {
        return ([Environment]::UserInteractive -and -not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected)
    }
    catch {
        return $false
    }
}

function Get-ErrorDisplayMessage {
    param(
        [Parameter(Mandatory)]
        [System.Management.Automation.ErrorRecord]$ErrorRecord
    )

    if ($null -ne $ErrorRecord.Exception -and -not [string]::IsNullOrWhiteSpace($ErrorRecord.Exception.Message)) {
        return $ErrorRecord.Exception.Message.Trim()
    }

    return $ErrorRecord.ToString().Trim()
}

function Wait-OnFatalError {
    param(
        [Parameter()]
        [string]$Prompt = 'Press Enter to exit'
    )

    if (-not (Test-InteractivePauseAvailable)) {
        return
    }

    try {
        [void](Read-Host $Prompt)
    }
    catch {
        Write-Verbose 'Failed to wait for user input before exit.'
    }
}

function Ensure-PowerShellExecutionPolicy {
    if ($env:OS -ne 'Windows_NT') {
        return
    }

    $shells = @(
        @{ Name = 'pwsh'; CurrentHost = ($PSVersionTable.PSVersion.Major -ge 6); Fallback = (Join-Path $env:ProgramFiles 'PowerShell\7\pwsh.exe') },
        @{ Name = 'powershell'; CurrentHost = ($PSVersionTable.PSVersion.Major -le 5); Fallback = (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') }
    )
    $policyCommand = @'
$ErrorActionPreference = 'Stop'
$policy = Get-ExecutionPolicy -Scope CurrentUser
if ($policy -ne 'Unrestricted') {
    Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy Unrestricted -Force
    if ((Get-ExecutionPolicy -Scope CurrentUser) -ne 'Unrestricted') {
        throw 'CurrentUser execution policy did not become Unrestricted.'
    }
    Write-Output 'CurrentUser execution policy changed to Unrestricted.'
}
'@
    $encodedPolicyCommand = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($policyCommand))

    foreach ($shell in $shells) {
        $executable = $null
        if ($shell.CurrentHost) {
            $executable = Join-Path $PSHOME "$($shell.Name).exe"
        }
        else {
            $command = Get-Command $shell.Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($null -ne $command) {
                $executable = $command.Source
            }
            elseif (Test-Path -LiteralPath $shell.Fallback -PathType Leaf) {
                $executable = $shell.Fallback
            }
        }
        if ([string]::IsNullOrWhiteSpace($executable)) {
            Write-Verbose "$($shell.Name) is not installed; skipping its execution policy."
            continue
        }

        $previousErrorActionPreference = $ErrorActionPreference
        try {
            $ErrorActionPreference = 'Continue'
            $policyOutput = @(& $executable -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Unrestricted -EncodedCommand $encodedPolicyCommand 2>&1)
            $policyExitCode = $LASTEXITCODE
        }
        catch {
            throw "Unable to check CurrentUser execution policy in $($shell.Name): $($_.Exception.Message)"
        }
        finally {
            $ErrorActionPreference = $previousErrorActionPreference
        }
        if ($policyExitCode -ne 0) {
            $details = ($policyOutput | Out-String).Trim()
            throw "Failed to ensure CurrentUser Unrestricted in $($shell.Name). Check permissions or Group Policy.`n$details"
        }
        foreach ($line in $policyOutput) {
            Write-Information "[codex-home-config] $($shell.Name): $line" -InformationAction Continue
        }
    }
}

function Get-ComponentSelection {
    param(
        [Parameter(Mandatory)]
        [AllowEmptyCollection()]
        [string[]]$SelectedComponents
    )

    $componentSelection = @{
        Config      = $false
        AgentFile   = $false
        AgentFolder = $false
        ModelsLocalFile = $false
        Skill       = $false
    }

    foreach ($component in $SelectedComponents) {
        $componentSelection[$component] = $true
    }

    return $componentSelection
}

function Get-DownloadRequestHeader {
    return @{
        Accept       = 'application/octet-stream'
        'User-Agent' = $userAgent
    }
}

function Get-GitHubApiRequestHeader {
    $token = Assert-GitHubAuthentication
    return @{
        Accept       = 'application/vnd.github+json'
        'User-Agent' = $userAgent
        Authorization = "Bearer $token"
    }
}

function Get-GitHubCliExecutable {
    $command = Get-Command gh -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $command) {
        return $command.Source
    }

    if ($env:OS -eq 'Windows_NT') {
        $installRoots = @($env:ProgramFiles, ${env:ProgramFiles(x86)})
        if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
            $installRoots += Join-Path $env:LOCALAPPDATA 'Programs'
        }
        foreach ($root in $installRoots) {
            if (-not [string]::IsNullOrWhiteSpace($root)) {
                $candidate = Join-Path $root 'GitHub CLI\gh.exe'
                if (Test-Path -LiteralPath $candidate -PathType Leaf) {
                    return $candidate
                }
            }
        }
    }

    return $null
}

function Assert-GitHubAuthentication {
    if (-not [string]::IsNullOrWhiteSpace($runtimeState.GitHubToken)) {
        return $runtimeState.GitHubToken
    }

    $installHelp = "在 Windows PowerShell 中运行以下命令, 或从 https://cli.github.com/ 手动安装 GitHub CLI. 安装后重新打开终端.`nwinget install --id GitHub.cli --exact"
    $loginHelp = "请运行以下命令完成浏览器授权, 再重新运行原命令.`ngh auth login --hostname github.com --git-protocol https --web"
    $ghExecutable = Get-GitHubCliExecutable
    $previousErrorActionPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        if ([string]::IsNullOrWhiteSpace($ghExecutable)) {
            if ($DryRun) {
                throw "在线 -DryRun 未找到 GitHub CLI (gh), 预览不会自动安装或登录.`n$installHelp`n$loginHelp"
            }
            $winget = Get-Command winget -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($env:OS -ne 'Windows_NT' -or $null -eq $winget) {
                throw '未找到 GitHub CLI (gh), 当前环境无法使用 winget 自动安装. 请从 https://cli.github.com/ 安装, 重新打开终端后再次运行原命令, 安装器会引导登录.'
            }

            Write-StageMessage '未找到 GitHub CLI (gh), 正在通过 winget 安装. 如果出现 Windows 管理员授权窗口, 请确认后等待安装完成.'
            & $winget.Source install --id GitHub.cli --exact --source winget --silent --accept-package-agreements --accept-source-agreements --disable-interactivity | Out-Host
            $installExitCode = $LASTEXITCODE
            if ($installExitCode -ne 0) {
                throw "GitHub CLI 自动安装失败 (退出码 $installExitCode).`n$installHelp`n$loginHelp"
            }
            $ghExecutable = Get-GitHubCliExecutable
            if ([string]::IsNullOrWhiteSpace($ghExecutable)) {
                throw '安装后仍未找到 gh.exe. 请重新打开 PowerShell, 运行 gh --version. 显示版本号后重试原命令. 若仍找不到 gh, 请从 https://cli.github.com/ 安装.'
            }
        }

        Write-StageMessage '正在检查 GitHub CLI (gh) 的登录状态...'
        $null = & $ghExecutable auth status --active --hostname github.com 2>&1
        $authExitCode = $LASTEXITCODE
        if ($authExitCode -ne 0) {
            if ($DryRun) {
                throw "在线 -DryRun 未检测到有效的 GitHub 登录, 预览不会自动登录.`n$loginHelp"
            }
            Write-StageMessage '未检测到有效的 GitHub 登录. 请保持终端打开, 按 gh 的提示复制一次性代码并按回车打开浏览器.'
            Write-StageMessage '若浏览器没有打开, 请访问 https://github.com/login/device 输入代码并授权 GitHub CLI. 授权后安装会自动继续.'
            & $ghExecutable auth login --hostname github.com --git-protocol https --web | Out-Host
            $loginExitCode = $LASTEXITCODE
            if ($loginExitCode -ne 0) {
                throw "GitHub CLI 登录失败或已取消 (退出码 $loginExitCode).`n$loginHelp"
            }
            $null = & $ghExecutable auth status --active --hostname github.com 2>&1
            $authExitCode = $LASTEXITCODE
            if ($authExitCode -ne 0) {
                throw "无法验证 GitHub 登录. 请先运行 gh auth status --hostname github.com 检查状态.`n$loginHelp"
            }
        }

        $tokenOutput = @(& $ghExecutable auth token --hostname github.com 2>$null)
        $tokenExitCode = $LASTEXITCODE
        $token = ($tokenOutput -join '').Trim()
        if ($tokenExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($token)) {
            throw "GitHub CLI 无法获取登录凭据.`n$loginHelp"
        }
        Write-StageMessage 'GitHub 登录验证通过, 正在获取 release 版本...'
        $runtimeState.GitHubToken = $token
        return $token
    }
    finally {
        $ErrorActionPreference = $previousErrorActionPreference
    }
}

function Get-ApiErrorMessage {
    param(
        [Parameter(Mandatory)]
        [System.Management.Automation.ErrorRecord]$ErrorRecord
    )

    $errorDetails = $ErrorRecord.ErrorDetails
    if ($null -ne $errorDetails -and -not [string]::IsNullOrWhiteSpace($errorDetails.Message)) {
        return $errorDetails.Message.Trim()
    }

    $exception = $ErrorRecord.Exception
    if ($null -ne $exception) {
        $responseProperty = $exception.PSObject.Properties['Response']
        if ($null -ne $responseProperty) {
            $response = $responseProperty.Value
            if ($null -ne $response) {
                $contentProperty = $response.PSObject.Properties['Content']
                if ($null -ne $contentProperty -and $null -ne $contentProperty.Value) {
                    try {
                        $responseText = $contentProperty.Value.ReadAsStringAsync().GetAwaiter().GetResult()
                        if (-not [string]::IsNullOrWhiteSpace($responseText)) {
                            return $responseText.Trim()
                        }
                    }
                    catch {
                        Write-Verbose 'Failed to read the download error response body.'
                    }
                }
            }
        }

        if (-not [string]::IsNullOrWhiteSpace($exception.Message)) {
            return $exception.Message.Trim()
        }
    }

    return $ErrorRecord.ToString().Trim()
}

function Get-NodeExecutable {
    if (-not [string]::IsNullOrWhiteSpace($runtimeState.NodeExecutable)) {
        return $runtimeState.NodeExecutable
    }

    $candidatePaths = [System.Collections.Generic.List[string]]::new()
    $nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $nodeCommand) {
        foreach ($propertyName in @('Source', 'Path')) {
            $property = $nodeCommand.PSObject.Properties[$propertyName]
            if ($null -ne $property -and -not [string]::IsNullOrWhiteSpace($property.Value)) {
                $candidatePaths.Add($property.Value)
            }
        }
    }

    $defaultNodePath = Join-Path $env:ProgramFiles 'nodejs\node.exe'
    if (-not [string]::IsNullOrWhiteSpace($defaultNodePath)) {
        $candidatePaths.Add($defaultNodePath)
    }

    foreach ($candidatePath in @($candidatePaths | Select-Object -Unique)) {
        if (Test-Path -LiteralPath $candidatePath -PathType Leaf) {
            $runtimeState.NodeExecutable = $candidatePath
            return $candidatePath
        }
    }

    return $null
}

function Get-GitExecutable {
    if (-not [string]::IsNullOrWhiteSpace($runtimeState.GitExecutable)) {
        return $runtimeState.GitExecutable
    }

    $gitCommand = Get-Command git -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $gitCommand) {
        return $null
    }

    foreach ($propertyName in @('Source', 'Path')) {
        $property = $gitCommand.PSObject.Properties[$propertyName]
        if ($null -ne $property -and -not [string]::IsNullOrWhiteSpace($property.Value)) {
            $runtimeState.GitExecutable = $property.Value
            return $runtimeState.GitExecutable
        }
    }

    return $null
}

function Assert-GitEnvironment {
    $gitExecutable = Get-GitExecutable
    if ([string]::IsNullOrWhiteSpace($gitExecutable)) {
        throw 'Git is required to update a local repository checkout. Install Git and retry.'
    }

    return $gitExecutable
}

function Assert-NodeEnvironment {
    if (-not [string]::IsNullOrWhiteSpace($runtimeState.NodeExecutable) -and -not [string]::IsNullOrWhiteSpace($runtimeState.NodeVersionText)) {
        return $runtimeState.NodeExecutable
    }

    $nodeExecutable = Get-NodeExecutable
    if ([string]::IsNullOrWhiteSpace($nodeExecutable)) {
        throw 'Node.js 18 or later is required. Install Node.js from https://nodejs.org/ and retry.'
    }

    $versionText = (& $nodeExecutable --version 2>$null | Out-String).Trim()
    $versionMatch = [regex]::Match($versionText, '^v?(?<major>\d+)')
    if (-not $versionMatch.Success -or [int]$versionMatch.Groups['major'].Value -lt 18) {
        throw "Node.js 18 or later is required. Found: $versionText"
    }

    $runtimeState.NodeExecutable = $nodeExecutable
    $runtimeState.NodeVersionText = $versionText
    return $nodeExecutable
}

function Get-GitBranchName {
    param(
        [Parameter(Mandatory)]
        [string]$RepositoryPath
    )

    try {
        $branchName = (& git -C $RepositoryPath branch --show-current 2>$null | Out-String).Trim()
        if (($LASTEXITCODE -eq 0) -and -not [string]::IsNullOrWhiteSpace($branchName)) {
            return $branchName
        }
    }
    catch {
        Write-Verbose "Failed to inspect git branch for $RepositoryPath"
    }

    return $null
}

function Get-LocalRepositoryRoot {
    if ($UsePublishedRelease) {
        return $null
    }

    $candidateRoots = [System.Collections.Generic.List[string]]::new()
    foreach ($candidateRoot in @($PSScriptRoot, $(if (-not [string]::IsNullOrWhiteSpace($PSCommandPath)) { Split-Path -Parent $PSCommandPath }))) {
        if ([string]::IsNullOrWhiteSpace($candidateRoot)) {
            continue
        }

        $candidateRoots.Add($candidateRoot)
    }

    foreach ($candidateRoot in @($candidateRoots | Select-Object -Unique)) {
        $toolPath = Join-Path $candidateRoot 'tools\config-toml-ops.cjs'
        $gitPath = Join-Path $candidateRoot '.git'
        if (-not (Test-Path -LiteralPath $toolPath -PathType Leaf) -or -not (Test-Path -LiteralPath $gitPath)) {
            continue
        }

        return $candidateRoot
    }

    return $null
}

function Get-GitHeadCommit {
    param(
        [Parameter(Mandatory)]
        [string]$RepositoryPath
    )

    $gitExecutable = Assert-GitEnvironment
    $headCommit = (& $gitExecutable -C $RepositoryPath rev-parse HEAD 2>$null | Out-String).Trim()
    if (($LASTEXITCODE -ne 0) -or [string]::IsNullOrWhiteSpace($headCommit)) {
        throw "git rev-parse HEAD failed in $RepositoryPath"
    }

    return $headCommit
}

function Invoke-LatestInstaller {
    param(
        [Parameter(Mandatory)]
        [string]$RepositoryPath,

        [Parameter(Mandatory)]
        [string]$TargetCodexPath,

        [switch]$DryRun
    )

    $installerPath = Join-Path $RepositoryPath 'install-codex-home-config.ps1'
    if (-not (Test-Path -LiteralPath $installerPath -PathType Leaf)) {
        throw "Updated installer was not found: $installerPath"
    }

    $argumentList = [System.Collections.Generic.List[string]]::new()
    $argumentList.Add('-NoProfile')
    if ($IsWindows) {
        $argumentList.Add('-ExecutionPolicy')
        $argumentList.Add('Bypass')
    }

    $installerLiteral = "'" + $installerPath.Replace("'", "''") + "'"
    $targetLiteral = "'" + $TargetCodexPath.Replace("'", "''") + "'"
    $commandText = "& $installerLiteral -TargetCodexPath $targetLiteral -SkipRepositoryPull"
    if ($Slim) {
        $commandText += ' -Slim'
    }
    if ($DryRun) {
        $commandText += ' -DryRun'
    }
    $encodedCommand = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($commandText))
    $argumentList.Add('-EncodedCommand')
    $argumentList.Add($encodedCommand)

    Write-StageMessage 'Repository updated; relaunching the latest installer...'
    $powerShellExecutableName = if ($IsWindows) { 'pwsh.exe' } else { 'pwsh' }
    $powerShellExecutable = Join-Path $PSHOME $powerShellExecutableName
    & $powerShellExecutable @($argumentList)
    if ($LASTEXITCODE -ne 0) {
        throw "Relaunched installer failed with exit code $LASTEXITCODE."
    }

    $runtimeState.RelaunchedInstaller = $true
}

function Invoke-LocalRepositoryPull {
    param(
        [Parameter(Mandatory)]
        [string]$RepositoryPath,

        [Parameter(Mandatory)]
        [string]$TargetCodexPath,

        [switch]$DryRun
    )

    $gitExecutable = Assert-GitEnvironment
    $statusOutput = & $gitExecutable -C $RepositoryPath status --porcelain
    if ($LASTEXITCODE -ne 0) {
        throw "git status failed in $RepositoryPath"
    }

    if (-not [string]::IsNullOrWhiteSpace(($statusOutput | Out-String))) {
        throw "Repository '$RepositoryPath' has uncommitted changes. Commit or discard them before installing."
    }

    $branchName = (& $gitExecutable -C $RepositoryPath branch --show-current 2>$null | Out-String).Trim()
    if (($LASTEXITCODE -ne 0) -or [string]::IsNullOrWhiteSpace($branchName)) {
        throw "The current branch could not be determined in $RepositoryPath. Check out a branch before installing."
    }

    $prePullHead = Get-GitHeadCommit -RepositoryPath $RepositoryPath
    Write-StageMessage "Pulling latest changes for local branch '$branchName'..."
    & $gitExecutable -C $RepositoryPath pull --rebase origin $branchName
    if ($LASTEXITCODE -ne 0) {
        throw "git pull --rebase origin $branchName failed in $RepositoryPath. Resolve or abort any rebase conflict before retrying."
    }

    $postPullHead = Get-GitHeadCommit -RepositoryPath $RepositoryPath
    if ($prePullHead -ne $postPullHead) {
        Invoke-LatestInstaller -RepositoryPath $RepositoryPath -TargetCodexPath $TargetCodexPath -DryRun:$DryRun
        return
    }

}

function Invoke-GitHubApiRequest {
    param(
        [Parameter(Mandatory)]
        [string]$Uri
    )

    $headers = Get-GitHubApiRequestHeader
    $maxAttempts = 3
    for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
        try {
            return Invoke-RestMethod -Uri $Uri -Headers $headers
        }
        catch {
            if ($attempt -ge $maxAttempts) {
                $apiErrorMessage = Get-ApiErrorMessage -ErrorRecord $_
                throw "GitHub API request failed for $Uri. $apiErrorMessage"
            }

            Start-Sleep -Seconds 2
        }
    }
}

function Split-CommitMessage {
    param(
        [Parameter()]
        [AllowEmptyString()]
        [string]$Message
    )

    if ($null -eq $Message) {
        $Message = ''
    }

    $normalizedMessage = ($Message.Replace("`r`n", "`n").Replace("`r", "`n")).Trim()
    if ([string]::IsNullOrWhiteSpace($normalizedMessage)) {
        return [pscustomobject]@{
            Subject     = ''
            Description = ''
        }
    }

    $messageLines = @($normalizedMessage -split "`n")
    $subject = $messageLines[0].Trim()
    $description = ''
    if ($messageLines.Count -gt 1) {
        $description = (($messageLines | Select-Object -Skip 1) -join [Environment]::NewLine).Trim()
    }

    return [pscustomobject]@{
        Subject     = $subject
        Description = $description
    }
}

function Convert-CommitDateText {
    param(
        [Parameter()]
        [AllowEmptyString()]
        [string]$DateText
    )

    if ([string]::IsNullOrWhiteSpace($DateText)) {
        return ''
    }

    try {
        $parsedDate = [datetimeoffset]::Parse($DateText, [System.Globalization.CultureInfo]::InvariantCulture)
        return $parsedDate.ToString('yyyy-MM-dd HH:mm:ss zzz')
    }
    catch {
        return $DateText
    }
}

function Get-LocalInstallCommitInfo {
    param(
        [Parameter(Mandatory)]
        [string]$RepositoryPath
    )

    $sha = (& git -C $RepositoryPath rev-parse HEAD 2>$null | Out-String).Trim()
    if (($LASTEXITCODE -ne 0) -or [string]::IsNullOrWhiteSpace($sha)) {
        throw "git rev-parse HEAD failed in $RepositoryPath"
    }

    $message = (& git -C $RepositoryPath log -1 --format=%B 2>$null | Out-String).TrimEnd()
    if ($LASTEXITCODE -ne 0) {
        throw "git log failed in $RepositoryPath"
    }

    $committerName = (& git -C $RepositoryPath log -1 --format=%cn 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) {
        throw "git log committer lookup failed in $RepositoryPath"
    }

    $committerDate = (& git -C $RepositoryPath log -1 --format=%cI 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) {
        throw "git log commit date lookup failed in $RepositoryPath"
    }

    $messageParts = Split-CommitMessage -Message $message
    return [pscustomobject]@{
        Sha             = $sha
        ShortSha        = $sha.Substring(0, [Math]::Min(12, $sha.Length))
        Subject         = $messageParts.Subject
        Description     = $messageParts.Description
        CommitterName   = $committerName
        CommitDateText  = Convert-CommitDateText -DateText $committerDate
        HtmlUrl         = "https://github.com/$repoOwner/$repoName/commit/$sha"
        Source          = 'local repository branch'
        Branch          = (Get-GitBranchName -RepositoryPath $RepositoryPath)
    }
}

function Get-RemoteInstallCommitInfo {
    $commitResponse = Invoke-GitHubApiRequest -Uri $publishedCommitApiUri
    $messageParts = Split-CommitMessage -Message $commitResponse.commit.message
    $commitDate = $commitResponse.commit.committer.date
    if ([string]::IsNullOrWhiteSpace($commitDate)) {
        $commitDate = $commitResponse.commit.author.date
    }

    $committerName = $commitResponse.commit.committer.name
    if ([string]::IsNullOrWhiteSpace($committerName)) {
        $committerName = $commitResponse.commit.author.name
    }

    $sha = [string]$commitResponse.sha
    return [pscustomobject]@{
        Sha             = $sha
        ShortSha        = $sha.Substring(0, [Math]::Min(12, $sha.Length))
        Subject         = $messageParts.Subject
        Description     = $messageParts.Description
        CommitterName   = $committerName
        CommitDateText  = Convert-CommitDateText -DateText $commitDate
        HtmlUrl         = [string]$commitResponse.html_url
        Source          = 'remote published release branch'
        Branch          = $releaseBranch
    }
}

function Get-InstallCommitInfo {
    if ($null -ne $runtimeState.PublishedCommitInfo) {
        return $runtimeState.PublishedCommitInfo
    }

    $localRepositoryRoot = Get-LocalRepositoryRoot
    if (-not [string]::IsNullOrWhiteSpace($localRepositoryRoot)) {
        try {
            $runtimeState.PublishedCommitInfo = Get-LocalInstallCommitInfo -RepositoryPath $localRepositoryRoot
            return $runtimeState.PublishedCommitInfo
        }
        catch {
            Write-Warning "Failed to read local install commit info from $localRepositoryRoot. Falling back to the published '$releaseBranch' branch."
        }
    }

    $runtimeState.PublishedCommitInfo = Get-RemoteInstallCommitInfo
    return $runtimeState.PublishedCommitInfo
}

function Show-InstallCommitInfo {
    try {
        $commitInfo = Get-InstallCommitInfo
    }
    catch {
        if ($UsePublishedRelease) {
            throw
        }

        Write-Warning "Failed to load install source commit info. Install will continue without commit metadata."
        return
    }

    $sourceKind = if ($commitInfo.Source -eq 'local repository branch') { 'local' } else { 'published' }
    $sourceName = if ([string]::IsNullOrWhiteSpace($commitInfo.Branch)) { 'branch' } else { $commitInfo.Branch }
    $sourceSummary = "Source: $sourceKind $sourceName @ $($commitInfo.ShortSha)"
    if (-not [string]::IsNullOrWhiteSpace($commitInfo.Subject)) {
        $sourceSummary += " | $($commitInfo.Subject)"
    }
    Write-Output $sourceSummary
}

function Get-RepositorySupportRoot {
    if (-not [string]::IsNullOrWhiteSpace($runtimeState.SupportRepositoryRoot)) {
        return $runtimeState.SupportRepositoryRoot
    }

    $localRepositoryRoot = Get-LocalRepositoryRoot
    if (-not [string]::IsNullOrWhiteSpace($localRepositoryRoot)) {
        $runtimeState.SupportRepositoryRoot = $localRepositoryRoot
        return $localRepositoryRoot
    }

    $tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("codex-home-config-support-" + [guid]::NewGuid().ToString('N'))
    $archivePath = Join-Path $tempRoot 'codex-home-config.zip'
    $extractPath = Join-Path $tempRoot 'extract'
    $null = New-Item -ItemType Directory -Path $tempRoot -Force

    try {
        Write-StageMessage "Downloading published '$releaseBranch' snapshot..."
        $commitInfo = Get-InstallCommitInfo
        $archiveUri = "https://codeload.github.com/$repoOwner/$repoName/zip/$($commitInfo.Sha)"
        Invoke-ArchiveDownload -Uri $archiveUri -OutFile $archivePath
        Write-StageMessage "Extracting published '$releaseBranch' snapshot..."
        Expand-Archive -LiteralPath $archivePath -DestinationPath $extractPath -Force

        $repositoryPath = Get-ExtractedRepositoryPath -ExtractPath $extractPath
        $toolPath = Join-Path $repositoryPath 'tools\config-toml-ops.cjs'
        if (-not (Test-Path -LiteralPath $toolPath -PathType Leaf)) {
            throw "Repository support file was not found: $toolPath"
        }

        $runtimeState.SupportRepositoryRoot = $repositoryPath
        $runtimeState.SupportTempRoot = $tempRoot
        return $repositoryPath
    }
    catch {
        Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
        throw
    }
}

function Get-ConfigTomlToolPath {
    $supportRoot = Get-RepositorySupportRoot
    $toolPath = Join-Path $supportRoot 'tools\config-toml-ops.cjs'
    if (-not (Test-Path -LiteralPath $toolPath -PathType Leaf)) {
        throw "Config TOML helper was not found: $toolPath"
    }

    return $toolPath
}

function Invoke-ConfigTomlTool {
    param(
        [Parameter(Mandatory)]
        [string]$Command,

        [Parameter(Mandatory)]
        [hashtable]$Arguments
    )

    $nodeExecutable = Assert-NodeEnvironment
    $toolPath = Get-ConfigTomlToolPath
    $argumentList = @($toolPath, $Command)
    foreach ($argumentName in $Arguments.Keys) {
        $argumentList += "--$argumentName"
        $argumentList += [string]$Arguments[$argumentName]
    }

    $previousErrorActionPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        $toolOutput = @(& $nodeExecutable @argumentList 2>&1)
        $toolExitCode = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $previousErrorActionPreference
    }
    if ($toolExitCode -ne 0) {
        $toolDetails = @($toolOutput | ForEach-Object {
                if ($_ -is [System.Management.Automation.ErrorRecord] -and $null -ne $_.Exception) {
                    $_.Exception.Message.TrimEnd()
                }
                else {
                    $_.ToString().TrimEnd()
                }
            } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }) -join [Environment]::NewLine
        if ([string]::IsNullOrWhiteSpace($toolDetails)) {
            throw "Config TOML helper command failed: $Command"
        }

        throw "Config TOML helper command failed: $Command`n$toolDetails"
    }

    if ($toolOutput.Count -gt 0) {
        $toolOutput | Write-Output
    }
}

function Remove-RepositorySupportTempRoot {
    [CmdletBinding(SupportsShouldProcess)]
    param()

    if (-not [string]::IsNullOrWhiteSpace($runtimeState.SupportTempRoot) -and (Test-Path -LiteralPath $runtimeState.SupportTempRoot -PathType Container)) {
        if ($PSCmdlet.ShouldProcess($runtimeState.SupportTempRoot, 'Remove temporary repository support files')) {
            Remove-Item -LiteralPath $runtimeState.SupportTempRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    $runtimeState.SupportRepositoryRoot = ''
    $runtimeState.SupportTempRoot = ''
}

function Invoke-ArchiveDownload {
    param(
        [Parameter(Mandatory)]
        [string]$Uri,

        [Parameter(Mandatory)]
        [string]$OutFile
    )

    $maxAttempts = 3
    for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
        try {
            Invoke-WebRequest -Uri $Uri -Headers (Get-DownloadRequestHeader) -OutFile $OutFile | Out-Null
            return
        }
        catch {
            if ($attempt -ge $maxAttempts) {
                $apiErrorMessage = Get-ApiErrorMessage -ErrorRecord $_
                throw "Download request failed for $Uri. $apiErrorMessage"
            }

            Start-Sleep -Seconds 2
        }
    }
}

function Get-BackupRootPath {
    param(
        [Parameter(Mandatory)]
        [string]$TargetCodexPath
    )

    return Join-Path $TargetCodexPath 'sync_codex-home-config_backup'
}

function Get-BackupSessionPath {
    param(
        [Parameter(Mandatory)]
        [string]$TargetCodexPath
    )

    if ([string]::IsNullOrWhiteSpace($backupState.SessionPath)) {
        $backupRootPath = Get-BackupRootPath -TargetCodexPath $TargetCodexPath
        $backupState.SessionPath = Join-Path $backupRootPath $timestamp
        $suffix = 0
        while (Test-Path -LiteralPath $backupState.SessionPath) {
            $suffix++
            $backupState.SessionPath = Join-Path $backupRootPath ('{0}_{1:D6}' -f $timestamp, $suffix)
        }
        $null = New-Item -ItemType Directory -Path $backupState.SessionPath
    }

    return $backupState.SessionPath
}

function Backup-ExistingPath {
    param(
        [Parameter(Mandatory)]
        [string]$SourcePath,

        [Parameter(Mandatory)]
        [string]$RelativeBackupPath,

        [Parameter(Mandatory)]
        [string]$TargetCodexPath,

        [switch]$Recurse
    )

    $backupPath = Join-Path (Get-BackupSessionPath -TargetCodexPath $TargetCodexPath) $RelativeBackupPath
    $backupParentPath = Split-Path -Parent $backupPath
    if (-not [string]::IsNullOrWhiteSpace($backupParentPath)) {
        $null = New-Item -ItemType Directory -Path $backupParentPath -Force
    }

    if ($Recurse) {
        Copy-Item -LiteralPath $SourcePath -Destination $backupPath -Recurse -Force
    }
    else {
        Copy-Item -LiteralPath $SourcePath -Destination $backupPath -Force
    }

    return $backupPath
}

function Backup-CurrentSnapshot {
    param(
        [Parameter(Mandatory)]
        [string[]]$SelectedComponents,

        [Parameter(Mandatory)]
        [string]$TargetCodexPath
    )

    $currentSnapshot = Get-SnapshotInfo -RootPath $TargetCodexPath -Name 'current'
    $componentSelection = Get-ComponentSelection -SelectedComponents $SelectedComponents

    foreach ($fileInfo in @(
            @{ Name = 'config.toml'; SourcePath = $currentSnapshot.ConfigPath; RelativeBackupPath = 'config.toml'; Component = 'Config' },
            @{ Name = 'AGENTS.md'; SourcePath = $currentSnapshot.AgentsPath; RelativeBackupPath = 'AGENTS.md'; Component = 'AgentFile' },
            @{ Name = 'models.local.json'; SourcePath = $currentSnapshot.ModelsLocalFilePath; RelativeBackupPath = 'models.local.json'; Component = 'ModelsLocalFile' }
        )) {
        if (-not $componentSelection[$fileInfo.Component]) {
            continue
        }

        if (Test-Path -LiteralPath $fileInfo.SourcePath -PathType Leaf) {
            $null = Backup-ExistingPath -SourcePath $fileInfo.SourcePath -RelativeBackupPath $fileInfo.RelativeBackupPath -TargetCodexPath $TargetCodexPath
        }
    }

    if ($componentSelection.AgentFolder -and (Test-Path -LiteralPath $currentSnapshot.AgentDirectoryPath -PathType Container)) {
        $null = Backup-ExistingPath -SourcePath $currentSnapshot.AgentDirectoryPath -RelativeBackupPath 'agents' -TargetCodexPath $TargetCodexPath -Recurse
    }

    if ($componentSelection.Skill -and (Test-Path -LiteralPath $currentSnapshot.SkillDirectoryPath -PathType Container)) {
        $null = Backup-ExistingPath -SourcePath $currentSnapshot.SkillDirectoryPath -RelativeBackupPath 'skills\jiangxiaoxu' -TargetCodexPath $TargetCodexPath -Recurse
    }
}

function Get-ConfigTextNewLine {
    param(
        [Parameter(Mandatory)]
        [AllowEmptyString()]
        [string]$Content
    )

    if ($Content.Contains("`r`n")) {
        return "`r`n"
    }

    if ($Content.Contains("`n")) {
        return "`n"
    }

    if ($Content.Contains("`r")) {
        return "`r"
    }

    return [Environment]::NewLine
}

function Get-ConfigTextLineRecord {
    param(
        [Parameter(Mandatory)]
        [AllowEmptyString()]
        [string]$Content
    )

    $lines = [System.Collections.Generic.List[string]]::new()
    $lineMatches = [regex]::Matches($Content, "[^\r\n]*(?:\r\n|\n|\r|$)")
    foreach ($match in $lineMatches) {
        if ($match.Length -eq 0 -and $match.Index -eq $Content.Length) {
            continue
        }

        $lines.Add($match.Value)
    }

    return @($lines)
}

function Get-TomlSectionName {
    param(
        [Parameter(Mandatory)]
        [string]$Line
    )

    $trimmedLine = $Line.TrimEnd("`r", "`n")
    $match = [regex]::Match(
        $trimmedLine,
        '^\s*\[(?<array>\[)?\s*(?<name>(?:[A-Za-z0-9_-]+|"[^"\r\n]*"|''[^''\r\n]*'')(?:\s*\.\s*(?:[A-Za-z0-9_-]+|"[^"\r\n]*"|''[^''\r\n]*''))*)\s*\](?(array)\])\s*(?:#.*)?$'
    )
    if (-not $match.Success) {
        return $null
    }

    return $match.Groups['name'].Value
}

function Test-ProjectsTomlSection {
    param(
        [Parameter(Mandatory)]
        [string]$SectionName
    )

    return [regex]::IsMatch($SectionName, '^projects(?:\s*$|\s*\.)')
}

function Split-ConfigTomlContent {
    param(
        [Parameter(Mandatory)]
        [AllowEmptyString()]
        [string]$Content
    )

    $sharedBlocks = [System.Collections.Generic.List[string]]::new()
    $localOnlyBlocks = [System.Collections.Generic.List[string]]::new()
    $currentBlockLines = [System.Collections.Generic.List[string]]::new()
    $currentBlockIsLocalOnly = $false

    foreach ($line in @(Get-ConfigTextLineRecord -Content $Content)) {
        $sectionName = Get-TomlSectionName -Line $line
        if ($null -ne $sectionName) {
            if ($currentBlockLines.Count -gt 0) {
                $currentBlockContent = [string]::Concat($currentBlockLines.ToArray())
                if ($currentBlockIsLocalOnly) {
                    $localOnlyBlocks.Add($currentBlockContent)
                }
                else {
                    $sharedBlocks.Add($currentBlockContent)
                }

                $currentBlockLines.Clear()
            }

            $currentBlockIsLocalOnly = Test-ProjectsTomlSection -SectionName $sectionName
        }

        $currentBlockLines.Add($line)
    }

    if ($currentBlockLines.Count -gt 0) {
        $currentBlockContent = [string]::Concat($currentBlockLines.ToArray())
        if ($currentBlockIsLocalOnly) {
            $localOnlyBlocks.Add($currentBlockContent)
        }
        else {
            $sharedBlocks.Add($currentBlockContent)
        }
    }

    return [pscustomobject]@{
        NewLine          = Get-ConfigTextNewLine -Content $Content
        SharedContent    = [string]::Concat($sharedBlocks.ToArray())
        LocalOnlyContent = [string]::Concat($localOnlyBlocks.ToArray())
    }
}

function Join-ConfigTomlContent {
    param(
        [Parameter()]
        [AllowEmptyString()]
        [string]$SharedContent = '',

        [Parameter()]
        [AllowEmptyString()]
        [string]$LocalOnlyContent = '',

        [Parameter(Mandatory)]
        [string]$NewLine
    )

    $segments = [System.Collections.Generic.List[string]]::new()
    foreach ($segment in @($SharedContent, $LocalOnlyContent)) {
        if ([string]::IsNullOrWhiteSpace($segment)) {
            continue
        }

        $segments.Add($segment.TrimEnd("`r", "`n"))
    }

    if ($segments.Count -eq 0) {
        return ''
    }

    return ([string]::Join($NewLine + $NewLine, $segments.ToArray()) + $NewLine)
}

function Write-Utf8File {
    param(
        [Parameter(Mandatory)]
        [string]$Path,

        [Parameter(Mandatory)]
        [AllowEmptyString()]
        [string]$Content
    )

    if (Test-Path -LiteralPath $Path -PathType Container) {
        throw "Expected file path but found a directory: $Path"
    }

    $parentPath = Split-Path -Parent $Path
    if (-not [string]::IsNullOrWhiteSpace($parentPath)) {
        $null = New-Item -ItemType Directory -Path $parentPath -Force
    }

    $utf8Encoding = New-Object System.Text.UTF8Encoding -ArgumentList $false
    [System.IO.File]::WriteAllText($Path, $Content, $utf8Encoding)
}

function ConvertTo-LfLineEnding {
    param(
        [Parameter(Mandatory)]
        [string]$Path
    )

    $textExtensions = New-Object 'System.Collections.Generic.HashSet[string]' -ArgumentList @(
        [string[]]@(
            '.cfg', '.cjs', '.conf', '.cs', '.css', '.fs', '.fsx', '.go', '.htm', '.html',
            '.ini', '.java', '.js', '.json', '.jsx', '.kt', '.kts', '.md', '.mjs', '.properties',
            '.ps1', '.psd1', '.psm1', '.py', '.rs', '.scss', '.sh', '.sql', '.toml', '.ts',
            '.tsx', '.txt', '.xml', '.yaml', '.yml'
        ),
        [System.StringComparer]::OrdinalIgnoreCase
    )

    if (Test-Path -LiteralPath $Path -PathType Container) {
        $files = @(Get-ChildItem -LiteralPath $Path -File -Recurse -Force)
    }
    elseif (Test-Path -LiteralPath $Path -PathType Leaf) {
        $files = @((Get-Item -LiteralPath $Path -Force))
    }
    else {
        throw "Path to normalize was not found: $Path"
    }

    foreach ($file in $files) {
        if (-not $textExtensions.Contains($file.Extension)) {
            continue
        }

        $content = [System.IO.File]::ReadAllBytes($file.FullName)
        if (($content.Length -lt 2) -or $content.Contains([byte]0)) {
            continue
        }

        try {
            $strictUtf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false, $true
            [void]$strictUtf8.GetString($content)
        }
        catch [System.Text.DecoderFallbackException] {
            continue
        }

        $normalized = New-Object System.IO.MemoryStream -ArgumentList $content.Length
        try {
            $changed = $false
            for ($index = 0; $index -lt $content.Length; $index++) {
                if ($content[$index] -eq 13) {
                    $changed = $true
                    if (($index + 1 -lt $content.Length) -and ($content[$index + 1] -eq 10)) {
                        continue
                    }

                    $normalized.WriteByte(10)
                    continue
                }

                $normalized.WriteByte($content[$index])
            }

            if ($changed) {
                [System.IO.File]::WriteAllBytes($file.FullName, $normalized.ToArray())
            }
        }
        finally {
            $normalized.Dispose()
        }
    }
}

function Install-ConfigFile {
    param(
        [Parameter(Mandatory)]
        [string]$SourcePath,

        [Parameter(Mandatory)]
        [string]$DestinationPath,

        [string]$ModelCatalogJsonPath
    )

    if (Test-Path -LiteralPath $DestinationPath -PathType Container) {
        throw "Expected file path but found a directory: $DestinationPath"
    }

    $mergeArguments = @{
        source = $SourcePath
        target = $DestinationPath
        output = $DestinationPath
    }
    if ($ModelCatalogJsonPath) {
        $mergeArguments['model-catalog-json'] = $ModelCatalogJsonPath
    }
    if ($Slim) {
        $mergeArguments['slim'] = '1'
    }
    Invoke-ConfigTomlTool -Command 'merge-install' -Arguments $mergeArguments
}

function Get-ExtractedRepositoryPath {
    param(
        [Parameter(Mandatory)]
        [string]$ExtractPath
    )

    $directories = @(Get-ChildItem -LiteralPath $ExtractPath -Directory)
    if ($directories.Count -ne 1) {
        throw "Expected exactly one extracted repository directory under '$ExtractPath'."
    }

    return $directories[0].FullName
}

function Get-SnapshotInfo {
    param(
        [Parameter(Mandatory)]
        [string]$RootPath,

        [Parameter(Mandatory)]
        [string]$Name
    )

    return [pscustomobject]@{
        Name               = $Name
        RootPath           = $RootPath
        ConfigPath         = (Join-Path $RootPath 'config.toml')
        AgentsPath         = (Join-Path $RootPath 'AGENTS.md')
        AgentDirectoryPath = (Join-Path $RootPath 'agents')
        ModelsLocalFilePath = (Join-Path $RootPath 'models.local.json')
        SkillDirectoryPath = (Join-Path $RootPath 'skills\jiangxiaoxu')
    }
}

function Test-SnapshotInfo {
    param(
        [Parameter(Mandatory)]
        [pscustomobject]$SnapshotInfo,

        [Parameter()]
        [string[]]$SelectedComponents = @('Config', 'AgentFile', 'AgentFolder', 'ModelsLocalFile', 'Skill')
    )

    $missingItems = [System.Collections.Generic.List[string]]::new()
    $componentSelection = Get-ComponentSelection -SelectedComponents $SelectedComponents

    if ($componentSelection.Config -and -not (Test-Path -LiteralPath $SnapshotInfo.ConfigPath -PathType Leaf)) {
        $missingItems.Add('config.toml')
    }

    foreach ($name in @('config-thread-memory.toml', 'config-multi-agent.toml')) {
        if ($componentSelection.Config -and -not (Test-Path -LiteralPath (Join-Path $SnapshotInfo.RootPath $name) -PathType Leaf)) {
            $missingItems.Add($name)
        }
    }

    foreach ($name in @('AGENTS.md', 'AGENTS-multi-agent.md')) {
        if ($componentSelection.AgentFile -and -not (Test-Path -LiteralPath (Join-Path $SnapshotInfo.RootPath $name) -PathType Leaf)) {
            $missingItems.Add($name)
        }
    }

    if ($componentSelection.AgentFolder -and -not (Test-Path -LiteralPath $SnapshotInfo.AgentDirectoryPath -PathType Container)) {
        $missingItems.Add('agents')
    }

    return [pscustomobject]@{
        SnapshotInfo = $SnapshotInfo
        IsValid      = ($missingItems.Count -eq 0)
        MissingItems = @($missingItems)
    }
}

function Assert-SnapshotInfo {
    param(
        [Parameter(Mandatory)]
        [pscustomobject]$SnapshotInfo,

        [Parameter(Mandatory)]
        [string]$SnapshotLabel,

        [Parameter()]
        [string[]]$SelectedComponents = @('Config', 'AgentFile', 'AgentFolder', 'ModelsLocalFile', 'Skill')
    )

    $validationResult = Test-SnapshotInfo -SnapshotInfo $SnapshotInfo -SelectedComponents $SelectedComponents
    if (-not $validationResult.IsValid) {
        $missingText = $validationResult.MissingItems -join ', '
        throw "$SnapshotLabel is incomplete. Missing: $missingText"
    }
}

function Get-BackupVersionDirectory {
    param(
        [Parameter(Mandatory)]
        [string]$TargetCodexPath
    )

    $backupRootPath = Get-BackupRootPath -TargetCodexPath $TargetCodexPath
    if (-not (Test-Path -LiteralPath $backupRootPath -PathType Container)) {
        return @()
    }

    return @(Get-ChildItem -LiteralPath $backupRootPath -Directory | Where-Object {
            $_.Name -match '^\d{8}_\d{6}(?:_\d{6})?$'
        } | Sort-Object Name -Descending)
}

function Install-Snapshot {
    param(
        [Parameter(Mandatory)]
        [pscustomobject]$SnapshotInfo,

        [Parameter(Mandatory)]
        [string]$TargetCodexPath,

        [Parameter()]
        [string[]]$SelectedComponents = @('Config', 'AgentFile', 'AgentFolder', 'ModelsLocalFile', 'Skill'),

        [string]$ModelCatalogTargetPath,

        [switch]$CreateBackup
    )

    $null = New-Item -ItemType Directory -Path $TargetCodexPath -Force
    $installModels = -not $Slim -and (Test-Path -LiteralPath $SnapshotInfo.ModelsLocalFilePath -PathType Leaf)
    $hasTargetModels = Test-Path -LiteralPath (Join-Path $TargetCodexPath 'models.local.json') -PathType Leaf
    $effectiveSelectedComponents = @(
        $SelectedComponents | Where-Object {
            $_ -ne 'ModelsLocalFile' -or $installModels -or ($Slim -and $hasTargetModels)
        }
    )
    $componentSelection = Get-ComponentSelection -SelectedComponents $effectiveSelectedComponents
    if (-not $ModelCatalogTargetPath) {
        $ModelCatalogTargetPath = $TargetCodexPath
    }
    $modelCatalogJsonPath = $null
    if ($installModels -or (-not $Slim -and $hasTargetModels)) {
        $modelCatalogJsonPath = Join-Path ([System.IO.Path]::GetFullPath($ModelCatalogTargetPath)) 'models.local.json'
    }

    if ($CreateBackup -and $effectiveSelectedComponents.Count -gt 0) {
        Backup-CurrentSnapshot -SelectedComponents $effectiveSelectedComponents -TargetCodexPath $TargetCodexPath
        if (-not [string]::IsNullOrWhiteSpace($backupState.SessionPath)) {
            Write-Output "Backup: $($backupState.SessionPath)"
        }
    }

    $installedPaths = @()
    $removedPaths = @()
    foreach ($fileInfo in @(
            @{ Name = 'config.toml'; SourcePath = $SnapshotInfo.ConfigPath; Component = 'Config' },
            @{ Name = 'AGENTS.md'; SourcePath = $SnapshotInfo.AgentsPath; Component = 'AgentFile' },
            @{ Name = 'models.local.json'; SourcePath = $SnapshotInfo.ModelsLocalFilePath; Component = 'ModelsLocalFile' }
        )) {
        if (-not $componentSelection[$fileInfo.Component]) {
            continue
        }

        $destinationPath = Join-Path $TargetCodexPath $fileInfo.Name
        if (Test-Path -LiteralPath $destinationPath -PathType Container) {
            throw "Expected file path but found a directory: $destinationPath"
        }

        if ($fileInfo.Component -eq 'Config') {
            Install-ConfigFile -SourcePath $fileInfo.SourcePath -DestinationPath $destinationPath -ModelCatalogJsonPath $modelCatalogJsonPath
        }
        elseif ($fileInfo.Component -eq 'ModelsLocalFile') {
            if ($Slim) {
                [IO.File]::Delete($destinationPath)
                $removedPaths += $fileInfo.Name
                continue
            }
            Copy-Item -LiteralPath $fileInfo.SourcePath -Destination $destinationPath -Force
        }
        else {
            $instructions = [IO.File]::ReadAllText($fileInfo.SourcePath).Replace("`r`n", "`n")
            if (-not $Slim) {
                $fragmentPath = Join-Path $SnapshotInfo.RootPath 'AGENTS-multi-agent.md'
                $section = [IO.File]::ReadAllText($fragmentPath).Replace("`r`n", "`n").TrimEnd()
                if ($section) {
                    $board = [regex]::Match($instructions, '(?m)^## Board 协作[ \t]*$')
                    if ($board.Success) {
                        $instructions = $instructions.Insert($board.Index, "$section`n`n")
                    }
                    else {
                        $instructions = (($instructions.TrimEnd(), $section) -ne '' -join "`n`n") + "`n"
                    }
                }
            }
            [IO.File]::WriteAllText($destinationPath, $instructions)
        }

        $installedPaths += $fileInfo.Name
    }

    if ($componentSelection.AgentFolder) {
        $targetAgentDirectoryPath = Join-Path $TargetCodexPath 'agents'
        if (Test-Path -LiteralPath $targetAgentDirectoryPath -PathType Leaf) {
            throw "Expected directory path but found a file: $targetAgentDirectoryPath"
        }

        if ($Slim) {
            foreach ($agent in Get-ChildItem -LiteralPath $SnapshotInfo.AgentDirectoryPath -File -Recurse -Force) {
                $relativePath = [IO.Path]::GetRelativePath($SnapshotInfo.AgentDirectoryPath, $agent.FullName)
                $targetAgent = Join-Path $targetAgentDirectoryPath $relativePath
                if (Test-Path -LiteralPath $targetAgent -PathType Leaf) {
                    [IO.File]::Delete($targetAgent)
                    $removedPaths += "agents/$relativePath"
                }
            }
        }
        else {
            if (Test-Path -LiteralPath $targetAgentDirectoryPath -PathType Container) {
                Remove-Item -LiteralPath $targetAgentDirectoryPath -Recurse -Force
            }
            Copy-Item -LiteralPath $SnapshotInfo.AgentDirectoryPath -Destination $TargetCodexPath -Recurse -Force
            ConvertTo-LfLineEnding -Path $targetAgentDirectoryPath
            $installedPaths += 'agents/'
        }
    }

    if ($componentSelection.Skill) {
        $targetSkillDirectoryPath = Join-Path $TargetCodexPath 'skills\jiangxiaoxu'
        $skillExists = Test-Path -LiteralPath $targetSkillDirectoryPath -PathType Container
        Sync-SkillDirectory -SourcePath $SnapshotInfo.SkillDirectoryPath -DestinationPath $targetSkillDirectoryPath
        if (Test-Path -LiteralPath $targetSkillDirectoryPath -PathType Container) {
            ConvertTo-LfLineEnding -Path $targetSkillDirectoryPath
            $installedPaths += 'skills/jiangxiaoxu/'
        }
        elseif ($skillExists) {
            $removedPaths += 'skills/jiangxiaoxu/'
        }
    }

    if (-not $DryRun) {
        if ($installedPaths.Count -gt 0) {
            Write-Output "Installed: $($installedPaths -join ', ')"
        }
        if ($removedPaths.Count -gt 0) {
            Write-Output "Removed: $($removedPaths -join ', ')"
        }
    }
}

function Sync-SkillDirectory {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory)]
        [string]$SourcePath,

        [Parameter(Mandatory)]
        [string]$DestinationPath
    )

    if (Test-Path -LiteralPath $SourcePath -PathType Leaf) {
        throw "Expected directory path but found a file: $SourcePath"
    }

    if (Test-Path -LiteralPath $SourcePath -PathType Container) {
        if (Test-Path -LiteralPath $DestinationPath -PathType Leaf) {
            throw "Expected directory path but found a file: $DestinationPath"
        }

        if (Test-Path -LiteralPath $DestinationPath -PathType Container) {
            Remove-Item -LiteralPath $DestinationPath -Recurse -Force
        }

        $destinationParentPath = Split-Path -Path $DestinationPath -Parent
        $null = New-Item -ItemType Directory -Path $destinationParentPath -Force
        Copy-Item -LiteralPath $SourcePath -Destination $destinationParentPath -Recurse -Force
        return
    }

    if (Test-Path -LiteralPath $DestinationPath -PathType Container) {
        if (-not $PSCmdlet.ShouldProcess($DestinationPath, 'Remove skill directory')) {
            return
        }

        Remove-Item -LiteralPath $DestinationPath -Recurse -Force
        $destinationParentPath = Split-Path -Path $DestinationPath -Parent
        if (-not (Test-Path -LiteralPath $destinationParentPath -PathType Container)) {
            return
        }

        $remainingEntries = @(Get-ChildItem -LiteralPath $destinationParentPath -Force)
        if (($remainingEntries.Count -eq 0) -and $PSCmdlet.ShouldProcess($destinationParentPath, 'Remove empty skills directory')) {
            Remove-Item -LiteralPath $destinationParentPath -Force
        }
    }
}

function Move-DirectoryToRecycleBin {
    param(
        [Parameter(Mandatory)]
        [string]$DirectoryPath
    )

    Add-Type -AssemblyName Microsoft.VisualBasic
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory(
        $DirectoryPath,
        [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,
        [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin
    )
}

function Remove-OldBackupVersion {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory)]
        [string]$TargetCodexPath
    )

    $backupDirectories = @(Get-BackupVersionDirectory -TargetCodexPath $TargetCodexPath)
    if ($backupDirectories.Count -le $maxBackupVersions) {
        return
    }

    $directoriesToRemove = @($backupDirectories | Sort-Object Name | Select-Object -First ($backupDirectories.Count - $maxBackupVersions))
    $recycledCount = 0
    $deletedCount = 0
    foreach ($directory in $directoriesToRemove) {
        if ($PSCmdlet.ShouldProcess($directory.FullName, 'Remove old backup version')) {
            try {
                Move-DirectoryToRecycleBin -DirectoryPath $directory.FullName
                $recycledCount++
            }
            catch {
                Write-Warning "Failed to move old backup version to Recycle Bin: $($directory.FullName). Falling back to permanent deletion."
                Remove-Item -LiteralPath $directory.FullName -Recurse -Force
                $deletedCount++
            }
        }
    }
    if (($recycledCount + $deletedCount) -gt 0) {
        Write-Output "Old backups: $recycledCount recycled, $deletedCount deleted."
    }
}

function Copy-DryRunManagedTargetContents {
    param(
        [Parameter(Mandatory)]
        [string]$SourcePath,

        [Parameter(Mandatory)]
        [string]$DestinationPath
    )

    $null = New-Item -ItemType Directory -Path $DestinationPath -Force
    if (-not (Test-Path -LiteralPath $SourcePath -PathType Container)) {
        return
    }

    foreach ($relativePath in @(
            'config.toml',
            'AGENTS.md',
            'models.local.json',
            'agents',
            'skills\jiangxiaoxu'
        )) {
        $sourceItemPath = Join-Path $SourcePath $relativePath
        if (-not (Test-Path -LiteralPath $sourceItemPath)) {
            continue
        }

        $destinationItemPath = Join-Path $DestinationPath $relativePath
        $destinationParentPath = Split-Path -Path $destinationItemPath -Parent
        $null = New-Item -ItemType Directory -Path $destinationParentPath -Force
        Copy-Item -LiteralPath $sourceItemPath -Destination $destinationItemPath -Recurse -Force
    }
}

function Get-DryRunRelativePath {
    param(
        [Parameter(Mandatory)]
        [string]$RootPath,

        [Parameter(Mandatory)]
        [string]$ItemPath
    )

    $rootFullPath = [System.IO.Path]::GetFullPath($RootPath).TrimEnd([char[]]@('\', '/'))
    $itemFullPath = [System.IO.Path]::GetFullPath($ItemPath)
    $relativePath = $itemFullPath.Substring($rootFullPath.Length).TrimStart([char[]]@('\', '/'))
    return $relativePath.Replace('\', '/')
}

function Add-DryRunTreeEntries {
    param(
        [Parameter(Mandatory)]
        [string]$RootPath,

        [Parameter(Mandatory)]
        [hashtable]$Entries
    )

    if (-not (Test-Path -LiteralPath $RootPath -PathType Container)) {
        return
    }

    foreach ($item in @(Get-ChildItem -LiteralPath $RootPath -Force -Recurse)) {
        $relativePath = Get-DryRunRelativePath -RootPath $RootPath -ItemPath $item.FullName
        $Entries[$relativePath] = $item
    }
}

function Test-DryRunFileContentEqual {
    param(
        [Parameter(Mandatory)]
        [string]$BeforePath,

        [Parameter(Mandatory)]
        [string]$AfterPath
    )

    $beforeFile = Get-Item -LiteralPath $BeforePath -Force
    $afterFile = Get-Item -LiteralPath $AfterPath -Force
    if ($beforeFile.Length -ne $afterFile.Length) {
        return $false
    }

    $beforeBytes = [System.IO.File]::ReadAllBytes($BeforePath)
    $afterBytes = [System.IO.File]::ReadAllBytes($AfterPath)
    for ($index = 0; $index -lt $beforeBytes.Length; $index++) {
        if ($beforeBytes[$index] -ne $afterBytes[$index]) {
            return $false
        }
    }

    return $true
}

function Get-DryRunTextFileContent {
    param(
        [Parameter(Mandatory)]
        [string]$Path
    )

    $content = [System.IO.File]::ReadAllBytes($Path)
    if ($content.Contains([byte]0)) {
        return [pscustomobject]@{
            IsText = $false
            Lines  = @()
        }
    }

    try {
        $strictUtf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false, $true
        $text = $strictUtf8.GetString($content)
    }
    catch [System.Text.DecoderFallbackException] {
        return [pscustomobject]@{
            IsText = $false
            Lines  = @()
        }
    }

    return [pscustomobject]@{
        IsText = $true
        Lines  = @([regex]::Split($text, "`r`n|`n|`r"))
    }
}

function Write-DryRunFallbackFileDiff {
    param(
        [Parameter(Mandatory)]
        [string]$RelativePath,

        [string]$BeforePath,

        [string]$AfterPath
    )

    $beforeText = if ([string]::IsNullOrWhiteSpace($BeforePath)) { $null } else { Get-DryRunTextFileContent -Path $BeforePath }
    $afterText = if ([string]::IsNullOrWhiteSpace($AfterPath)) { $null } else { Get-DryRunTextFileContent -Path $AfterPath }
    if (($null -ne $beforeText -and -not $beforeText.IsText) -or ($null -ne $afterText -and -not $afterText.IsText)) {
        Write-Output "Binary files differ: $RelativePath"
        return
    }

    Write-Output "--- target/$RelativePath"
    Write-Output "+++ would-install/$RelativePath"
    if ($null -eq $beforeText) {
        foreach ($line in $afterText.Lines) {
            Write-Output "+ $line"
        }

        return
    }

    if ($null -eq $afterText) {
        foreach ($line in $beforeText.Lines) {
            Write-Output "- $line"
        }

        return
    }

    foreach ($difference in @(Compare-Object -ReferenceObject $beforeText.Lines -DifferenceObject $afterText.Lines)) {
        if ($difference.SideIndicator -eq '<=') {
            Write-Output "- $($difference.InputObject)"
        }
        else {
            Write-Output "+ $($difference.InputObject)"
        }
    }
}

function Write-DryRunFallbackDiff {
    param(
        [Parameter(Mandatory)]
        [string]$BeforePath,

        [Parameter(Mandatory)]
        [string]$AfterPath,

        [switch]$HasSummarizedDifferences
    )

    $beforeEntries = @{}
    $afterEntries = @{}
    Add-DryRunTreeEntries -RootPath $BeforePath -Entries $beforeEntries
    Add-DryRunTreeEntries -RootPath $AfterPath -Entries $afterEntries
    $allPaths = @($beforeEntries.Keys + $afterEntries.Keys | Sort-Object -Unique)
    $hasDifferences = $HasSummarizedDifferences

    foreach ($relativePath in $allPaths) {
        $hasBefore = $beforeEntries.ContainsKey($relativePath)
        $hasAfter = $afterEntries.ContainsKey($relativePath)
        if (-not $hasBefore) {
            $hasDifferences = $true
            if ($afterEntries[$relativePath].PSIsContainer) {
                Write-Output "Added directory: $relativePath"
            }
            else {
                Write-DryRunFallbackFileDiff -RelativePath $relativePath -AfterPath $afterEntries[$relativePath].FullName
            }

            continue
        }

        if (-not $hasAfter) {
            $hasDifferences = $true
            if ($beforeEntries[$relativePath].PSIsContainer) {
                Write-Output "Removed directory: $relativePath"
            }
            else {
                Write-DryRunFallbackFileDiff -RelativePath $relativePath -BeforePath $beforeEntries[$relativePath].FullName
            }

            continue
        }

        if ($beforeEntries[$relativePath].PSIsContainer -ne $afterEntries[$relativePath].PSIsContainer) {
            $hasDifferences = $true
            Write-Output "Changed entry type: $relativePath"
            continue
        }

        if ($beforeEntries[$relativePath].PSIsContainer -or (Test-DryRunFileContentEqual -BeforePath $beforeEntries[$relativePath].FullName -AfterPath $afterEntries[$relativePath].FullName)) {
            continue
        }

        $hasDifferences = $true
        Write-DryRunFallbackFileDiff -RelativePath $relativePath -BeforePath $beforeEntries[$relativePath].FullName -AfterPath $afterEntries[$relativePath].FullName
    }

    if (-not $hasDifferences) {
        Write-Output 'No differences would be applied.'
    }
}

function Write-DryRunDiff {
    param(
        [Parameter(Mandatory)]
        [string]$BeforePath,

        [Parameter(Mandatory)]
        [string]$AfterPath,

        [string[]]$SummarizedDifferences = @()
    )

    Write-Output $SummarizedDifferences
    $summarizedDifferenceCount = if ($null -eq $SummarizedDifferences) { 0 } else { @($SummarizedDifferences).Count }

    $gitExecutable = Get-GitExecutable
    if (-not [string]::IsNullOrWhiteSpace($gitExecutable)) {
        $beforeParentPath = Split-Path -Parent $BeforePath
        $afterParentPath = Split-Path -Parent $AfterPath
        if ($beforeParentPath.Equals($afterParentPath, [System.StringComparison]::OrdinalIgnoreCase)) {
            $gitDiffArguments = @(
                '-C',
                $beforeParentPath,
                'diff',
                '--no-index',
                '--no-ext-diff',
                '--no-prefix',
                '--unified=0',
                '--',
                (Split-Path -Leaf $BeforePath),
                (Split-Path -Leaf $AfterPath)
            )
        }
        else {
            $gitDiffArguments = @(
                'diff',
                '--no-index',
                '--no-ext-diff',
                '--no-prefix',
                '--unified=0',
                '--',
                $BeforePath,
                $AfterPath
            )
        }

        $diffOutput = @(& $gitExecutable @gitDiffArguments 2>&1)
        $diffExitCode = $LASTEXITCODE
        if ($diffExitCode -eq 0) {
            if ($summarizedDifferenceCount -eq 0) {
                Write-Output 'No differences would be applied.'
            }
            return
        }

        if ($diffExitCode -eq 1) {
            Write-Output $diffOutput
            return
        }

        Write-Warning "git diff --no-index failed with exit code $diffExitCode. Falling back to a PowerShell diff."
    }
    else {
        Write-StageMessage 'Git is unavailable; using the PowerShell dry-run diff fallback.'
    }

    Write-DryRunFallbackDiff -BeforePath $BeforePath -AfterPath $AfterPath -HasSummarizedDifferences:($summarizedDifferenceCount -gt 0)
}

function Invoke-DryRunInstallation {
    param(
        [Parameter(Mandatory)]
        [pscustomobject]$SnapshotInfo,

        [Parameter(Mandatory)]
        [string[]]$SelectedComponents,

        [Parameter(Mandatory)]
        [string]$TargetCodexPath
    )

    $dryRunTempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("codex-home-config-dry-run-" + [guid]::NewGuid().ToString('N'))
    $beforePath = Join-Path $dryRunTempRoot 'target'
    $baselinePath = Join-Path $dryRunTempRoot 'would-install'

    try {
        Copy-DryRunManagedTargetContents -SourcePath $TargetCodexPath -DestinationPath $beforePath
        Copy-DryRunManagedTargetContents -SourcePath $beforePath -DestinationPath $baselinePath
        Install-Snapshot -SnapshotInfo $SnapshotInfo -TargetCodexPath $baselinePath -SelectedComponents $SelectedComponents -ModelCatalogTargetPath $TargetCodexPath

        $beforeModelsLocalPath = Join-Path $beforePath 'models.local.json'
        $baselineModelsLocalPath = Join-Path $baselinePath 'models.local.json'
        $beforeModelsLocalExists = Test-Path -LiteralPath $beforeModelsLocalPath -PathType Leaf
        $baselineModelsLocalExists = Test-Path -LiteralPath $baselineModelsLocalPath -PathType Leaf
        $modelsLocalDiffers = $beforeModelsLocalExists -ne $baselineModelsLocalExists
        if ($beforeModelsLocalExists -and $baselineModelsLocalExists) {
            $beforeModelsLocalHash = (Get-FileHash -LiteralPath $beforeModelsLocalPath -Algorithm SHA256).Hash
            $baselineModelsLocalHash = (Get-FileHash -LiteralPath $baselineModelsLocalPath -Algorithm SHA256).Hash
            $modelsLocalDiffers = -not $beforeModelsLocalHash.Equals($baselineModelsLocalHash, [System.StringComparison]::OrdinalIgnoreCase)
        }

        if ($beforeModelsLocalExists) {
            [System.IO.File]::Delete($beforeModelsLocalPath)
        }
        if ($baselineModelsLocalExists) {
            [System.IO.File]::Delete($baselineModelsLocalPath)
        }

        [string[]]$summarizedDifferences = @()
        if ($modelsLocalDiffers) {
            $summarizedDifferences = @('models.local.json: differs')
        }
        Write-DryRunDiff -BeforePath $beforePath -AfterPath $baselinePath -SummarizedDifferences $summarizedDifferences
    }
    finally {
        if (Test-Path -LiteralPath $dryRunTempRoot -PathType Container) {
            Remove-Item -LiteralPath $dryRunTempRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

function Invoke-UpdateAction {
    param(
        [switch]$DryRun,

        [Parameter(Mandatory)]
        [string]$TargetCodexPath
    )

    $defaultComponents = @('Config', 'AgentFile', 'AgentFolder', 'ModelsLocalFile', 'Skill')
    if (-not $DryRun) {
        Show-InstallCommitInfo
    }
    $repositoryPath = Get-RepositorySupportRoot
    $managedPath = Join-Path $repositoryPath 'managed'
    $snapshotInfo = Get-SnapshotInfo -RootPath $managedPath -Name 'repository'
    Assert-SnapshotInfo -SnapshotInfo $snapshotInfo -SnapshotLabel 'Repository snapshot' -SelectedComponents $defaultComponents
    if ($DryRun) {
        Write-StageMessage 'Dry run enabled; simulating the default installation in a temporary directory.'
        Invoke-DryRunInstallation -SnapshotInfo $snapshotInfo -SelectedComponents $defaultComponents -TargetCodexPath $TargetCodexPath
        return
    }

    Write-Output "Target: $([System.IO.Path]::GetFullPath($TargetCodexPath))"
    Install-Snapshot -SnapshotInfo $snapshotInfo -TargetCodexPath $TargetCodexPath -SelectedComponents $defaultComponents -CreateBackup
    Remove-OldBackupVersion -TargetCodexPath $TargetCodexPath
}

try {
    if ($Interactive) {
        Write-Host '1. 完整版 - 替换 agents/ 目录, 安装子代理调度和本地模型目录覆盖'
        Write-Host '2. 精简版 - 移除 agents/ 中的同名文件, 子代理调度覆盖, model_catalog_json 和 models.local.json'
        do {
            $choice = Read-Host '请选择安装版本 (1/2, 直接回车取消)'
            if ([string]::IsNullOrWhiteSpace($choice)) {
                return
            }
            $choice = $choice.Trim()
        } until ($choice -in '1', '2')
        $Slim = $choice -eq '2'
    }

    Ensure-PowerShellExecutionPolicy
    if (Test-Path -LiteralPath $TargetCodexPath -PathType Leaf) {
        throw "Target path '$TargetCodexPath' points to a file."
    }

    $localRepositoryRoot = Get-LocalRepositoryRoot
    if ($DryRun -and -not [string]::IsNullOrWhiteSpace($localRepositoryRoot)) {
        Write-StageMessage 'Dry run enabled; skipping local repository pull to avoid changing repository state.'
    }
    elseif (-not $SkipRepositoryPull -and -not [string]::IsNullOrWhiteSpace($localRepositoryRoot)) {
        Invoke-LocalRepositoryPull -RepositoryPath $localRepositoryRoot -TargetCodexPath $TargetCodexPath -DryRun:$DryRun
        if ($runtimeState.RelaunchedInstaller) {
            return
        }
    }

    $repositoryPath = Get-RepositorySupportRoot
    $null = Assert-NodeEnvironment
    $timestamp = Get-Date -Format 'yyyyMMdd_HHmmss'

    Invoke-UpdateAction -DryRun:$DryRun -TargetCodexPath $TargetCodexPath
}
catch {
    Write-Error "[codex-home-config] $(Get-ErrorDisplayMessage -ErrorRecord $_)"
    Wait-OnFatalError
    exit 1
}
finally {
    Remove-RepositorySupportTempRoot
}
