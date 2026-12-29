# Windows PowerShell 5.1. Never stop by port, image name or PID alone.
function Get-MyBotProcessKind($Process, [string]$Repo) {
  $exe = $Process.ExecutablePath
  if (!$exe) { return }
  $install = Join-Path $Repo 'dist\native\My-bot-win32-x64'
  if ($exe -ieq (Join-Path $install 'My-bot.exe')) {
    if ($Process.CommandLine -match '\s--type=') { return 'Helper' }
    if ($Process.CommandLine -match '[/\\]resources[/\\]app[/\\]dist[/\\]server\.js"?(?:\s|$)') { return 'Server' }
    return 'Desktop'
  }
  if ((Split-Path -Leaf $exe) -ine 'node.exe') { return }
  # Only the entry script, not an argument to an unrelated Node program. CIM does not expose
  # the working directory: a relative dist/server.js cannot safely identify this checkout.
  if ($Process.CommandLine -notmatch '^(?:"[^"]+"|\S+)\s+(?:"([^"\r\n]+)"|(\S+))(?:\s|$)') { return }
  $scriptPath = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
  if ($scriptPath.Replace('/', '\') -ieq (Join-Path $Repo 'dist\server.js').Replace('/', '\')) { return 'Server' }
}

function Get-MyBotListeners([int]$Port = 4318) {
  # Filtering by LocalPort in the CIM query throws ObjectNotFound on a *free* port.
  Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object {
    $_.LocalPort -eq $Port -and $_.LocalAddress -in @('127.0.0.1', '0.0.0.0', '::', '::ffff:127.0.0.1', '::ffff:0.0.0.0')
  }
}

function Assert-MyBotIdentity($Original, $Current, [string]$Sid, [int]$Session, [string]$Repo) {
  if (!$Current -or !$Original.CreationDate -or $Original.CreationDate -ne $Current.CreationDate -or
      $Original.ProcessId -ne $Current.ProcessId -or $Current.SessionId -ne $Session -or
      $Original.ExecutablePath -ine $Current.ExecutablePath -or $Original.CommandLine -cne $Current.CommandLine -or
      !(Get-MyBotProcessKind $Current $Repo)) { throw 'Changed process or different Windows session.' }
  $owner = Invoke-CimMethod -InputObject $Current -MethodName GetOwnerSid -ErrorAction Stop
  if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne $Sid) { throw 'Different or unknown Windows user.' }
}

function Test-MyBotPortBind([int]$Port) {
  $socket = [Net.Sockets.Socket]::new([Net.Sockets.AddressFamily]::InterNetwork, [Net.Sockets.SocketType]::Stream, [Net.Sockets.ProtocolType]::Tcp)
  try { $socket.ExclusiveAddressUse = $true; $socket.Bind([Net.IPEndPoint]::new([Net.IPAddress]::Loopback, $Port)) }
  finally { $socket.Dispose() }
}

function Get-MyBotPortSummary($Listeners, [hashtable]$VerifiedTargets, [switch]$BeforeStop) {
  if (!$Listeners.Count) { return 'none visible' }
  $owners = foreach ($listener in $Listeners) {
    $id = [int]$listener.OwningProcess
    $status = 'unverified'
    if ($VerifiedTargets -and $VerifiedTargets.ContainsKey($id) -and $VerifiedTargets[$id].Verified) {
      if ($BeforeStop) { $status = 'verified before shutdown' }
      elseif (!$VerifiedTargets[$id].Handle.HasExited) { $status = 'verified target' }
    }
    "PID $id ($($listener.LocalAddress); $status)"
  }
  @($owners | Sort-Object -Unique) -join ', '
}

function Assert-MyBotPortFree([int]$Port = 4318, [ValidateRange(0,5)][int]$RetryCount = 0, $PreviousListeners = @(), [hashtable]$VerifiedTargets = $null) {
  # On Windows an exclusive bind can fail with either error while a listener closes.
  # Only retry the bind. Never add newly observed owners to the shutdown targets.
  for ($attempt = 0; $attempt -le $RetryCount; $attempt++) {
    try {
      Test-MyBotPortBind $Port
      if ($attempt) { Write-Host "Port $Port is free after $attempt retries ($code)." }
      return
    } catch {
      $failure = $_.Exception.GetBaseException()
      if ($failure -isnot [Net.Sockets.SocketException]) { throw }
      $code = [string]$failure.SocketErrorCode
      try {
        $listeners = @(Get-MyBotListeners $Port)
        $current = Get-MyBotPortSummary $listeners $VerifiedTargets
      } catch { $current = 'owner lookup failed'; break }
      # Let a closing socket drain, but never proceed through an ownership change.
      if ($listeners | Where-Object { $_.OwningProcess -notin $PreviousListeners.OwningProcess }) { break }
      if ($attempt -eq $RetryCount -or $code -notin 'AddressAlreadyInUse', 'AccessDenied') { break }
      Start-Sleep -Milliseconds 200
    }
  }
  $before = Get-MyBotPortSummary $PreviousListeners $VerifiedTargets -BeforeStop
  throw "Cannot use 127.0.0.1:${Port}: SocketErrorCode=$code; before: $before; now: $current. Recheck Get-NetTCPConnection -LocalPort $Port -State Listen and Task Manager. Do not terminate an unverified PID."
}

# A listener alone is not proof that the installed desktop is running.
function Test-InstalledMyBotRunning([string]$Repo, [string]$Sid) {
  $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
  $apps = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='My-bot.exe'" -ErrorAction Stop)
  $desktops = @($apps | Where-Object { (Get-MyBotProcessKind $_ $Repo) -eq 'Desktop' })
  if (!$desktops.Count) { return $false }
  $listeners = @(Get-MyBotListeners)
  foreach ($server in $apps) {
    if ($server.ProcessId -notin $listeners.OwningProcess -or (Get-MyBotProcessKind $server $Repo) -ne 'Server') { continue }
    foreach ($desktop in $desktops) {
      if ($server.ParentProcessId -ne $desktop.ProcessId) { continue }
      Assert-MyBotIdentity $desktop $desktop $Sid $session $Repo
      Assert-MyBotIdentity $server $server $Sid $session $Repo
      return $true
    }
  }
  throw 'My-bot is open but its server is not ready. Wait for startup or quit from the tray, then retry.'
}

function Stop-MyBotForInstall([string]$Repo, [int]$Port = 4318) {
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
  $targets = @{}
  try {
    $listeners = @(Get-MyBotListeners $Port)
    $candidates = Get-CimInstance -ClassName Win32_Process -Filter "Name='My-bot.exe' OR Name='node.exe'" -ErrorAction Stop
    foreach ($candidate in $candidates) {
      $kind = Get-MyBotProcessKind $candidate $Repo
      if (!$kind) { continue }
      $id = [int]$candidate.ProcessId
      if ($candidate.Name -ieq 'node.exe' -and $id -notin $listeners.OwningProcess) { continue }
      # Keep the actual process handle open through the stop. Re-read CIM identity after opening
      # it so a process that exited and had its PID reused cannot authorize a different process.
      $handle = Get-Process -Id $id -ErrorAction SilentlyContinue
      if (!$handle) { continue }
      $targets[$id] = @{ Handle = $handle; Kind = $kind; Verified = $false }
      try {
        if ($handle.Handle -eq [IntPtr]::Zero) { throw 'Process handle not available.' }
        $fresh = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$id" -ErrorAction Stop
        if ($handle.HasExited) { continue }
        Assert-MyBotIdentity $candidate $fresh $sid $session $Repo
        $targets[$id].Verified = $true
      } catch {
        $failure = $_.Exception.GetBaseException()
        throw "Cannot safely stop PID $id. Close My-bot from the account that started it and retry. $($failure.Message)"
      }
    }
    foreach ($listener in $listeners) {
      $id = [int]$listener.OwningProcess
      if (!$targets.ContainsKey($id) -or !$targets[$id].Verified) {
        # An IPv6-only wildcard does not necessarily prevent the IPv4 server from binding.
        Assert-MyBotPortFree -Port $Port -PreviousListeners $listeners -VerifiedTargets $targets
      }
    }
    if ($targets.Count) {
      Assert-MyBotIdle -Repo $Repo
      # Desktop first: recent bundled servers shut down on IPC disconnect and flush their database.
      foreach ($kind in 'Desktop', 'Server', 'Helper') {
        foreach ($target in $targets.Values) {
          $handle = $target.Handle
          if (!$target.Verified -or $target.Kind -ne $kind -or $handle.HasExited) { continue }
          if ($kind -eq 'Desktop') { [void]$handle.CloseMainWindow() }
          $wait = if ($kind -eq 'Server') { 20000 } else { 2000 }
          if ($handle.WaitForExit($wait)) { continue }
          Write-Host "Closing previous My-bot $kind (PID $($handle.Id))"
          try { $handle.Kill() } catch { $failure = $_.Exception.GetBaseException(); if (!$handle.HasExited) { throw "Cannot close My-bot PID $($handle.Id). Quit it from the tray or restart Windows and retry. $($failure.Message)" } }
          if (!$handle.WaitForExit(10000)) { throw "My-bot PID $($handle.Id) did not exit. Restart Windows and retry." }
        }
      }
    }
    $retries = if ($targets.Values | Where-Object { $_.Verified }) { 5 } else { 0 }
    Assert-MyBotPortFree -Port $Port -RetryCount $retries -PreviousListeners $listeners -VerifiedTargets $targets
  } finally { foreach ($target in $targets.Values) { $target.Handle.Dispose() } }
}
