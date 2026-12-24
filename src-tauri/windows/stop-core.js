// MSI custom action, run before Windows Installer looks at any file: stop the
// background service if it is idle. While it records or transcribes, fail the
// install so that nothing changes. Nothing is force-closed. The setup file does
// the same in installer-hooks.nsh.
//
// JScript for Windows Script Host: no modern syntax, no WScript object.
function LtStopCore() {
  var IDOK = 1, IDABORT = 3, ERROR_MESSAGE = 0x01000000;
  var shell = new ActiveXObject('WScript.Shell');
  var dir = Session.Property('INSTALLDIR');
  if (dir.charAt(dir.length - 1) !== '\\') dir += '\\';

  function running() {
    var list = new Enumerator(GetObject('winmgmts:\\\\.\\root\\cimv2')
      .ExecQuery("SELECT ExecutablePath FROM Win32_Process WHERE Name = 'ltcd.exe' OR Name = 'ltc.exe'"));
    for (; !list.atEnd(); list.moveNext()) {
      var exe = list.item().ExecutablePath;
      // Unreadable means another user's process: treat it as ours.
      if (!exe || String(exe).toLowerCase().indexOf(dir.toLowerCase()) === 0) return true;
    }
    return false;
  }

  if (!running()) return IDOK;
  var code = shell.Run('"' + dir + 'ltc.exe" --no-start stop', 0, true); // 1 = refused: busy
  if (code !== 1) {
    for (var i = 0; i < 20; i++) {
      if (!running()) return IDOK;
      shell.Run('"' + shell.ExpandEnvironmentStrings('%SystemRoot%') + '\\System32\\ping.exe" -n 2 127.0.0.1', 0, true); // ~1 s
    }
  }
  var record = Session.Installer.CreateRecord(0);
  record.StringData(0) = code === 1
    ? 'Local Transcribe is still recording or transcribing, so nothing was changed. Let it finish (or stop the recording), then run this again.'
    : 'Local Transcribe is still running in the background, so nothing was changed. Close any command window that uses it, or restart the computer, then run this again.';
  Session.Message(ERROR_MESSAGE, record);
  return IDABORT;
}
