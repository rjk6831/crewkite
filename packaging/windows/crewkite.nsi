; The Windows installer. scripts/package-windows.mjs passes VERSION, PAYLOAD, OUTPUT and, once
; signing is on, SIGN. It installs for one person, needs no administrator and changes nothing
; outside its own folder, the Start menu and its uninstall entry.
;
; The names below are how Windows recognizes CrewKite across releases. They must never change, and
; none of them comes from a certificate, so a signed release updates an unsigned one in place.
Unicode true
!define NAME "CrewKite"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\com.rootsnolimits.crewkite"

!include "LogicLib.nsh"
!include "MUI2.nsh"
!include "WinVer.nsh"
!include "x64.nsh"

Name "${NAME}"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\${NAME}"
RequestExecutionLevel user
SetCompressor /SOLID lzma
ManifestDPIAware true
BrandingText "${NAME} ${VERSION}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${NAME}"
VIAddVersionKey "FileDescription" "${NAME} Setup"
VIAddVersionKey "CompanyName" "Raymond J. Kraft"
VIAddVersionKey "LegalCopyright" "Raymond J. Kraft"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
!ifdef SIGN
  !uninstfinalize '${SIGN} "%1"' = 0
!endif

!ifdef ICON
  !define MUI_ICON "${ICON}"
  !define MUI_UNICON "${ICON}"
!endif
!define MUI_FINISHPAGE_RUN "$INSTDIR\${NAME}.exe"
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

; Ends with a sentence, in a silent install as an exit code.
!macro Stop MESSAGE
  DetailPrint "${MESSAGE}"
  MessageBox MB_OK|MB_ICONSTOP "${MESSAGE}" /SD IDOK
  SetErrorLevel 2
  Quit
!macroend

; Moves the installed app aside. Windows refuses while any program inside it runs, so this is also
; the check that CrewKite and its controller have closed.
!macro MoveAside
  ${Do}
    ClearErrors
    Rename "$INSTDIR" "$INSTDIR.old"
    ${IfNot} ${Errors}
      ${ExitDo}
    ${EndIf}
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "CrewKite is still running. Quit it, then choose Retry." /SD IDCANCEL IDRETRY +4
    RMDir /r "$INSTDIR.new"
    SetErrorLevel 3
    Quit
  ${Loop}
!macroend

Function .onInit
  ${IfNot} ${RunningX64}
    !insertmacro Stop "CrewKite needs 64-bit Windows."
  ${EndIf}
  ${IfNot} ${AtLeastWin10}
    !insertmacro Stop "CrewKite needs Windows 10 or later."
  ${EndIf}
  ; A folder CrewKite did not install is never moved or replaced.
  ${If} ${FileExists} "$INSTDIR\*.*"
  ${AndIfNot} ${FileExists} "$INSTDIR\Uninstall.exe"
    !insertmacro Stop "$INSTDIR holds files CrewKite did not install. Move them, then run Setup again."
  ${EndIf}
FunctionEnd

Section "Install"
  ; Left by an install that stopped partway. A missing app comes back from its old folder first.
  ${If} ${FileExists} "$INSTDIR.old\Uninstall.exe"
    ${If} ${FileExists} "$INSTDIR\Uninstall.exe"
      RMDir /r "$INSTDIR.old"
    ${Else}
      Rename "$INSTDIR.old" "$INSTDIR"
    ${EndIf}
  ${EndIf}
  RMDir /r "$INSTDIR.new"

  ClearErrors
  SetOutPath "$INSTDIR.new"
  File /r "${PAYLOAD}\*.*"
  WriteUninstaller "$INSTDIR.new\Uninstall.exe"
  SetOutPath "$TEMP"
  ${If} ${Errors}
    RMDir /r "$INSTDIR.new"
    !insertmacro Stop "CrewKite could not be unpacked. The version you had is unchanged."
  ${EndIf}

  ${If} ${FileExists} "$INSTDIR\Uninstall.exe"
    !insertmacro MoveAside
  ${EndIf}
  ClearErrors
  Rename "$INSTDIR.new" "$INSTDIR"
  ${IfNot} ${Errors}
    ; The bundled packages find each other through links, which an installer cannot carry.
    nsExec::ExecToLog '"$INSTDIR\resources\app\runtime\bin\node.exe" "$INSTDIR\resources\links.mjs"'
    Pop $0
    ${If} $0 != 0
      SetErrors
    ${EndIf}
  ${EndIf}
  ${If} ${Errors}
    RMDir /r "$INSTDIR"
    RMDir /r "$INSTDIR.new"
    Rename "$INSTDIR.old" "$INSTDIR"
    !insertmacro Stop "CrewKite could not be installed. The version you had is back in place."
  ${EndIf}
  RMDir /r "$INSTDIR.old"

  CreateShortcut "$SMPROGRAMS\${NAME}.lnk" "$INSTDIR\${NAME}.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${NAME}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "Raymond J. Kraft"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\${NAME}.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "URLInfoAbout" "https://github.com/rjk6831/crewkite"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
  SectionGetSize 0 $0
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "EstimatedSize" $0
SectionEnd

; Projects, chats and settings live in %LOCALAPPDATA%\CrewKite. Removing the app leaves them.
Section "Uninstall"
  ${IfNot} ${FileExists} "$INSTDIR\resources\app\runtime\manifest.json"
    !insertmacro Stop "This folder does not hold CrewKite, so nothing was removed."
  ${EndIf}
  SetOutPath "$TEMP"
  !insertmacro MoveAside
  RMDir /r "$INSTDIR.old"
  Delete "$SMPROGRAMS\${NAME}.lnk"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
SectionEnd
