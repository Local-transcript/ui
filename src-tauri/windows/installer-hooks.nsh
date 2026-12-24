; The background service (ltcd) keeps running after the window closes and keeps
; its file locked. Before an update or an uninstall: stop it if it is idle. While
; it records or transcribes, change nothing and say so. Nothing is force-closed
; but the window, after asking. The MSI does the same in stop-core.js.
;
; A setup.exe cannot update an .msi install: that one lives in Program Files for
; all users, and taking it away from here needs admin rights, asks its own
; questions and can fail halfway. So it refuses first and names the file to use.
;
; Silent runs (/S) exit with code 10 when refused.

!include LogicLib.nsh

!define LT_BUSY "Local Transcribe is still recording or transcribing, so nothing was changed. Let it finish (or stop the recording), then run this again."
!define LT_STUCK "Local Transcribe is still running in the background, so nothing was changed. Close any command window that uses it, or restart the computer, then run this again."
!define LT_SILENT "Local Transcribe is not answering, so nothing was changed. Restart the computer, then run this again."
!define LT_MSI "Local Transcribe on this computer was installed from an .msi file, so nothing was changed. To update it, download the new file ending in .msi from github.com/Local-transcript/ui/releases and run that one."
!define LT_TWICE "Local Transcribe is installed twice on this computer, so nothing was changed. Restart the computer, remove both entries in Windows Settings, Apps (leave 'Delete the application data' unticked), then run this again."
!define LT_OPEN "Another Local Transcribe installer is open, so nothing was changed. Close it, then run this again."

Var LtOpen     ; mutex that says a setup is at work, see LtCheckSetup
Var LtLtc      ; the ltc.exe that asks the service to stop
Var LtHeldCore ; handle that keeps ltcd.exe from being started, see LtHoldCore

; ${result} = 1 when the program in ${file} is running (Windows then refuses to
; open it for writing with a sharing violation, error 32).
!macro LtInUse file result
  StrCpy ${result} 0
  System::Call 'kernel32::CreateFile(t "${file}", i 0x40000000, i 1, p 0, i 3, i 0, p 0) p .r0 ?e'
  Pop $1
  ${If} $0 = -1
    ${IfThen} $1 = 32 ${|} StrCpy ${result} 1 ${|}
  ${Else}
    System::Call 'kernel32::CloseHandle(p r0)'
  ${EndIf}
!macroend

; The installed ltc.exe, or the one this setup carries when that is gone (an old
; uninstaller removes it even while the service runs). Installer only.
!macro LtFindLtc
  StrCpy $LtLtc "$INSTDIR\ltc.exe"
  ${IfNot} ${FileExists} "$LtLtc"
    InitPluginsDir
    !searchreplace LT_NEW_LTC "${MAINBINARYSRCPATH}" "${MAINBINARYNAME}.exe" "ltc.exe"
    File "/oname=$PLUGINSDIR\ltc.exe" "${LT_NEW_LTC}"
    !undef LT_NEW_LTC
    StrCpy $LtLtc "$PLUGINSDIR\ltc.exe"
  ${EndIf}
!macroend

; $R0 is left empty, or holds why this setup must not go on: another one is at
; work, or an .msi installed the app. Installer only (FindWixInstall is the
; template's).
!macro LtCheckSetup
  Push $0
  Push $1
  StrCpy $R0 ""
  ${If} $LtOpen == ""
    System::Call 'kernel32::CreateMutex(p 0, i 0, t "LocalTranscribeSetup") p .r0 ?e'
    Pop $1
    StrCpy $LtOpen $0
    ${If} $1 = 183 ; it was there already
      StrCpy $R0 "${LT_OPEN}"
    ${Else}
      ; For the uninstaller this setup may run.
      System::Call 'kernel32::SetEnvironmentVariable(t "LT_SETUP_OPEN", t "1")'
    ${EndIf}
  ${EndIf}
  ${If} $R0 == ""
    Call FindWixInstall
    ${If} $WixSearchResult != ""
      ReadRegStr $0 SHCTX "${UNINSTKEY}" "UninstallString"
      ${If} $0 == ""
        StrCpy $R0 "${LT_MSI}"
      ${Else}
        StrCpy $R0 "${LT_TWICE}"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
!macroend

; Stops the service in $INSTDIR with $LtLtc. $R0 is left empty, or holds why it
; could not.
!macro LtStopCore
  Push $0
  Push $1
  Push $R1
  Push $R2
  StrCpy $R0 ""
  StrCpy $R2 0
  StrCpy $R1 0
  ; Set by a setup that holds ltcd.exe and runs this uninstaller: the service is
  ; stopped and cannot start.
  ReadEnvStr $0 "LT_SETUP_HOLDS_CORE"
  ${If} $0 == ""
    !insertmacro LtInUse "$INSTDIR\ltcd.exe" $R1
  ${EndIf}
  ${If} $R1 = 1
    ; 30 s: a service that takes the request and never answers would hang ltc.
    nsExec::ExecToStack /TIMEOUT=30000 '"$LtLtc" --no-start stop'
    Pop $R2 ; 0 = stopping, 1 = refused because it is busy, or "timeout"
    Pop $1
  ${EndIf}
  ${If} $R2 == "timeout"
    StrCpy $R0 "${LT_SILENT}"
  ${ElseIf} $R2 = 1
    StrCpy $R0 "${LT_BUSY}"
  ${ElseIf} $R1 = 1
    ; An open window starts the service again, so waiting for it to end could
    ; fail for nothing. Every caller closes the window next and calls this again.
    !insertmacro LtInUse "$INSTDIR\${MAINBINARYNAME}.exe" $0
    ${If} $0 = 0
      ; Up to 20 s for the service to save and exit, and for ltc.exe to be free.
      StrCpy $R2 0
      ${Do}
        !insertmacro LtInUse "$INSTDIR\ltcd.exe" $R1
        ${If} $R1 = 0
          !insertmacro LtInUse "$INSTDIR\ltc.exe" $R1
        ${EndIf}
        ${IfThen} $R1 = 0 ${|} ${ExitDo} ${|}
        Sleep 200
        IntOp $R2 $R2 + 1
        ; A 0.2.0 service can miss a stop request: ask again every 5 s.
        IntOp $0 $R2 % 25
        ${If} $0 = 0
          nsExec::ExecToStack /TIMEOUT=30000 '"$LtLtc" --no-start stop'
          Pop $0
          Pop $1
          ${If} $0 == "timeout"
            StrCpy $R0 "${LT_SILENT}"
            ${ExitDo}
          ${ElseIf} $0 = 1 ; it has started on something meanwhile
            StrCpy $R0 "${LT_BUSY}"
            ${ExitDo}
          ${EndIf}
        ${EndIf}
      ${LoopUntil} $R2 > 100
      ${If} $R1 = 1
      ${AndIf} $R0 == ""
        StrCpy $R0 "${LT_STUCK}"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $R2
  Pop $R1
  Pop $1
  Pop $0
!macroend

; Opens ltcd.exe so that others may delete it but not run it, until
; LtReleaseCore or until setup ends. $R0 says why when that is not possible.
; Tries for 2 s: a virus scanner may have the file open for a moment.
!macro LtHoldCore
  ${If} ${FileExists} "$INSTDIR\ltcd.exe"
    Push $0
    StrCpy $0 0
    ${Do}
      System::Call 'kernel32::CreateFile(t "$INSTDIR\ltcd.exe", i 0xC0000000, i 4, p 0, i 3, i 0, p 0) p .s'
      Pop $LtHeldCore
      ${IfThen} $LtHeldCore <> -1 ${|} ${ExitDo} ${|}
      Sleep 200
      IntOp $0 $0 + 1
    ${LoopUntil} $0 >= 10
    Pop $0
    ${If} $LtHeldCore = -1
      StrCpy $LtHeldCore ""
      StrCpy $R0 "${LT_STUCK}"
    ${Else}
      System::Call 'kernel32::SetEnvironmentVariable(t "LT_SETUP_HOLDS_CORE", t "1")'
    ${EndIf}
  ${EndIf}
!macroend

!macro LtReleaseCore
  ${If} $LtHeldCore != ""
    System::Call 'kernel32::CloseHandle(p $LtHeldCore)'
    StrCpy $LtHeldCore ""
    System::Call 'kernel32::SetEnvironmentVariable(t "LT_SETUP_HOLDS_CORE", p 0)'
  ${EndIf}
!macroend

!macro LtSayAndStop
  ${If} ${Silent}
    !insertmacro WriteErrorToConsole "$R0$\n"
  ${Else}
    MessageBox MB_ICONSTOP "$R0"
  ${EndIf}
  SetErrorLevel 10
!macroend

; Inside an install or uninstall section.
!macro LtStopCoreOrAbort
  !insertmacro LtStopCore
  ${If} $R0 != ""
    !insertmacro LtSayAndStop
    Abort "$R0"
  ${EndIf}
!macroend

; The wizard goes on for as long as the person likes. So before the first page
; of an interactive run: stop the
; service, close the window (which would start it again) after asking, stop it
; once more, and hold ltcd.exe so that nothing starts it while the wizard is open.
;
; The functions sit in NSIS_HOOK_PREFINISHPAGE because the template inserts that
; hook outside any section, after the macros it needs are defined.
!define MUI_CUSTOMFUNCTION_GUIINIT LtGuiInit
; An installed copy is updated in place. The template would offer to uninstall it
; first, and that uninstaller offers "Delete the application data", which also
; deletes what versions before 0.2.0 kept. These two belong to the welcome page,
; the last one before the template's page about the installed copy.
!define MUI_PAGE_CUSTOMFUNCTION_SHOW LtShowWelcome
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE LtLeaveWelcome
Var LtInPlace
!macro NSIS_HOOK_PREFINISHPAGE
  Function LtShowWelcome
    Push $0
    ReadRegStr $0 SHCTX "${UNINSTKEY}" "UninstallString"
    ${If} $0 != ""
    ${AndIf} $UpdateMode <> 1
      StrCpy $LtInPlace 1
      SendMessage $mui.WelcomePage.Text ${WM_SETTEXT} 0 "STR:${PRODUCTNAME} is already on this computer. Click Install to put version ${VERSION} over it. Your meetings and settings stay."
      GetDlgItem $0 $HWNDPARENT 1
      SendMessage $0 ${WM_SETTEXT} 0 "STR:$(^InstallBtn)"
    ${EndIf}
    Pop $0
  FunctionEnd

  ; With both set, the template skips its page about the installed copy and the
  ; folder page, so the files go where the installed ones are.
  Function LtLeaveWelcome
    ${If} $LtInPlace = 1
      StrCpy $PassiveMode 1
      StrCpy $UpdateMode 1
    ${EndIf}
  FunctionEnd

  ; The first section: undo that before anything reads the two.
  Section "-LtPagesDone"
    ${If} $LtInPlace = 1
      StrCpy $PassiveMode 0
      StrCpy $UpdateMode 0
    ${EndIf}
  SectionEnd

  Function LtStopBeforeWizard
    !insertmacro LtStopCore
    ${If} $R0 != ""
      !insertmacro LtSayAndStop
      Quit
    ${EndIf}
  FunctionEnd

  Function LtGuiInit
    !insertmacro LtCheckSetup
    ${If} $R0 != ""
      !insertmacro LtSayAndStop
      Quit
    ${EndIf}
    !insertmacro LtFindLtc
    Call LtStopBeforeWizard
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
    Call LtStopBeforeWizard
    !insertmacro LtHoldCore
    ${If} $R0 != ""
      !insertmacro LtSayAndStop
      Quit
    ${EndIf}
  FunctionEnd
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; A silent run has no window, so this is the first chance to refuse it. Setup
  ; has only made its folder so far.
  !insertmacro LtCheckSetup
  ${If} $R0 != ""
    SetOutPath $TEMP
    RMDir "$INSTDIR" ; only when empty
    !insertmacro LtSayAndStop
    Abort "$R0"
  ${EndIf}
  !insertmacro LtReleaseCore
  !insertmacro LtFindLtc
  !insertmacro LtStopCoreOrAbort
  ; An open window starts the service again: close it (as the installer does
  ; next anyway), then stop the service once more.
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !insertmacro LtStopCoreOrAbort
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ; Not while a setup holds the service file, unless that setup runs this.
  Push $0
  Push $1
  ReadEnvStr $0 "LT_SETUP_OPEN"
  ${If} $0 == ""
    System::Call 'kernel32::OpenMutex(i 0x100000, i 0, t "LocalTranscribeSetup") p .r1'
    ${If} $1 <> 0
      System::Call 'kernel32::CloseHandle(p r1)'
      StrCpy $R0 "${LT_OPEN}"
      !insertmacro LtSayAndStop
      Abort "$R0"
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
  StrCpy $LtLtc "$INSTDIR\ltc.exe"
  !insertmacro LtStopCoreOrAbort
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !insertmacro LtStopCoreOrAbort
!macroend
