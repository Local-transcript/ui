; The background service (ltcd) keeps running after the window closes and keeps
; its file locked. Before an update or an uninstall: stop it if it is idle. While
; it records or transcribes, change nothing and say so. Nothing is force-closed.
; The MSI does the same in stop-core.js.
;
; Silent runs (/S) exit with code 10 when refused.

!include LogicLib.nsh

!define LT_BUSY "Local Transcribe is still recording or transcribing, so nothing was changed. Let it finish (or stop the recording), then run this again."
!define LT_STUCK "Local Transcribe is still running in the background, so nothing was changed. Close any command window that uses it, or restart the computer, then run this again."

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

; Stops the service in $INSTDIR. $R0 is left empty, or holds why it could not.
!macro LtStopCore
  Push $0
  Push $1
  Push $R1
  Push $R2
  StrCpy $R0 ""
  !insertmacro LtInUse "$INSTDIR\ltcd.exe" $R1
  ${If} $R1 = 1
    nsExec::ExecToStack '"$INSTDIR\ltc.exe" --no-start stop'
    Pop $R2 ; 0 = stopping, 1 = refused because it is busy
    Pop $1
  ${Else}
    StrCpy $R2 0
  ${EndIf}
  ; Up to 20 s for the service to save and exit, and for ltc.exe to be free.
  StrCpy $R1 0
  ${If} $R2 <> 1
    ${Do}
      !insertmacro LtInUse "$INSTDIR\ltcd.exe" $R1
      ${If} $R1 = 0
        !insertmacro LtInUse "$INSTDIR\ltc.exe" $R1
      ${EndIf}
      ${IfThen} $R1 = 0 ${|} ${ExitDo} ${|}
      Sleep 200
      IntOp $R2 $R2 + 1
    ${LoopUntil} $R2 > 100
    ${IfThen} $R1 = 1 ${|} StrCpy $R0 "${LT_STUCK}" ${|}
  ${Else}
    StrCpy $R0 "${LT_BUSY}"
  ${EndIf}
  Pop $R2
  Pop $R1
  Pop $1
  Pop $0
!macroend

; Inside an install or uninstall section.
!macro LtStopCoreOrAbort
  !insertmacro LtStopCore
  ${If} $R0 != ""
    ${If} ${Silent}
      !insertmacro WriteErrorToConsole "$R0$\n"
    ${Else}
      MessageBox MB_ICONSTOP "$R0"
    ${EndIf}
    SetErrorLevel 10
    Abort "$R0"
  ${EndIf}
!macroend

; The wizard can run the old version's uninstaller before the install section, so
; an interactive run is checked before its first page too.
!define MUI_CUSTOMFUNCTION_GUIINIT LtGuiInit
Function LtGuiInit
  !insertmacro LtStopCore
  ${If} $R0 != ""
    MessageBox MB_ICONSTOP "$R0"
    SetErrorLevel 10
    Quit
  ${EndIf}
FunctionEnd

!macro NSIS_HOOK_PREINSTALL
  !insertmacro LtStopCoreOrAbort
  ; An open window starts the service again: close it (as the installer does
  ; next anyway), then stop the service once more.
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !insertmacro LtStopCoreOrAbort
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro LtStopCoreOrAbort
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !insertmacro LtStopCoreOrAbort
!macroend
