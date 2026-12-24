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

  function wait1s() {
    shell.Run('"' + shell.ExpandEnvironmentStrings('%SystemRoot%') + '\\System32\\ping.exe" -n 2 127.0.0.1', 0, true);
  }

  function refuse(why) {
    var record = Session.Installer.CreateRecord(0);
    record.StringData(0) = why;
    Session.Message(ERROR_MESSAGE, record);
    return IDABORT;
  }

  // `ltc stop`: 0 = stopping, 1 = refused because it is busy, null = no answer
  // in 30 s. A service that takes the request and never answers would hang ltc,
  // and Run cannot wait with a time limit: cmd writes the exit code to a file.
  function stop() {
    var fso = new ActiveXObject('Scripting.FileSystemObject');
    var out = fso.GetSpecialFolder(2).Path + '\\' + fso.GetTempName();
    var to = '>"' + out + '" echo ';
    shell.Run('cmd.exe /c ""' + dir + 'ltc.exe" --no-start stop & if errorlevel 2 (' + to + '2) else if errorlevel 1 ('
      + to + '1) else (' + to + '0)"', 0, false);
    var code = null;
    for (var i = 0; i < 30 && code === null; i++) {
      wait1s();
      if (fso.FileExists(out) && fso.GetFile(out).Size > 0) code = parseInt(fso.OpenTextFile(out).ReadLine(), 10);
    }
    if (code === null) {
      var list = new Enumerator(GetObject('winmgmts:\\\\.\\root\\cimv2')
        .ExecQuery("SELECT * FROM Win32_Process WHERE Name = 'ltc.exe'"));
      for (; !list.atEnd(); list.moveNext()) {
        var exe = list.item().ExecutablePath;
        if (exe && String(exe).toLowerCase() === (dir + 'ltc.exe').toLowerCase()) list.item().Terminate();
      }
      wait1s();
    }
    try { fso.DeleteFile(out); } catch (e) {}
    return code;
  }

  if (!running()) return IDOK;
  var code = stop();
  if (code === null) {
    return refuse('Local Transcribe is not answering, so nothing was changed. Restart the computer, then run this again.');
  }
  if (code !== 1) {
    for (var i = 0; i < 20; i++) {
      if (!running()) return IDOK;
      wait1s();
    }
  }
  return refuse(code === 1
    ? 'Local Transcribe is still recording or transcribing, so nothing was changed. Let it finish (or stop the recording), then run this again.'
    : 'Local Transcribe is still running in the background, so nothing was changed. Close any command window that uses it, or restart the computer, then run this again.');
}
