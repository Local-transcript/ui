// MSI custom action, run before Windows Installer looks at any file: stop the
// background service if it is idle. While it records or transcribes, fail the
// install so that nothing changes. Only the app's window is ever closed, after
// asking. The setup file does the same in installer-hooks.nsh.
//
// A setup.exe install cannot be updated from here: the .msi would go into its
// folder and Windows would list the app twice. It refuses and says what to do.
//
// JScript for Windows Script Host: no modern syntax, no WScript object.
function LtStopCore() {
  var IDOK = 1, IDCANCEL = 2, IDABORT = 3, OK_CANCEL = 1;
  var ERROR_MESSAGE = 0x01000000, USER_MESSAGE = 0x03000000;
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

  // The setup.exe's entry in the Windows list, for the person installing.
  function setupInstalled() {
    try {
      return !!shell.RegRead('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Local Transcribe\\UninstallString');
    } catch (e) { return false; }
  }

  // Not when this package is already installed: removing it must stay possible.
  if (!Session.Property('Installed') && setupInstalled()) {
    return refuse(Session.Property('WIX_UPGRADE_DETECTED')
      ? "Local Transcribe is installed twice on this computer, so nothing was changed. Restart the computer, remove both entries in Windows Settings, Apps (leave 'Delete the application data' unticked), then run this again."
      : 'Local Transcribe on this computer was installed with the setup.exe file, so nothing was changed. To update it, run the new file ending in -setup.exe instead of this .msi file.');
  }

  function windows() {
    var list = new Enumerator(GetObject('winmgmts:\\\\.\\root\\cimv2')
      .ExecQuery("SELECT * FROM Win32_Process WHERE Name = 'local-transcribe.exe'"));
    var found = [];
    for (; !list.atEnd(); list.moveNext()) {
      var exe = list.item().ExecutablePath;
      if (exe && String(exe).toLowerCase() === (dir + 'local-transcribe.exe').toLowerCase()) found.push(list.item());
    }
    return found;
  }

  var code = 0;
  // Asks a running service to stop. False when it is busy or does not answer.
  function ask() {
    if (running()) code = stop();
    return code !== null && code !== 1;
  }

  function cannot() {
    if (code === null) {
      return refuse('Local Transcribe is not answering, so nothing was changed. Restart the computer, then run this again.');
    }
    return refuse(code === 1
      ? 'Local Transcribe is still recording or transcribing, so nothing was changed. Let it finish (or stop the recording), then run this again.'
      : 'Local Transcribe is still running in the background, so nothing was changed. Close any command window that uses it, or restart the computer, then run this again.');
  }

  if (!ask()) return cannot();
  // An open window starts the service again: close it, as the setup.exe does.
  var open = windows();
  if (open.length) {
    var record = Session.Installer.CreateRecord(0);
    record.StringData(0) = 'Local Transcribe is open. Choose OK to close it and go on, or Cancel to change nothing.';
    // A quiet install shows nothing and answers 0: go on, as Windows Installer
    // itself closes programs then.
    if (Session.Message(USER_MESSAGE + OK_CANCEL, record) === IDCANCEL) return IDCANCEL;
    for (var w = 0; w < open.length; w++) {
      try { open[w].Terminate(); } catch (e) {} // closed by now
    }
    wait1s();
    if (!ask()) return cannot();
  }
  for (var i = 1; i <= 20; i++) {
    if (!running()) return IDOK;
    wait1s();
    // A 0.2.0 service can miss a stop request: ask again every 5 s.
    if (i % 5 === 0 && !ask()) break;
  }
  return cannot();
}
