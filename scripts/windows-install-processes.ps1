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

function Assert-MyBotPortFree([int]$Port = 4318) {
  $socket = [Net.Sockets.Socket]::new([Net.Sockets.AddressFamily]::InterNetwork, [Net.Sockets.SocketType]::Stream, [Net.Sockets.ProtocolType]::Tcp)
  try {
    $socket.ExclusiveAddressUse = $true
    $socket.Bind([Net.IPEndPoint]::new([Net.IPAddress]::Loopback, $Port))
  } catch {
    $owners = @(Get-MyBotListeners $Port | ForEach-Object { "PID $($_.OwningProcess) ($($_.LocalAddress))" })
    $who = if ($owners.Count) { $owners -join ', ' } else { 'a reserved port or a program still shutting down' }
    throw "Cannot use 127.0.0.1:${Port}: $who. Check the PID in Task Manager. Close the identified program or ask IT, then retry."
  } finally { $socket.Dispose() }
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
      $targets[$id] = @{ Handle = $handle; Kind = $kind }
      try {
        if ($handle.Handle -eq [IntPtr]::Zero) { throw 'Process handle not available.' }
        $fresh = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$id" -ErrorAction Stop
        if ($handle.HasExited) { continue }
        Assert-MyBotIdentity $candidate $fresh $sid $session $Repo
      } catch {
        throw "Cannot safely stop PID $id. Close My-bot from the account that started it and retry. $($_.Exception.Message)"
      }
    }
    foreach ($listener in $listeners) {
      $id = [int]$listener.OwningProcess
      if (!$targets.ContainsKey($id) -or $targets[$id].Handle.HasExited) {
        # An IPv6-only wildcard does not necessarily prevent the IPv4 server from binding.
        Assert-MyBotPortFree $Port
      }
    }
    if ($targets.Count) {
      Assert-MyBotIdle -Repo $Repo
      # Desktop first: recent bundled servers shut down on IPC disconnect and flush their database.
      foreach ($kind in 'Desktop', 'Server', 'Helper') {
        foreach ($target in $targets.Values) {
          $handle = $target.Handle
          if ($target.Kind -ne $kind -or $handle.HasExited) { continue }
          if ($kind -eq 'Desktop') { [void]$handle.CloseMainWindow() }
          if ($handle.WaitForExit(2000)) { continue }
          Write-Host "Closing previous My-bot $kind (PID $($handle.Id))"
          try { $handle.Kill() } catch { if (!$handle.HasExited) { throw "Cannot close My-bot PID $($handle.Id). Quit it from the tray or restart Windows and retry. $($_.Exception.Message)" } }
          if (!$handle.WaitForExit(10000)) { throw "My-bot PID $($handle.Id) did not exit. Restart Windows and retry." }
        }
      }
    }
    Assert-MyBotPortFree $Port
  } finally { foreach ($target in $targets.Values) { $target.Handle.Dispose() } }
}
