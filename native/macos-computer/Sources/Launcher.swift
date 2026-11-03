import Darwin
import Foundation

/// TCC attributes Accessibility and Screen Recording to the "responsible" process. A child of
/// Terminal or Electron would otherwise inherit that app's grants (or prompt on its behalf).
/// The helper therefore re-spawns itself once with responsibility disclaimed, so macOS asks for
/// and records grants for this helper bundle only. stdio is inherited unchanged.
private typealias DisclaimFunction = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
private var disclaimedChild: pid_t = 0
let disclaimedEnvironmentKey = "MYBOT_CU_DISCLAIMED"

enum Attribution { case helper, inherited }

/// Returns only in the process that should serve requests.
func establishOwnResponsibility() -> Attribution {
  if ProcessInfo.processInfo.environment[disclaimedEnvironmentKey] == "1" { return .helper }
  guard let handle = dlopen(nil, RTLD_NOW), let symbol = dlsym(handle, "responsibility_spawnattrs_setdisclaim"),
        let executable = Bundle.main.executablePath else { return .inherited }
  let disclaim = unsafeBitCast(symbol, to: DisclaimFunction.self)
  var attributes: posix_spawnattr_t?
  guard posix_spawnattr_init(&attributes) == 0 else { return .inherited }
  defer { posix_spawnattr_destroy(&attributes) }
  guard disclaim(&attributes, 1) == 0 else { return .inherited }
  var environment = ProcessInfo.processInfo.environment
  environment[disclaimedEnvironmentKey] = "1"
  let argv: [UnsafeMutablePointer<CChar>?] = CommandLine.arguments.map { strdup($0) } + [nil]
  let envp: [UnsafeMutablePointer<CChar>?] = environment.map { strdup("\($0.key)=\($0.value)") } + [nil]
  defer { argv.forEach { free($0) }; envp.forEach { free($0) } }
  var child: pid_t = 0
  guard posix_spawn(&child, executable, nil, &attributes, argv, envp) == 0 else { return .inherited }
  disclaimedChild = child
  for value in [SIGTERM, SIGINT, SIGHUP] { signal(value) { received in if disclaimedChild > 0 { kill(disclaimedChild, received) } } }
  var status: Int32 = 0
  while waitpid(child, &status, 0) == -1 && errno == EINTR {}
  let signaled = status & 0x7f
  exit(signaled == 0 ? (status >> 8) & 0xff : 128 + signaled)
}
